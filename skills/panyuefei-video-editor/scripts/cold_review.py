"""Check the independent viewing record for the actual deliverable before sharing."""
import argparse
import hashlib
import json
import math
import os
import shutil
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DIMENSIONS = ("clarity", "evidence", "voice_picture", "design", "restraint")
TOTAL_MIN = 85
ITEM_MIN = 15


def digest(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as src:
        for chunk in iter(lambda: src.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def read(path):
    return json.loads(Path(path).read_bytes())


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def words(value):
    return isinstance(value, str) and bool(value.strip())


def interval(row, limit):
    a, b = row.get("start"), row.get("end")
    return all(type(t) in (float, int) and math.isfinite(t) for t in (a, b)) and 0 <= a < b <= limit + .001


def check(plan_path, timeline_path, video_path, report_path):
    plan, timeline, report = map(read, (plan_path, timeline_path, report_path))
    require(isinstance(report, dict), "缺独立冷审报告")
    for key, path in (("video_sha256", video_path), ("plan_sha256", plan_path), ("timeline_sha256", timeline_path)):
        require(report.get(key) == digest(path), f"复审与实际文件不符：{key}")
    editor, reviewer = report.get("editor"), report.get("reviewer")
    require(words(editor) and words(reviewer) and editor.strip().casefold() != reviewer.strip().casefold(), "剪辑和冷审须由不同参与者完成")
    require(report.get("mode") in ("independent", "blind", "informed-calibration"), "标明是否已知作者答案")
    require(report.get("blockers") == [], "仍有一票否决项或缺少缺陷核对")
    grades = report.get("scores", {})
    require(isinstance(grades, dict) and set(grades) == set(DIMENSIONS), "须有五项分别评分")
    require(all(type(n) is int and 0 <= n <= 20 for n in grades.values()), "分项必须是0至20的整数")
    score = sum(grades.values())
    require(score >= TOTAL_MIN and min(grades.values()) >= ITEM_MIN, f"审美退回：总分{score}，最低项{min(grades.values())}")
    refs = report.get("references", [])
    films = {x["rank"]: x["duration"] for x in read(ROOT/"references/full-film-study-index.json")["films"]}
    excluded = plan.get("brief", {}).get("excluded_reference_ranks", [])
    for r in refs:
        rank = r.get("rank")
        require(type(rank) is int and rank in films and rank not in excluded and interval(r, films[rank]) and words(r.get("lesson")), "样片片号、时段或借鉴理由无效")
    require(len({r["rank"] for r in refs}) >= 2, "须复核至少两条同类作者终稿")
    coverage = report.get("opening_middle_end")
    require(isinstance(coverage, list) and len(coverage) == 3 and all(words(x) for x in coverage), "缺开头、中段或结尾的实片观察")
    scenes = report.get("scenes")
    require(isinstance(scenes, list) and scenes, "没有逐段审美结论")
    from review import check_timeline
    defects = []
    duration = check_timeline(timeline, None, defects)["expected_seconds"]
    require(not defects, "时间线结构异常")
    seen = {}
    for s in scenes:
        ident = s.get("id")
        require(words(ident) and ident not in seen and interval(s, duration), "审美段落时码或编号无效")
        require(s.get("verdict") == "keep" and all(words(s.get(k)) for k in ("observation", "alternative", "decision", "variant")), f"{ident}须说明观感、反方方案、取舍并通过")
        seen[ident] = s
    focus = plan.get("brief", {}).get("cold_review_scenes", [])
    if plan.get("cold_review_protocol") == "author-panel-v2":
        require(focus and len({f["id"] for f in focus}) == len(focus), "请在本轮方案列出实际审片段落，编号不可重复")
        for s in seen.values():
            require(words(s.get("rhythm")) and s.get("reference_rank") in {r["rank"] for r in refs},
                    f"{s['id']} 缺本段的节奏依据或对应终稿片序")
    paired = [f for f in focus if f.get("blind_pair") and not f.get("author_pick")]
    if plan.get("cold_review_protocol") == "author-panel-v2" and report["mode"] == "blind":
        require(paired, "匿名选版须登记两版候选及独立投票")
    if paired:
        from blind_panel import verify
        panel_path = Path(report_path).parent / report["panel_file"]
        require(report["panel_sha256"] == digest(panel_path), "匿名复审封存文件发生变化")
        panel = read(panel_path)
        decisions = verify(panel, excluded)
        require(editor.strip().casefold() not in {n.strip().casefold() for n in panel["judges"]}, "主创不能担任独立评委")
        for f in paired:
            pair = f["blind_pair"]
            key = pair["id"]
            require(set(pair["variants"]) == {"X", "Y"} and pair["variants"]["X"] != pair["variants"]["Y"], "匿名两版必须对应不同候选")
            require(panel["samples"][key] == pair["samples"], "盲审的画面与登记的匿名候选不符")
            winner = decisions[key]["release"]
            require(winner is not None, f"{f['id']} 未达成通过条件，重新剪辑并复测")
            require(seen.get(f["id"], {}).get("variant") == pair["variants"][winner], "实际送审方案与盲选结论不符")
    for f in focus:
        s = seen.get(f["id"])
        require(s and abs(s['start']-f['start']) <= .041 and abs(s['end']-f['end']) <= .041, f"未覆盖约定改动 {f['id']}")
        if f.get("author_pick"):
            require(s['variant'] == f['author_pick'], f"{f['id']} 与作者明确的选版冲突")
    result = {"status": "pass", "score": score, "minimum": min(grades.values()), "scenes": list(seen), "mode": report["mode"], "video_sha256": report["video_sha256"]}
    if "scene_guard" in plan:
        import scene_guard
        require(plan["scene_guard"].get("protocol") == scene_guard.PROTOCOL, "未知逐镜复核版本")
        result["source_checks"] = scene_guard.audit(plan, timeline, report, duration)
    return result


def copy_verified(source, destination, expected):
    dest = Path(destination).expanduser().absolute()
    if dest.exists():
        require(dest.is_file() and digest(dest) == expected, "交付路径已被另一版本占用")
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=dest.parent, prefix=".cold-review-") as tmp:
        with open(source, "rb") as src:
            shutil.copyfileobj(src, tmp)
        tmp.flush()
        require(digest(tmp.name) == expected, "审片后文件已变化")
        try:
            os.link(tmp.name, dest)
        except FileExistsError:
            require(dest.is_file() and digest(dest) == expected, "另一版本已占用交付位置")
    return dest


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for name in ("plan", "timeline", "video", "report"):
        p.add_argument("--"+name, type=Path, required=True)
    args = p.parse_args()
    try:
        print(json.dumps(check(args.plan, args.timeline, args.video, args.report), ensure_ascii=False))
    except (ValueError, OSError, KeyError, TypeError, AttributeError) as exc:
        p.exit(2, f"冷审退回：{exc}\n")


if __name__ == "__main__":
    main()
