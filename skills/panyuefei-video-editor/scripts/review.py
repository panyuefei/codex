#!/usr/bin/env python3
"""Check one actual export and a reviewer's report without changing the project."""
import argparse
import hashlib
import json
import math
import shutil
import subprocess
import sys
from fractions import Fraction
from pathlib import Path

sys.dont_write_bytecode = True
from materials import audio_window
import export_audit


CHECKS = ("captions", "framing", "evidence", "audio", "style")
STYLE_CHECKS = ("bgm", "layout", "opening")


def digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as file:
        for block in iter(lambda: file.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest()


def read_object(path):
    raw = path.read_bytes()
    item = json.loads(raw.decode("utf-8-sig"))
    if not isinstance(item, dict) or not item:
        raise ValueError(f"{path.name} 应为非空 JSON 对象")
    return item, hashlib.sha256(raw).hexdigest()


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def seconds(value):
    if type(value) not in (float, int) or not math.isfinite(value) or value < 0:
        raise ValueError("需要非负有限秒数")
    return value


def timecode(value):
    if isinstance(value, str):
        parts = value.split(":")
        if len(parts) not in (2, 3) or not all(p.isdigit() for p in parts[:-1]):
            raise ValueError("时码使用 MM:SS.mmm 或 HH:MM:SS.mmm")
        tail = float(parts[-1])
        if not 0 <= tail < 60 or (len(parts) == 3 and int(parts[1]) >= 60):
            raise ValueError("无效的时码")
        value = sum(int(n) * 60**(len(parts)-i-1) for i, n in enumerate(parts[:-1])) + tail
    return seconds(value)


def probe_media(path, executable):
    candidates = [executable] if executable else [
        shutil.which("ffprobe"), "/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe",
        Path.home() / "Library/Application Support/qianfan-desktop-app/lightsandbox/native/bin/ffprobe",
        "/Applications/CapCut.app/Contents/Resources/ffprobe",
    ]
    binary = next((p for p in candidates if p and Path(p).is_file()), None)
    if not binary:
        raise OSError("找不到 ffprobe，可通过 --probe 指定本机可执行文件")
    result = subprocess.run([binary, "-v", "error", "-protocol_whitelist", "file,pipe",
                             "-show_streams", "-show_format", "-of", "json", path.resolve()],
                            capture_output=True, text=True, timeout=60)
    if result.returncode:
        raise ValueError("ffprobe 无法解析成片：" + result.stderr.strip()[-300:])
    return json.loads(result.stdout)


def check_timeline(timeline, media, defects):
    spec = {k: timeline[k] for k in ("fps", "width", "height")}
    fps = spec["fps"]
    native = "shots" in timeline and "clips" not in timeline
    clips = ([s for s in timeline["shots"] if s.get("layer", 0) == 0] if native else timeline["clips"])
    if type(fps) is not int or fps <= 0 or not clips:
        raise ValueError("时间线缺少有效剪段或帧率")
    position = 0.0
    frames = 0
    if native:
        clips.sort(key=lambda s: seconds(s["at"]))
    for i, clip in enumerate(clips):
        if native:
            position = seconds(clip["at"])
            if int(position * fps + 0.5) != frames:
                raise ValueError(f"原生主轨第 {i + 1} 段有缺口或重叠")
            duration = seconds(clip["dur"])
        else:
            duration = seconds(clip["end"]) - seconds(clip["start"])
        position += duration
        stop = int(position * fps + 0.5)
        if duration <= 0 or stop <= frames:
            raise ValueError(f"时间线片段 {i + 1} 为空或不足一帧")
        frames = stop
    expected = frames / fps
    if native and abs(seconds(timeline["duration"]) - expected) > .002:
        defects.append("原生主轨长度与工程时长不一致")
    measured = {"expected_seconds": expected, "expected_frames": frames}
    end_limit = expected
    if media is not None:
        streams = media.get("streams", [])
        video = next((s for s in streams if s.get("codec_type") == "video"), None)
        audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
        if not video:
            defects.append("成片没有视频轨")
        else:
            length = float(video.get("duration") or media["format"]["duration"])
            rate = float(Fraction(video["avg_frame_rate"]))
            if not math.isfinite(length) or length <= 0:
                raise ValueError("成片时长无效")
            measured.update(video_seconds=length, video_fps=rate, width=video["width"], height=video["height"])
            end_limit = min(end_limit, length)
            if abs(length - expected) > 0.002:
                defects.append(f"成片画面 {length:.3f} 秒，时间线 {expected:.3f} 秒")
            if abs(rate - fps) > .001 or (video["width"], video["height"]) != (spec["width"], spec["height"]):
                defects.append("成片帧率或尺寸与时间线不一致")
            if video.get("nb_frames") not in (None, "N/A") and int(video["nb_frames"]) != frames:
                defects.append(f"成片 {video['nb_frames']} 帧，时间线 {frames} 帧")
        if not audio:
            defects.append("成片没有音轨")
        elif audio.get("duration") not in (None, "N/A"):
            measured["audio_seconds"] = float(audio["duration"])
            delta = measured["audio_seconds"] - expected
            # CapCut's AAC export can retain up to three final codec packets.
            tolerance = (.03 if not native or audio.get("codec_name") != "aac"
                         else max(.03, 3072 / int(audio["sample_rate"]) + .001))
            if delta < -.03 or delta > tolerance:
                defects.append("音轨时长与画面边界不符")
    previous = 0.0
    captions = timeline.get("captions", [])
    if native:
        captions = sorted(({"text": t["text"], "start": seconds(t["at"]),
                            "end": seconds(t["at"]) + seconds(t["dur"])}
                           for t in timeline["texts"] if t.get("kind") == "caption" and t.get("visible", True)),
                          key=lambda cue: cue["start"])
    for i, cue in enumerate(captions, start=1):
        start, end = seconds(cue["start"]), seconds(cue["end"])
        if start < previous - 1e-7 or end <= start or end > end_limit + .00001 or not nonempty(cue["text"]):
            defects.append(f"第 {i} 条字幕越界、重叠、无时长或无可读文字")
        previous = end
    return measured


def music_windows(timeline, root, probe, end):
    """Find source-backed, audible-intent music cues; actual listening is recorded separately."""
    native = "shots" in timeline and "clips" not in timeline
    cues = ([s for s in timeline["audio"] if s.get("kind") == "music"]
            if native else timeline.get("music", []))
    ranges, cached = [], {}
    for cue in cues:
        start = seconds(cue["src"] if native else cue["start"])
        at = seconds(cue["at"])
        length = seconds(cue["dur"] if native else cue["duration"])
        gain = seconds(cue.get("volume", cue.get("gain", 1)) if native else cue["gain"])
        if not length or not gain or at + length > end + 1e-6:
            continue
        keyframes = [k for k in cue.get("keyframes", []) if k.get("property") == "volume"]
        if keyframes and not any(seconds(k["value"]) > 0 for k in keyframes):
            continue
        path = (root / Path(cue["path"] if native else cue["source"]).expanduser()).resolve()
        if path not in cached:
            info = probe_media(path, probe)
            streams = [s for s in info["streams"] if not s.get("disposition", {}).get("attached_pic")]
            audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
            cached[path] = audio_window(audio, info["format"], streams)
        window = cached[path]
        if window and start >= window["start_s"] - 1e-6 and start + length <= window["end_s"] + 1e-6:
            ranges.append((at, at + length))
    return ranges


def motion_focus_checks(plan, report, end):
    """Require observations of the delivered film only for scenes using a motion template."""
    matches = plan.get("motion_library", {}).get("matches", [])
    selected = [item for item in matches if item.get("selected")]
    if not selected:
        return []
    scenes = {s["id"].strip(): s for s in plan["brief"]["motion_scenes"]}
    cards = {(c["id"], c["version"]): c for c in plan["motion_library"].get("cards", [])}
    reviews = report.get("motion_checks", {})
    gaps = []
    for match in selected:
        scene_id = match["scene"]
        entry = reviews.get(scene_id) if isinstance(reviews, dict) else None
        if not isinstance(entry, dict) or entry.get("status") != "pass" or not nonempty(entry.get("cut_out")):
            gaps.append(f"{scene_id} 需要复核模板段落的关键词、停留和出镜接点")
            continue
        scene = scenes[scene_id]
        card = cards.get((match.get("template"), match.get("version")), {})
        evidence = card.get("match", {}).get("evidence_block")
        if evidence:
            take = scene[evidence["key"]]
            if any(entry.get(k) != take[k] for k in evidence["fields"]):
                gaps.append(f"{scene_id} 的实录来源与剪点需对回本期已选素材")
            objects = scene["objects"] if evidence.get("by_phrase") else evidence["cues"]
        elif match.get("template") == "source-quote-focus":
            page = scene["source_page"]
            if any(entry.get(k) != page[k] for k in ("source", "quote")):
                gaps.append(f"{scene_id} 的出处及原句须与本段实际使用的原页一致")
            objects = ["原页", "强调", "停读"]
        elif match.get("template") == "paired-photo-comparison":
            if entry.get("field_source") != scene["field_take"]["source"]:
                gaps.append(f"{scene_id} 的现场素材与源时段须对回导演选用的实拍")
            objects = ["现场动作", "实际结果"]
        elif match.get("template") == "object-question-opener":
            opener = scene["object_opener"]
            if entry.get("pickup") != opener["pickup"] or entry.get("material") != opener["material"]:
                gaps.append(f"{scene_id} 的真人接话及实拍或示意须对回已选开头")
            objects = ["物件", "变化", "真人接话"]
        else:
            objects = [name.strip() for name in scene["objects"]]
            if match.get("template") == "timeline-evidence-rewind":
                if entry.get("source") != scene["time_rewind"]["source"]:
                    gaps.append(f"{scene_id} 的历史落点须对回本段选定的出处")
                objects.append("出处")
            elif match.get("template") == "housing-cutaway":
                if any(entry.get(k) != scene["cutaway"][k] for k in ("source", "anchor")):
                    gaps.append(f"{scene_id} 的剖面依据与固定外形参照须对应本期素材")
            elif match.get("template") == "four-records-one-deal":
                group = scene["record_group"]
                if (entry.get("center") != group["center"] or entry.get("source") != group["source"]
                        or not nonempty(entry.get("overview"))):
                    gaps.append(f"{scene_id} 须对回共同对象及其依据，并写明拉开时能看清的对应关系")
        cues = entry.get("cues")
        if not isinstance(cues, list) or len(cues) != len(objects):
            gaps.append(f"{scene_id} 应逐一记录本段 {len(objects)} 个对象的实际成片落点")
            continue
        previous = -1
        for index, (obj, cue) in enumerate(zip(objects, cues)):
            if not isinstance(cue, dict) or cue.get("object") != obj or not nonempty(cue.get("evidence")):
                gaps.append(f"{scene_id} 缺少「{obj}」在对应时刻的实际画面观察")
                continue
            try:
                stamp = timecode(cue.get("timecode"))
                # The old record can become readable on the very frame the scale stops.
                shared_stop = match.get("template") == "timeline-evidence-rewind" and index == len(objects) - 1
                if stamp >= end or stamp < previous or (stamp == previous and not shared_stop):
                    raise ValueError("顺序或范围无效")
                previous = stamp
            except (ValueError, TypeError):
                gaps.append(f"{scene_id} 的「{obj}」需要按顺序落在本次实际导出内的时码")
    return gaps


def studio_aesthetic_gaps(report, end):
    """The reviewer anchors an aesthetic judgment to what actually played in this export."""
    review = report.get("studio_aesthetics", {})
    gaps = []
    for key, label in (("pace_sound", "节奏、情绪和音乐"), ("visual_language", "栏目一致性和本期创意")):
        row = review.get(key) if isinstance(review, dict) else None
        if not isinstance(row, dict) or not nonempty(row.get("observation")):
            gaps.append(f"口播审美需要本版{label}的一处具体声画观察")
            continue
        try:
            if timecode(row.get("timecode")) >= end:
                raise ValueError("时码超出成片")
        except (TypeError, ValueError):
            gaps.append(f"口播{label}的观察需落在本版实际成片时码")
    return gaps


def delivery_style(plan, timeline, report, result, path, probe):
    checks = plan.get("delivery_checks")
    if not isinstance(checks, list) or any(k not in STYLE_CHECKS for k in checks):
        return ["方案 delivery_checks 只接受 bgm、layout、opening 的数组"]
    end = result["measured"].get("video_seconds")
    if (not result["draft_available"] or end is None or len(result["artifacts"]) != 3
            or report.get("artifacts") != result["artifacts"]):
        return ["创作验收需要绑定本次计划、时间线和实际导出的报告"]
    exceptions = plan.get("brief", {}).get("style_exceptions", {})
    if not isinstance(exceptions, dict) or any(k not in STYLE_CHECKS or not nonempty(v) for k, v in exceptions.items()):
        return ["brief.style_exceptions 须逐项写明本片用户的例外指示原话"]
    gaps = motion_focus_checks(plan, report, end)
    if plan.get("studio_workflow", {}).get("protocol") == "pantan.studio.v1":
        gaps.extend(studio_aesthetic_gaps(report, end))
    entries = report.get("style_checks", {})
    for key in checks:
        entry = entries.get(key) if isinstance(entries, dict) else None
        if not isinstance(entry, dict):
            gaps.append(f"{key} 缺少本版成片的复核记录")
            entry = {}
        else:
            if entry.get("status") != "pass" or not nonempty(entry.get("evidence")):
                gaps.append(f"{key} 需要通过状态及实际成片观察")
        stamp = None
        try:
            stamp = timecode(entry.get("timecode"))
            if stamp >= end:
                raise ValueError("超出成片")
        except (ValueError, TypeError):
            gaps.append(f"{key} 缺少有效成片时码")
        if key in exceptions:
            continue
        if key == "bgm":
            ranges = music_windows(timeline, path.parent, probe, end)
            if not ranges:
                gaps.append("bgm 时间线没有位于成片和源音轨有效区间的正增益音乐")
            elif stamp is not None and not any(left <= stamp < right for left, right in ranges):
                gaps.append("bgm 试听时码未落在配乐段内")
            if not nonempty(entry.get("source")) or entry.get("listened") is not True:
                gaps.append("bgm 需要配乐出处和实际试听确认，频谱或 AAC 轨不代替试听")
        elif key == "layout" and not nonempty(entry.get("reference")):
            gaps.append("layout 缺少当期作者参照片或版式源")
        elif key == "opening":
            if stamp is not None and stamp >= 20:
                gaps.append("opening 英雄镜头首次出现的时码须落在前 20 秒")
            try:
                back = timecode(entry.get("cut_back"))
                if stamp is None or not stamp < back < end:
                    raise ValueError("交接时码无效")
            except (ValueError, TypeError):
                gaps.append("opening 需要英雄镜头之后切回正文的实际成片时码")
    return gaps


def check_report(report, result, end):
    pending, defects = result["review_gaps"], result["defects"]
    if report.get("artifacts") != result["artifacts"] or len(result["artifacts"]) != 3:
        pending.append("监督记录绑定的文件不完整或已改变，需要重看当前版本")
        return
    reviewer = report.get("reviewer", {})
    if not isinstance(reviewer, dict):
        reviewer = {}
    mode = reviewer.get("mode")
    result["review_mode"] = mode
    result["blind"] = reviewer.get("blind") if type(reviewer.get("blind")) is bool else None
    if mode != "independent" or not nonempty(reviewer.get("name")):
        pending.append("尚无署名独立复核；同一制作者回看记作 self")
    if result["blind"] is None:
        pending.append("缺少盲审条件记录")
    checks = report.get("checks", {})
    for key in CHECKS:
        entry = checks.get(key) if isinstance(checks, dict) else None
        if not isinstance(entry, dict) or not nonempty(entry.get("evidence")):
            pending.append(f"缺少 {key} 复核证据")
        elif entry.get("status") == "fail":
            defects.append(f"{key} 未过：{entry['evidence']}")
        elif entry.get("status") != "pass":
            pending.append(f"{key} 尚未核准")
    issues = report.get("issues")
    if not isinstance(issues, list):
        pending.append("缺少逐时码问题清单；确认无问题时填写空数组")
        issues = []
    ids = set()
    for n, row in enumerate(issues, 1):
        if not isinstance(row, dict) or not all(nonempty(row.get(k)) for k in ("id", "owner", "finding", "rework")):
            pending.append(f"问题 {n} 缺少编号、责任人、观察或返工动作")
            continue
        issue_id = row["id"]
        if issue_id in ids:
            pending.append(f"问题编号重复：{issue_id}")
        ids.add(issue_id)
        severity, state = row.get("severity"), row.get("status")
        if row.get("category") not in ("technical", "style") or severity not in ("blocker", "major", "minor") or state not in ("resolved", "open"):
            pending.append(f"{issue_id} 缺少明确的性质、严重度或处理状态")
        try:
            stamp = timecode(row.get("timecode"))
            if end is not None and stamp > end + .001:
                raise ValueError("超过成片时长")
        except (TypeError, ValueError) as exc:
            pending.append(f"{issue_id} 成片时码无效：{exc}")
        closed = state == "resolved" and nonempty(row.get("recheck"))
        if severity in ("major", "blocker") and not closed:
            defects.append(f"{issue_id} {severity} 尚未复验闭环，交 {row['owner']}：{row['rework']}")
        elif state == "resolved" and not closed:
            pending.append(f"{issue_id} 缺少返工后复验说明")
        elif state == "open":
            result["open_minor_issues"].append(issue_id)
    author = report.get("author_approval", "unreviewed")
    if author == "unreviewed":
        return
    if author not in ("approved", "changes_requested") or not nonempty(report.get("author_evidence")):
        pending.append("本人意见缺少可核对的原话或版本依据")
        return
    result["author_approval"] = author
    if author == "changes_requested":
        defects.append("本人要求继续修改该版本")


def review(args):
    result = {"status": "needs_review", "draft_available": False, "approved_for_release": False,
              "author_confirmed": False, "author_approval": "unreviewed", "review_mode": None, "blind": None,
              "artifacts": {}, "measured": {}, "defects": [], "review_gaps": [], "open_minor_issues": []}
    artifacts, gaps, defects = result["artifacts"], result["review_gaps"], result["defects"]
    plan, timeline, report = {}, None, {}
    for role, path in (("plan", args.plan), ("timeline", args.timeline)):
        try:
            data, signature = read_object(path)
            artifacts[f"{role}_sha256"] = signature
            if role == "timeline":
                timeline = data
            else:
                plan = data
        except (OSError, ValueError) as exc:
            gaps.append(f"{role} 无法核验：{exc}")
    media = None
    try:
        artifacts["video_sha256"] = digest(args.video)
        media = probe_media(args.video, args.probe)
        result["draft_available"] = any(s.get("codec_type") == "video" for s in media.get("streams", []))
    except (OSError, subprocess.TimeoutExpired) as exc:
        gaps.append(f"无法读取或检查成片：{exc}")
    except ValueError as exc:
        defects.append(str(exc))
    if timeline is not None:
        try:
            result["measured"] = check_timeline(timeline, media, defects)
        except (KeyError, ValueError, TypeError, ZeroDivisionError) as exc:
            defects.append(f"无法核对时间线或成片轨道：{exc}")
    if args.report:
        try:
            report, _ = read_object(args.report)
            check_report(report, result, result["measured"].get("video_seconds"))
        except (OSError, ValueError) as exc:
            gaps.append(f"监督报告无法读取：{exc}")
    else:
        gaps.append("等待监督对这一版填写复核报告")
    if "delivery_checks" in plan or getattr(args, "require_style", False):
        try:
            style_gaps = delivery_style(plan, timeline, report, result, args.timeline, args.probe)
        except (OSError, subprocess.TimeoutExpired, AttributeError, KeyError, TypeError, ValueError) as exc:
            style_gaps = [f"无法核实创作验收：{exc}"]
        result["style_gaps"] = style_gaps
        result["style_pass"] = not style_gaps and not defects
        gaps.extend(style_gaps)
    if plan.get("review_protocol") == export_audit.PROTOCOL or getattr(args, "audit", False):
        if timeline is not None and result["draft_available"] and len(artifacts) == 3:
            try:
                output = getattr(args, "audit_dir", None) or args.timeline.parent / "审片证据"
                audit = export_audit.screen(args.video, plan, timeline, args.timeline.parent, artifacts,
                                            result["measured"]["video_seconds"], output, args.probe,
                                            getattr(args, "ffmpeg", None))
                result["export_audit"] = audit
                audit_gaps, audit_defects = export_audit.disposition(audit, report)
                gaps.extend(audit_gaps)
                defects.extend(audit_defects)
            except (OSError, ValueError, ImportError, subprocess.SubprocessError, KeyError, TypeError) as exc:
                gaps.append(f"成片巡检未完成：{exc}")
        else:
            gaps.append("成片巡检缺少可解码导出、时间线或方案")
    result["status"] = "changes" if defects else ("needs_review" if gaps else "pass")
    result["author_confirmed"] = result["author_approval"] == "approved"
    result["approved_for_release"] = result["status"] == "pass" and result["author_confirmed"]
    return result


def remember(args, result):
    """Record observations on the inspected export without promoting them to the author's preferences."""
    if not args.report:
        raise ValueError("--remember requires a report")
    plan, _ = read_object(args.plan)
    report, _ = read_object(args.report)
    if (len(result["artifacts"]) != 3 or report.get("artifacts") != result["artifacts"]
            or not result["draft_available"]):
        raise ValueError("不能把失效报告或不可查看的成片写为剪辑经验")
    if result["review_mode"] not in ("self","independent"):
        raise ValueError("记录前请注明监督来源")
    sig = result["artifacts"]["video_sha256"][:16]
    saved = []
    for issue in report["issues"]:
        fields = ("id","finding","owner","rework","category","severity","status")
        if not isinstance(issue,dict) or not all(nonempty(issue.get(k)) for k in fields):
            raise ValueError("登记的问题缺字段")
        stamp = timecode(issue["timecode"])
        if stamp > result["measured"]["video_seconds"] + 0.001:
            raise ValueError("问题时码超出成片")
        closed = issue["status"] == "resolved"
        if closed and not nonempty(issue.get("recheck")):
            raise ValueError("已修复的问题需要实际复验")
        note = {"type":"feedback","case":plan["case"],"scope":plan["recipe"],
                "kind":"observe","level":"case","quote":f"监督观察（{result['review_mode']}）：{issue['finding']}",
                "lesson":f"{issue['owner']} / {issue['severity']} / {issue['status']}：{issue['rework']}",
                "timecode":f"成片 {sig} / {stamp:.3f} 秒"}
        if closed:
            note["lesson"] += f"；复验：{issue['recheck']}"
            if issue["category"] == "technical":
                note["transfer"] = "candidate"
        fingerprint = hashlib.sha256(json.dumps(note,ensure_ascii=False,sort_keys=True).encode()).hexdigest()[:16]
        note["event_id"] = f"{plan['case']}/review/{sig}/{issue['id']}/{fingerprint}"
        command=[sys.executable,str(Path(__file__).with_name("memory.py"))]
        if args.db:
            command.extend(["--db",str(args.db)])
        recorded=subprocess.run(command+["record","-"],input=json.dumps(note,ensure_ascii=False),
                                capture_output=True,text=True)
        if recorded.returncode:
            raise ValueError(recorded.stderr.strip())
        saved.append(json.loads(recorded.stdout)["event_id"])
    return saved


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for role in ("plan", "timeline", "video"):
        parser.add_argument("--" + role, required=True, type=Path)
    parser.add_argument("--report", type=Path)
    parser.add_argument("--audit", action="store_true", help="为历史方案启用当前的全片监督")
    parser.add_argument("--audit-dir", type=Path, help="存放逐帧筛查、边界图与配乐证据的目录")
    parser.add_argument("--ffmpeg", help="可选，实际媒体解码器路径")
    parser.add_argument("--probe", help="absolute path to ffprobe")
    parser.add_argument("--require-pass", action="store_true")
    parser.add_argument("--require-style", action="store_true", help="核对本期出片规定和与实际导出绑定的风格复核")
    parser.add_argument("--remember", action="store_true", help="persist issues and verified lessons bound to this export")
    parser.add_argument("--db", type=Path, help="isolated feedback DB for testing")
    options = parser.parse_args()
    outcome = review(options)
    if options.remember:
        try:
            outcome["memory_events"] = remember(options,outcome)
        except (KeyError,ValueError,OSError,TypeError) as exc:
            sys.exit(f"反馈未完整登记：{exc}")
    print(json.dumps(outcome, ensure_ascii=False, indent=2))
    failed = ((options.require_pass and outcome["status"] != "pass")
              or (options.require_style and not outcome.get("style_pass", False)))
    sys.exit(2 if failed else 0)
