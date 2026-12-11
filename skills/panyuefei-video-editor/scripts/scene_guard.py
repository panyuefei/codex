"""Build edit-specific review prompts and verify the independent viewer's observations.

A cue is a question, not a finding. No image understanding or listening is claimed.
All times are seconds. Work from the actual timeline, never the previous revision.
"""
import argparse
import json
import math
import re
from pathlib import Path

PROTOCOL = "source-performance-v1"
LEVELS = ("entry", "operation", "result")
KINDS = ("field", "gesture", "turn", "claim")
GUIDE = {
    "protocol": PROTOCOL, "guide": "references/cold-viewer.md",
    "before_edit": ["外拍先听入出点前后完整原话", "先标原片报数、指向与表情峰值，再决定覆盖或同框",
                    "标出转折后才可揭示的动作", "区分指路、过程和具体实测结果"],
    "at_review": "用 scripts/scene_guard.py --plan 本版方案 --timeline 实际时间线 生成核查点，独立填写 scene_checks。"
}


def text(v):
    return isinstance(v, str) and bool(v.strip())


def sec(v):
    return type(v) in (int, float) and math.isfinite(v) and v >= 0


def need(ok, msg):
    if not ok:
        raise ValueError(msg)


def brief_points(brief):
    """Director marks only the moments that need extra context. Do not carry over revisions."""
    rows = brief.get("source_cues", [])
    need(isinstance(rows, list), "source_cues 须为列表")
    ids = set()
    for r in rows:
        need(isinstance(r, dict) and text(r.get("id")) and r["id"] not in ids and
             r.get("kind") in KINDS and sec(r.get("at")) and text(r.get("cue")),
             "每个源片核查点须有唯一 id、kind、成片秒 at 和 cue")
        ids.add(r["id"])
        if r["kind"] in ("gesture", "field"):
            need(text(r.get("source")), "标明原片编号")
            if r["kind"] == "gesture":
                need(sec(r.get("peak")), "标明原片动作峰值")
            else:
                need(sec(r.get("in")) and sec(r.get("out")) and r["in"] < r["out"], "标明现场原话源入出点")
        if r["kind"] == "claim":
            need(r.get("level") in LEVELS, "标明证据要求 entry、operation 或 result")
    return rows


def captions(timeline):
    lines = []
    for line in timeline.get("texts", []):
        if line.get("kind") == "caption" and line.get("visible", True) and text(line.get("text")):
            lines.append((line["at"], line["at"] + line["dur"], line["text"]))
    for line in timeline.get("captions", []):
        if text(line.get("text")):
            lines.append((line["start"], line["end"], line["text"]))
    return sorted(lines)


def spans(timeline):
    pos = 0
    for s in timeline.get("clips", []):
        dur = s["end"] - s["start"]
        yield pos, pos + dur, s
        pos += dur
    for s in timeline.get("shots", []) + timeline.get("broll", []):
        yield s["at"], s["at"] + (s["dur"] if "dur" in s else s["duration"]), s


def build(plan, timeline, duration):
    lines = captions(timeline)
    points = {}
    manual = brief_points(plan.get("brief", {}))
    shots = list(spans(timeline))
    def put(key, kind, at, end, cue, fixed=None):
        need(0 <= at < duration, key + " 超出本版时间线")
        if not fixed and any(m["kind"] == kind and at <= m["at"] < end for m in manual):
            return
        # Include one complete caption on either side of the entire focal interval.
        left = next((i for i, (_, b, _) in enumerate(lines) if b > at), len(lines))
        right = next((i for i, (a, _, _) in enumerate(lines) if a >= end), len(lines))
        neighbors = lines[max(0, left-1):right+1]
        cuts = [{"at": a, "end": round(b, 4), "source": Path(s.get("path") or s.get("source") or "?").name,
                 "in": s.get("src", s.get("start", 0)), "why": s.get("why", "")}
                for a, b, s in shots if a < max([end]+[n[1] for n in neighbors])
                and b > min([at]+[n[0] for n in neighbors])]
        points[key] = dict(kind=kind, at=at, end=end, cue=cue, context=neighbors, cuts=cuts, fixed=fixed)
    for m in manual:
        put("mark."+m["id"], m["kind"], m["at"], min(duration, m["at"]+1/timeline["fps"]), m["cue"], m)
    for i, (at, end, words) in enumerate(lines):
        def add(kind):
            put(f"{kind}.{i+1}", kind, at, end, words)
        if re.search(r"\d+(?:\.\d+)?\s*(?:[%％]|倍|万|亿|元|家|公里|公斤|台)|[一二三四五六七八九十]个(?:原因|变化|问题)|、[^、]+、|你看这|数一数", words):
            add("gesture")
        if re.search(r"现在|如今|这次|升级后|后来|改成|变成", words) and re.search(
                r"以前|(?:^|\s)过去|从前|原来|之前|原本|最初", " ".join(n[2] for n in lines[max(0, i-4):i+1])):
            add("turn")
        if re.search(r"查看|找到了?|一键直达|到账|查到|实测|付款成功|登记成功|操作成功", words):
            add("claim")
    for i, (at, end, shot) in enumerate(shots):
        if shot.get("field_audio") or re.search(r"现场原声|自拍|外拍|现场反应|跟拍|路人回应", str(shot.get("why", ""))):
            put(f"field.{i+1}", "field", at, end, shot.get("why") or "现场同期")
    # Always examine the joins for every selected review segment, even with no captions.
    for f in plan.get("brief", {}).get("cold_review_scenes", []):
        key = "join."+f["id"]
        put(key, "join", f["start"], f["end"], f["id"])
    if "field_cut" in plan:
        import field_cut
        points.update(field_cut.build(plan, timeline, duration))
    # A reference is a choice to explain. Review the actual output, never mark it used by default.
    spoken = {s["id"].strip():s.get("spoken","") for s in plan.get("brief",{}).get("motion_scenes",[])}
    for hit in plan.get("motion_library",{}).get("reference_examples",[]):
        if hit.get("selection") != "approved_sample":
            continue
        scene = hit["scene"]
        words = spoken.get(scene,"")
        ref = hit["accepted_example"]
        anchor = next(((a,b) for a,b,caption in lines if words and caption == words), None)
        a,b = anchor or (0,duration)
        key = "sample."+scene+"."+hit["id"]
        points[key] = dict(kind="sample_choice",at=a,end=b,fixed=None,scene=scene,spoken=words,
            version=ref["label"],sample_sha256=ref["sha256"],seek_by_words=not bool(anchor),
            cue=ref["trigger"]+"。"+ref["avoid"]+" 核对成片时点，写明保留实拍、改编或另选的原因。")
    return points


def validate_one(point, row, duration, fps):
    k, mark = point["kind"], point["fixed"]
    need(isinstance(row, dict) and text(row.get("observation")), "缺具体观察")
    if k == "sample_choice":
        need(row.get("status")=="pass" and row.get("decision") in ("adapted","kept_live","other")
             and text(row.get("reason")), "写出本段是否改编认可样片及具体原因")
        need(sec(row.get("at")) and 0 <= row["at"] < duration,"须填写本版片中观察时点")
        if not point["seek_by_words"]:
            need(point["at"]-1/fps <= row["at"] < point["end"]+1/fps,"时点与本句不符")
        if row["decision"]=="adapted":
            need(row.get("sample_sha256")==point["sample_sha256"] and text(row.get("changed"))
                 and text(row.get("source")), "核对认可样片、改用的本期素材与具体改动")
        return
    if k == "outdoor":
        import field_cut
        field_cut.verify(point, row)
        return
    if row.get("status") == "not_applicable":
        need(not mark and k != "join" and text(row.get("reason")), "明确核查点不能跳过，误报需说明原因")
        return
    need(row.get("status") == "pass", "待核或需重做")
    if k == "join":
        need(text(row.get("before")) and text(row.get("after")), "写明上一句与下一句的动作，边界填写片头或片尾")
        return
    if k == "turn":
        need(text(row.get("before")) and text(row.get("after")), "缺转折前后的不同画面")
        need(sec(row.get("reveal")) and point["at"] - 1/fps <= row["reveal"] < duration,
             "新状态提前揭示、超出时间线或未登记首次出现时刻")
    elif k == "claim":
        wanted = mark["level"] if mark else row.get("requires")
        shown = row.get("shown")
        need(wanted in LEVELS and shown in LEVELS and LEVELS.index(shown) >= LEVELS.index(wanted),
             "入口只能指路，操作或实测结果须有相应画面")
        need(text(row.get("source")), "定位可辨的页面、来源与动作")
    else:
        need(text(row.get("source")) and (not mark or row["source"] == mark["source"]), "对回同一份源素材")
        if k == "field":
            need(text(row.get("before")) and text(row.get("after")), "未复听原片剪口前后完整句")
            need(sec(row.get("in")) and sec(row.get("out")) and row["in"] < row["out"], "缺原声源时码")
            if mark:
                need(row.get("use") == "kept" and row["in"] <= mark["in"] + 1/fps and
                     row["out"] >= mark["out"] - 1/fps, "指定原话被漏掉或剪断")
            else:
                need(row.get("use") in ("kept", "omitted") and
                     (row["use"] == "kept" or text(row.get("why"))), "未记原声取舍")
            need(row.get("heard") is True, "未实际听过原片和成片")
        elif k == "gesture":
            need(sec(row.get("peak")) and (not mark or abs(mark["peak"]-row["peak"]) <= 1/fps),
                 "缺对应原片动作峰值")
            need(text(row.get("loss")) and text(row.get("gain")), "先比较原片与合成画面的损失、收益")
            need(row.get("action") in ("visible", "together", "replaced"), "关键动作不可被无意覆盖")
            if row["action"] == "replaced":
                need(not mark and text(row.get("alternative")), "已标保护的动作丢失，先尝试同框或换剪点")


def audit(plan, timeline, report, duration):
    points = build(plan, timeline, duration)
    rows = report.get("scene_checks", {})
    need(isinstance(rows, dict), "独立复核 scene_checks 应按核查编号填写")
    errors = []
    for key, point in points.items():
        try:
            validate_one(point, rows.get(key), duration, timeline["fps"])
        except ValueError as exc:
            errors.append(f"{key} @ {point['at']:.3f}s：{exc}")
    errors += [str(k)+" 不属于本版检查点" for k in rows if k not in points]
    need(not errors, "逐镜复核退回\n"+"\n".join(errors))
    return len(points)


def main():
    from review import check_timeline
    cli = argparse.ArgumentParser(description=__doc__)
    for key in ("plan", "timeline", "report"):
        cli.add_argument("--"+key, type=Path, required=key != "report")
    args = cli.parse_args()
    try:
        plan, timeline = (json.loads(p.read_bytes()) for p in (args.plan, args.timeline))
        defects = []
        duration = check_timeline(timeline, None, defects)["expected_seconds"]
        need(not defects, "时间线结构异常")
        if args.report:
            count = audit(plan, timeline, json.loads(args.report.read_bytes()), duration)
            out = {"source_checks_passed": count, "scope": "仅核查表，非整片验收"}
        else:
            pts = build(plan, timeline, duration)
            out = {"tasks": pts, "scene_checks": {k: {"status": "pending","observation": ""} for k in pts}}
        print(json.dumps(out, ensure_ascii=False, indent=2))
    except (ValueError, KeyError, TypeError, AttributeError, OSError) as exc:
        cli.exit(2, f"{exc}\n")


if __name__ == "__main__":
    main()
