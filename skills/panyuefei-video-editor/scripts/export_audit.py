"""Tie full-export screening and the reviewer's dispositions to the delivered files."""
import fcntl
import hashlib
import json
import math
import tempfile
from pathlib import Path

PROTOCOL = "full-export-v1"


def picture_window(plan, timeline):
    """Use the actual native/program viewport when available, otherwise scan the canvas."""
    w, h = timeline.get("width"), timeline.get("height")
    if not w or not h:
        return None
    viewport = (timeline.get("frame") or {}).get("viewport")
    if viewport:
        return tuple(value / scale for value, scale in zip(viewport, (w, h, w, h)))
    design = plan.get("settings", {}).get("frame_design", {})
    return design.get("portrait_window" if h >= w else "landscape_window")


def layer_boundaries(timeline, end):
    stamps = set()
    elapsed = 0.0
    for clip in timeline.get("clips", []):
        elapsed += clip["end"] - clip["start"]
        stamps.add(elapsed)
    for key in ("shots", "texts", "effects", "captions", "broll", "overlays"):
        for layer in timeline.get(key, []):
            if layer.get("visible", True) is False:
                continue
            at = layer.get("at", layer.get("start"))
            duration = layer.get("dur", layer.get("duration"))
            if isinstance(at, (int, float)):
                stamps.add(at)
                stop = at + duration if isinstance(duration, (int, float)) else layer.get("end")
                if isinstance(stop, (int, float)):
                    stamps.add(stop)
    return sorted(t for t in stamps if math.isfinite(t) and 0 < t < end)


def write_json(path, value):
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False, encoding="utf-8") as f:
        temp = Path(f.name)
        try:
            json.dump(value, f, ensure_ascii=False, indent=2, allow_nan=False)
            f.write("\n")
        except BaseException:
            temp.unlink(missing_ok=True)
            raise
    temp.replace(path)


def visual_evidence(video, folder, artifacts, roi, boundaries, ffmpeg, ffprobe):
    from visual_audit import scan_video

    # Review and finish both use this entry. Reuse only intact evidence of these exact inputs.
    cache = folder / "verified-visual.json"
    inputs = {"artifacts": artifacts, "roi": list(roi) if roi else None, "boundaries": boundaries,
              "ffmpeg": str(ffmpeg), "ffprobe": str(ffprobe),
              "engine": hashlib.sha256(Path(__file__).with_name("visual_audit.py").read_bytes()).hexdigest()}
    def sheets(report):
        return [Path(page["path"]) for pages in report["artifacts"].values() for page in pages]

    if cache.is_file():
        try:
            saved = json.loads(cache.read_text())
            if saved["inputs"] == inputs and all(
                hashlib.sha256(path.read_bytes()).hexdigest() == saved["images"][str(path)]
                for path in sheets(saved["report"])
            ):
                return saved["report"]
        except (OSError, TypeError, ValueError, KeyError):
            pass
    report = scan_video(video, output_dir=folder / "visual", roi=roi, ffmpeg=ffmpeg,
                        ffprobe=ffprobe, boundary_seconds=boundaries)
    if report["status"] == "complete" and report.get("video_sha256") == artifacts["video_sha256"]:
        images = {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in sheets(report)}
        write_json(cache, {"inputs": inputs, "report": report, "images": images})
    return report


def screen(video, plan, timeline, root, artifacts, end, output, ffprobe=None, ffmpeg=None):
    from music_audit import audit_music

    # Each revision has its own evidence. Two reviewers can inspect the same export safely.
    signature = "-".join(artifacts[k][:12] for k in ("video_sha256", "timeline_sha256", "plan_sha256"))
    folder = output / signature
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / ".lock").open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        identity = video.stat()
        visual = visual_evidence(video, folder, artifacts, picture_window(plan, timeline),
                                 layer_boundaries(timeline, end), ffmpeg, ffprobe)
        exceptions = plan.get("brief", {}).get("style_exceptions", {})
        # Archived plans predate delivery_checks. Replays use the owner's usual music requirement.
        expected = "bgm" in plan.get("delivery_checks", ["bgm"]) and "bgm" not in exceptions
        music = audit_music(video, timeline, root, ffmpeg=ffmpeg, expected=expected)
        final = video.stat()
        if (identity.st_ino, identity.st_size, identity.st_mtime_ns) != (final.st_ino, final.st_size, final.st_mtime_ns):
            raise ValueError("巡检期间实际导出发生变化，须重验新导出")
        if visual.get("video_sha256") != artifacts["video_sha256"]:
            visual["status"] = "unverified"
            visual["error"] = "画面巡检所读文件与送审导出不一致"
        audit = {"protocol": PROTOCOL, "artifacts": dict(artifacts), "visual": visual, "music": music,
                 "evidence_file": str((folder / "export-audit.json").resolve())}
        write_json(folder / "export-audit.json", audit)
    return audit


def disposition(audit, report):
    """Screening proposes candidates. Verified content and author approval stay separate."""
    gaps, defects = [], []
    visual, music = audit["visual"], audit["music"]
    if visual["status"] != "complete":
        gaps.append("全片画面巡检未完成：" + str(visual.get("error") or visual.get("reason") or "请查像素巡检记录"))
    if music["status"] == "unverified" or music.get("gaps"):
        gaps.extend("配乐待核：" + msg for msg in (music.get("gaps") or ["来源或信号尚未验证"]))
    if music["status"] == "needs_review" and not music.get("findings"):
        gaps.append("成片配乐有待复核的区间")
    playback = report.get("export_review", {}) if report.get("artifacts") == audit["artifacts"] else {}
    if not isinstance(playback, dict):
        playback = {}
    observation = playback.get("observation")
    if (playback.get("full_speed_watched") is not True or playback.get("program_listened") is not True
            or not isinstance(observation, str) or not observation.strip()):
        gaps.append("需登记本版的全片原速观看、节目声试听及具体观察")
    sections = ["overview_evidence"]
    if visual.get("readback_windows"):
        sections.append("boundary_evidence")
    for field in sections:
        if not isinstance(playback.get(field), str) or not playback[field].strip():
            gaps.append(f"{field} 需写下本版全片缩略图或边界连续帧的具体发现")
    answers = playback.get("findings", {})
    if not isinstance(answers, dict):
        answers = {}
    for channel, group in (("visual", visual), ("music", music)):
        for issue in group["findings"]:
            key = f"{channel}/{issue['id']}"
            answer = answers.get(key)
            if not isinstance(answer, dict) or not isinstance(answer.get("evidence"), str) or not answer["evidence"].strip():
                gaps.append(f"巡检疑点 {key} 需要核对本版实际画面或声音")
                continue
            if answer.get("status") == "confirmed":
                defects.append(f"巡检确认 {key}：{answer['evidence']}")
            elif answer.get("status") not in ("intentional", "cleared"):
                gaps.append(f"巡检疑点 {key} 缺少复核结论")
    return gaps, defects
