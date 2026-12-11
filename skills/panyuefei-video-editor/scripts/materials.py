#!/usr/bin/env python3
"""Track shot requests, source candidates and cut-ready media for one edit."""
import argparse
import fcntl
import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from fractions import Fraction
from pathlib import Path
from urllib.parse import urlsplit


def check(ok, message):
    if not ok:
        raise ValueError(message)


def required(obj, *keys):
    check(isinstance(obj, dict), "输入必须是 JSON 对象")
    for key in keys:
        check(isinstance(obj.get(key), str) and obj[key].strip(), f"需要非空字段 {key}")


def positive(value, zero=False):
    return type(value) in (int, float) and math.isfinite(value) and (value >= 0 if zero else value > 0)


def read_input(filename):
    if filename == "-":
        return json.load(sys.stdin)
    with open(filename, encoding="utf-8") as stream:
        return json.load(stream)


@contextmanager
def book_at(path, write):
    if write:
        path.parent.mkdir(parents=True, exist_ok=True)
    else:
        check(path.is_file(), "素材账本不存在。先用 need 登记缺片单。")
    with path.with_suffix(path.suffix + ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX if write else fcntl.LOCK_SH)
        data = read_input(path) if path.is_file() else {"version": 1, "needs": {}, "candidates": {}}
        check(data.get("version") == 1, "无法识别的素材账本版本")
        yield data
        if write:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                             delete=False) as tmp:
                temp_path = Path(tmp.name)
                try:
                    json.dump(data, tmp, ensure_ascii=False, indent=2)
                    tmp.write("\n")
                    tmp.flush()
                    os.fsync(tmp.fileno())
                except BaseException:
                    temp_path.unlink(missing_ok=True)
                    raise
            try:
                os.replace(temp_path, path)
            finally:
                temp_path.unlink(missing_ok=True)


def update_need(book, row):
    required(row, "id", "claim", "shot", "layout", "use", "purpose", "media")
    check(row["purpose"] in ("evidence", "illustration"), "purpose 选 evidence 或 illustration")
    check(row["media"] in ("video", "image", "audio"), "media 选 video、image 或 audio")
    check(positive(row.get("duration_s")), "duration_s 为单个可用镜头的最短秒数")
    book["needs"][row["id"]] = row


def audio_window(audio, container, streams):
    if not audio:
        return None
    length = audio.get("duration")
    if length in (None, "N/A"):
        ticks, unit = audio.get("duration_ts"), audio.get("time_base")
        if ticks not in (None, "N/A") and unit not in (None, "N/A", "0/0"):
            length = int(ticks) * Fraction(unit)
        elif len(streams) == 1:
            length = container.get("duration")
    if length in (None, "N/A") or not positive(float(length)):
        return None
    base = container.get("start_time")
    first = audio.get("start_time")
    if first in (None, "N/A") and len(streams) != 1:
        return None
    base = float(base) if base not in (None, "N/A") else 0.0
    first = float(first) - base if first not in (None, "N/A") else 0.0
    return {"stream_index": audio["index"], "start_s": max(0.0, first),
            "end_s": first + float(length)}


def audio_range_issue(snapshot, start, end):
    if not snapshot.get("has_audio"):
        return "素材没有音轨"
    window = snapshot.get("audio_window")
    if window is None:
        return "无法核实第一条音轨的起止时间"
    if start is not None and (start < window["start_s"]-1e-6 or end > window["end_s"]+1e-6):
        return "选段超过音轨实际起止时间"
    return None


def media_probe(raw_path, executable):
    if executable:
        options = [Path(executable).expanduser()]
    else:
        options = [Path(name) for name in (shutil.which("ffprobe"),) if name]
        options.extend([Path("/opt/homebrew/bin/ffprobe"), Path("/usr/local/bin/ffprobe"),
                        Path.home() / "Library/Application Support/qianfan-desktop-app/lightsandbox/native/bin/ffprobe",
                        Path("/Applications/CapCut.app/Contents/Resources/ffprobe")])
    tool = next((p for p in options if p.is_file() and os.access(p, os.X_OK)), None)
    check(tool, "找不到 ffprobe，可传 --probe 绝对路径")
    result = subprocess.run([tool, "-v", "error", "-protocol_whitelist", "file,pipe",
                             "-show_format", "-show_streams", "-of", "json", raw_path],
                            capture_output=True, text=True, timeout=45)
    check(result.returncode == 0, "ffprobe 无法识别该本地文件")
    info = json.loads(result.stdout)
    streams = [s for s in info.get("streams", []) if not s.get("disposition", {}).get("attached_pic")]
    video = next((s for s in streams if s["codec_type"] == "video"), None)
    audio = next((s for s in streams if s["codec_type"] == "audio"), None)
    check(video or audio, "文件缺少音视频轨或静态图像")
    container = info.get("format", {})
    fmt = container.get("format_name", "")
    is_image = bool(video and not audio and (fmt in ("image2", "image2pipe") or fmt.endswith("_pipe")))
    kind = "image" if is_image else "video" if video else "audio"
    raw_duration = (video or audio).get("duration")
    if raw_duration in (None, "N/A"):
        raw_duration = container.get("duration")
    duration = float(raw_duration) if raw_duration not in ("N/A", None) else None
    check(is_image or positive(duration), "无法核实素材时长")
    digest = hashlib.sha256()
    with raw_path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return {"media": kind, "duration_s": duration, "width": (video or {}).get("width"),
            "height": (video or {}).get("height"), "has_audio": bool(audio),
            "audio_window": audio_window(audio, container, streams), "sha256": digest.hexdigest()}


def validate_candidate(row, book):
    required(row, "id", "need_id", "source", "origin", "depicts")
    check(row["need_id"] in book["needs"], "缺片编号不存在")
    check(row["origin"] in ("original", "third_party", "generated", "reconstruction"), "origin 类别无效")
    if row["id"] in book["candidates"]:
        check(book["candidates"][row["id"]]["need_id"] == row["need_id"], "同一候选编号不能改绑缺片单")
    if row["origin"] == "third_party" or row.get("page_url"):
        link = urlsplit(row.get("page_url", ""))
        check(link.scheme in ("https", "http") and link.hostname and link.username is None
              and link.password is None, "第三方素材须登记 http(s) 原始页面或发布直链")
    rights = row.get("rights", {})
    check(isinstance(rights, dict) and rights.get("status") in ("permitted", "unresolved", "restricted"),
          "rights.status 应为 permitted、unresolved 或 restricted")
    if rights["status"] == "permitted":
        required(rights, "basis")
        check(isinstance(rights.get("uses"), list) and rights["uses"]
              and all(isinstance(v, str) and v.strip() for v in rights["uses"]), "需列明许可用途 uses")
    temporal = [row.get(key) for key in ("in_s", "out_s")]
    if temporal != [None, None]:
        start, end = temporal
        check(positive(start, zero=True) and positive(end) and end > start, "入出点须为有效秒数")
    for k in ("local_path", "verified", "layout_check"):
        if row.get(k) is not None:
            check(isinstance(row[k], str), f"{k} 应为文本")


def add_candidate(book, row, root, probe):
    validate_candidate(row, book)
    row = {k: v for k, v in row.items() if k != "snapshot"}
    if row.get("local_path"):
        path = (root / Path(row["local_path"]).expanduser()).resolve(strict=True)
        check(path.is_file(), "素材路径不是普通文件")
        row["local_path"] = str(path)
        row["snapshot"] = media_probe(path, probe)
        if book["needs"][row["need_id"]]["media"] == "audio":
            if row.get("out_s") is not None and row["snapshot"]["audio_window"]:
                issue = audio_range_issue(row["snapshot"], row["in_s"], row["out_s"])
                check(not issue, issue)
        elif row["snapshot"]["media"] != "image" and row.get("out_s") is not None:
            check(row["out_s"] <= row["snapshot"]["duration_s"]+1e-6, "出点超过文件时长")
    book["candidates"][row["id"]] = row


def status(need, candidate, probe, cache):
    issues = []
    rights = candidate["rights"]
    if rights["status"] != "permitted" or need["use"] not in rights.get("uses", []):
        issues.append("许可尚未覆盖本项交付")
    if need["purpose"] == "evidence" and candidate["origin"] in ("generated", "reconstruction"):
        issues.append("生成或重现场景只能作示意")
    if not (candidate.get("verified") or "").strip():
        issues.append("待核对人物、场次、动作或出处")
    if need["media"] != "audio" and not (candidate.get("layout_check") or "").strip():
        issues.append("待核对指定构图下对象是否可辨")
    snapshot = candidate.get("snapshot")
    local = candidate.get("local_path")
    if not snapshot or not local or not Path(local).is_file():
        issues.append("缺已登记的本地素材")
    else:
        if local not in cache:
            try:
                cache[local] = media_probe(Path(local), probe)
            except (ValueError, OSError, subprocess.SubprocessError) as err:
                cache[local] = str(err)
        now = cache[local]
        if isinstance(now, str):
            issues.append(now)
        elif now["sha256"] != snapshot["sha256"]:
            issues.append("本地文件已变化，请复核后重新登记")
        else:
            snapshot = now
            candidate = {**candidate, "snapshot": now}
        start, end = candidate.get("in_s"), candidate.get("out_s")
        if need["media"] == "audio":
            issue = audio_range_issue(snapshot, start, end)
            if issue:
                issues.append(issue)
        elif snapshot["media"] != need["media"]:
            issues.append("素材种类与所缺镜头不符")
        if need["media"] != "image":
            if start is None or end is None:
                issues.append("缺源入出点")
            elif end - start + 1e-6 < need["duration_s"]:
                issues.append("候选段不足所需时长")
    return {"candidate": candidate, "ready": not issues, "issues": issues}


def report(book, action, probe):
    groups, cache = [], {}
    for need in book["needs"].values():
        options = [status(need, row, probe, cache) for row in book["candidates"].values()
                   if row["need_id"] == need["id"]]
        ready = [opt["candidate"] for opt in options if opt["ready"]]
        if action == "handoff" and ready:
            groups.append({"need": need, "ready": ready})
        if action == "gaps" and not ready:
            groups.append({"need": need, "candidates": options})
        if action == "list":
            groups.append({"need": need, "candidates": options})
    return groups


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--book", type=Path, required=True)
    parser.add_argument("--probe", help="指定本机 ffprobe")
    actions = parser.add_subparsers(dest="action", required=True)
    for name in ("need", "add"):
        actions.add_parser(name).add_argument("json", help="JSON 文件或标准输入 -")
    for name in ("list", "gaps", "handoff"):
        actions.add_parser(name)
    args = parser.parse_args()
    path = args.book.expanduser().resolve()
    write = args.action in ("need", "add")
    with book_at(path, write) as book:
        if write:
            row = read_input(args.json)
            if args.action == "need":
                update_need(book, row)
            else:
                add_candidate(book, row, path.parent, args.probe)
            result = {"registered": row["id"]}
        else:
            result = report(book, args.action, args.probe)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, KeyError, subprocess.SubprocessError) as exc:
        sys.exit(f"素材登记失败：{exc}")
