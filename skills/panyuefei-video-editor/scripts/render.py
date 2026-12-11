#!/usr/bin/env python3
"""Render a reviewed, local version-1 editing timeline with FFmpeg."""
import argparse
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
from materials import audio_window


def require(test, message):
    if not test:
        raise ValueError(message)


def number(value, label, low=0):
    require(type(value) in (float, int) and math.isfinite(value) and value >= low,
            f"{label} 必须是大于等于 {low} 的有限数值")
    return value


def integer(value, label, low, high):
    require(type(value) is int and low <= value <= high, f"{label} 应为 {low} 至 {high} 的整数")
    return value


def fields(obj, allowed):
    require(isinstance(obj, dict), "时间线对象格式错误")
    extra = set(obj) - set(allowed.split())
    require(not extra, "未知字段：" + ", ".join(sorted(extra)))


def sec(value):
    return f"{value:.9f}"


def run(command, cwd=None):
    job = subprocess.run(command, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         text=True, errors="replace")
    if job.returncode:
        raise ValueError(f"{Path(command[0]).name} 失败：{job.stderr.strip()[-2200:]}")
    return job.stdout


def tools(directory, burn):
    candidates = [Path(directory).expanduser()] if directory else [
        Path(p).parent for p in [shutil.which("ffmpeg")] if p]
    if not directory:
        candidates.extend([Path("/opt/homebrew/bin"), Path("/usr/local/bin"),
                           Path.home() / "Library/Application Support/qianfan-desktop-app/lightsandbox/native/bin",
                           Path("/Applications/CapCut.app/Contents/Resources")])
    pairs = [(root/"ffmpeg",root/"ffprobe") for root in dict.fromkeys(candidates)]
    if not directory:
        runtime = Path.home()/"Library/Application Support/PanyuefeiVideoEditor/host-runtime/lib"
        for binary in sorted(runtime.glob("python*/site-packages/imageio_ffmpeg/binaries/ffmpeg-macos-*")):
            pairs.extend((binary,root/"ffprobe") for root in dict.fromkeys(candidates))
    for ffmpeg, probe in pairs:
        if not all(p.is_file() and os.access(p, os.X_OK) for p in (ffmpeg, probe)):
            continue
        try:
            run([probe, "-version"])
            encoders = run([ffmpeg, "-hide_banner", "-encoders"])
            filters = run([ffmpeg, "-hide_banner", "-filters"]) if burn else ""
        except (OSError, ValueError):
            if directory:
                raise
            continue
        if re.search(r"\blibx264\b", encoders) and re.search(r"\baac\b", encoders):
            if not burn or re.search(r"\bass\s+V->V", filters):
                return ffmpeg.resolve(), probe.resolve()
    raise ValueError("需要可用的 ffmpeg 和 ffprobe，包含 libx264、AAC，烧字幕时还需 ass 滤镜。可用 --ffmpeg-dir 指定。")


def metadata(probe, path):
    raw = run([probe, "-v", "error", "-protocol_whitelist", "file,pipe", "-show_streams",
               "-show_format", "-of", "json", path])
    return json.loads(raw)


class Media:
    def __init__(self, probe, root):
        self.probe, self.root, self.cache = probe, root, {}

    def file(self, name):
        require(isinstance(name, str) and name.strip(), "素材路径为空")
        path = (self.root / Path(name).expanduser()).resolve(strict=True)
        require(path.is_file(), f"素材不是文件：{path}")
        if path not in self.cache:
            self.cache[path] = metadata(self.probe, path)
        return path

    def stream(self, path, kind):
        return next((s for s in self.cache[path]["streams"] if s["codec_type"] == kind), None)

    def check(self, path, kind, start, length):
        stream = self.stream(path, kind)
        require(stream, f"{path.name} 缺 {kind} 轨")
        value = stream.get("duration") or self.cache[path]["format"].get("duration")
        if value in (None, "N/A"):
            value = self.cache[path]["format"].get("duration")
        require(value not in (None, "N/A"), f"无法核验 {path.name} 的时长")
        duration = float(value)
        require(start + length <= duration + 0.001, f"{path.name} 的 {kind} 选段超出 {duration:.3f} 秒")


class Graph:
    def __init__(self, media, fps):
        self.media, self.fps = media, fps
        self.inputs, self.filters = [], []
        self.input_count = 0

    def input(self, path, start=0, duration=None, repeat=False):
        index = self.input_count
        self.input_count += 1
        self.inputs.extend(["-protocol_whitelist", "file,pipe", "-threads", "1"])
        if repeat:
            self.inputs.extend(["-stream_loop", "-1"])
        if start:
            self.inputs.extend(["-ss", sec(start)])
        if duration is not None:
            self.inputs.extend(["-t", sec(duration)])
        self.inputs.extend(["-i", str(path)])
        return index

    def video(self, path, start, length, frames, label, width, height):
        index = self.input(path, start, length)
        fit = (f"scale=w='if(gte(dar,{width}/{height}),{width},max(2,trunc({height}*dar/2)*2))'"
               f":h='if(gte(dar,{width}/{height}),max(2,trunc({width}/dar/2)*2),{height})'")
        self.filters.append(
            f"[{index}:v:0]setpts=PTS-STARTPTS,{fit},setsar=1,"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black,format=yuv420p,"
            f"fps={self.fps}:round=near:eof_action=pass,tpad=stop_mode=clone:stop_duration=0.1,"
            f"trim=end_frame={frames},setpts=N/({self.fps}*TB)[{label}]")

    def audio(self, path, start, source_duration, gain, samples, label):
        if gain:
            index = self.input(path, start, source_duration)
            expr = (f"[{index}:a:0]asetpts=PTS-STARTPTS,aresample=48000,"
                    f"aformat=sample_fmts=fltp:channel_layouts=stereo,volume={gain:g},apad")
        else:
            expr = "anullsrc=r=48000:cl=stereo"
        self.filters.append(f"{expr},atrim=end_sample={samples},asetpts=N/SR/TB[{label}]")

    def concat(self, labels, video):
        name = "picture" if video else "voice"
        inputs = "".join(f"[{label}]" for label in labels)
        join = f"concat=n={len(labels)}:v={int(video)}:a={int(not video)}"
        self.filters.append(f"{inputs}{join}[{name}]")
        return name


def caption_files(captions, total, stage, style, width, height):
    fields(style, "font size_px margin_bottom_px outline_px")
    font = style.get("font", "PingFang SC")
    require(isinstance(font, str) and font.strip() and not re.search(r"[,\r\n]", font), "字幕字体名无效")
    size = integer(style.get("size_px", max(10, round(height * 0.043))), "size_px", 1, height)
    margin = integer(style.get("margin_bottom_px", round(height * 0.1)), "margin_bottom_px", 0, height-1)
    outline = number(style.get("outline_px", max(1, round(size / 16))), "outline_px")
    require(outline <= size, "描边宽度大于字号")
    ass = ["[Script Info]", "ScriptType: v4.00+", f"PlayResX: {width}", f"PlayResY: {height}",
           "ScaledBorderAndShadow: yes", "[V4+ Styles]",
           "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
           f"Style: Default,{font},{size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,{outline:g},0,2,{round(width*.05)},{round(width*.05)},{margin},1",
           "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"]
    def stamp(t, rate):
        ticks = int(t * rate + 0.5)
        h, ticks = divmod(ticks, rate * 3600)
        m, ticks = divmod(ticks, rate * 60)
        s, sub = divmod(ticks, rate)
        return f"{h:02}:{m:02}:{s:02},{sub:03}" if rate == 1000 else f"{h}:{m:02}:{s:02}.{sub:02}"
    srt, prior = [], 0
    for i, cue in enumerate(captions, 1):
        fields(cue, "start end text")
        start, end = (number(cue[k], f"字幕 {i} {k}") for k in ("start", "end"))
        text = cue["text"]
        require(isinstance(text, str) and text.strip(), f"字幕 {i} 为空")
        text = text.strip().replace("\r\n", "\n").replace("\r", "\n")
        require("\n\n" not in text, f"字幕 {i} 内有空段")
        require(prior <= start < end <= total+1e-7 and stamp(start, 100) != stamp(end, 100),
                f"字幕 {i} 的时轴越界、相互重叠或过短")
        srt.append(f"{i}\n{stamp(start,1000)} --> {stamp(end,1000)}\n{text}\n")
        literal = text.replace("\\", "\\\u2060").replace("{", r"\{").replace("}", r"\}").replace("\n", r"\N")
        ass.append(f"Dialogue: 0,{stamp(start,100)},{stamp(end,100)},Default,,0,0,0,,{literal}")
        prior = end
    if srt:
        (stage / "captions.srt").write_text("\n".join(srt), encoding="utf-8")
        (stage / "captions.ass").write_text("\n".join(ass) + "\n", encoding="utf-8")


def compose(spec, media, stage):
    fields(spec, "version width height fps clips broll music captions burn_captions caption_style frame")
    require(type(spec["version"]) is int and spec["version"] == 1, "需要 version=1 的时间线")
    w, h = [integer(spec[k], k, 2, 8192) for k in ("width", "height")]
    require(w % 2 == 0 and h % 2 == 0, "输出宽高须为偶数")
    fps = integer(spec["fps"], "fps", 10, 120)
    def frame(t):
        return int(t * fps + 0.5)
    def samples(frames):
        return int(frames * 48000 / fps + 0.5)
    def gain(obj, key, default):
        value = number(obj.get(key, default), key)
        require(value <= 4, f"{key} 上限为 4")
        return value
    for key in ("clips", "broll", "music", "captions"):
        require(isinstance(spec.get(key, []), list), f"{key} 应为数组")
    require(spec.get("clips"), "clips 至少需要一段")
    burn = spec.get("burn_captions", False)
    require(type(burn) is bool, "burn_captions 应为布尔值")
    require(not burn or spec.get("captions"), "烧字幕需要非空 captions")
    graph = Graph(media, fps)
    clips, events, prior, raw_at = [], [], 0, 0.0
    for i, clip in enumerate(spec["clips"]):
        fields(clip, "source start end audio_source audio_start audio_offset voice_gain")
        start, end = (number(clip[k], k) for k in ("start", "end"))
        require(end > start, f"clips[{i}] 时长无效")
        duration = end-start
        source = media.file(clip["source"])
        media.check(source, "video", start, duration)
        require(not ("audio_start" in clip and "audio_offset" in clip), "外录起点与偏移只能指定其一")
        require("audio_source" in clip or not {"audio_start", "audio_offset"}.intersection(clip),
                "外录校时需要 audio_source")
        audio = media.file(clip["audio_source"]) if "audio_source" in clip else source
        offset = number(clip.get("audio_offset", 0), "audio_offset", -math.inf)
        audio_at = number(clip.get("audio_start", start+offset), "外录起点")
        voice = gain(clip, "voice_gain", 1)
        if voice:
            media.check(audio, "audio", audio_at, duration)
        raw_at += duration
        stop = frame(raw_at)
        require(stop > prior, f"clips[{i}] 短于成片的一帧")
        graph.audio(audio, audio_at, duration, voice, samples(stop)-samples(prior), f"a{i}")
        clips.append((prior, stop, source, start, duration))
        prior = stop
    total_frames = prior
    mix_inputs = []
    previous_end = 0
    for i, entry in enumerate(spec.get("broll", [])):
        fields(entry, "source start at duration original_gain")
        start, at, duration = [number(entry[k], k) for k in ("start", "at", "duration")]
        first, stop = frame(at), frame(at+duration)
        require(duration > 0 and previous_end <= first < stop <= total_frames and
                at+duration <= max(raw_at,total_frames/fps)+1e-7, f"broll[{i}] 越界、重叠或未按时间排序")
        path = media.file(entry["source"])
        media.check(path, "video", start, duration)
        original = gain(entry, "original_gain", 0)
        if original:
            media.check(path, "audio", start, duration)
            graph.audio(path, start, duration, original, samples(stop)-samples(first), f"fx{i}")
            graph.filters.append(f"[fx{i}]adelay={samples(first)}S:all=1[fxdelay{i}]")
            mix_inputs.append(f"[fxdelay{i}]")
        events.append((first, stop, path, start, duration, original))
        previous_end = stop

    for i, entry in enumerate(spec.get("music", [])):
        fields(entry, "source start at duration gain")
        start, at, duration, volume = (number(entry[k], f"music[{i}].{k}")
                                       for k in ("start", "at", "duration", "gain"))
        first, stop = frame(at), frame(at + duration)
        require(first < stop <= total_frames and at + duration <= max(raw_at, total_frames/fps) + 1e-7,
                f"music[{i}] 超过成片范围或不足一帧")
        require(volume <= 4, f"music[{i}].gain 上限为 4")
        path = media.file(entry["source"])
        info = media.cache[path]
        playable = [s for s in info["streams"] if not s.get("disposition", {}).get("attached_pic")]
        window = audio_window(media.stream(path, "audio"), info["format"], playable)
        require(window and start >= window["start_s"] - 1e-6 and start + duration <= window["end_s"] + 1e-6,
                f"music[{i}] 的源时间段不在 {path.name} 第一音轨可用范围内")
        if volume:
            graph.audio(path, start, duration, volume, samples(stop) - samples(first), f"music{i}")
            graph.filters.append(f"[music{i}]adelay={samples(first)}S:all=1[musicdelay{i}]")
            mix_inputs.append(f"[musicdelay{i}]")

    x, y, vw, vh, overlay = 0, 0, w, h, None
    background = None
    if "frame" in spec:
        decor = spec["frame"]
        fields(decor, "background viewport loop sha256 source_fps source_frames" if "background" in decor else "overlay viewport")
        box = decor["viewport"]
        require(isinstance(box, list) and len(box) == 4, "viewport 需要 [x,y,w,h]")
        x, y, vw, vh = [integer(v, "viewport", 0, max(w,h)) for v in box]
        require(all(v % 2 == 0 for v in box) and min(vw,vh) >= 2 and x+vw <= w and y+vh <= h,
                "viewport 越界或未对齐偶数像素")
        if "background" in decor:
            background = media.file(decor["background"])
            stream = media.stream(background, "video")
            require(stream and decor.get("loop") is True and (stream["width"],stream["height"])==(1080,1920)
                    and decor.get("source_fps")==30 and decor.get("source_frames")==1817
                    and stream.get("nb_frames")=="1817" and stream.get("avg_frame_rate")=="30/1",
                    "潘视频框底轨需要 30 帧原片")
            require(hashlib.sha256(background.read_bytes()).hexdigest()==decor.get("sha256"),
                    "底框文件指纹和时间线不一致，请重新链接潘视频框.mp4。")
        else:
            overlay = media.file(decor["overlay"])
            stream = media.stream(overlay, "video")
            require(stream and stream.get("codec_name") == "png" and stream.get("pix_fmt") == "rgba"
                    and (stream["width"], stream["height"]) == (w,h), "包装需为与画布等大的 8-bit RGBA PNG")

    cuts = sorted({v for event in clips+events for v in event[:2]})
    vi = ci = bi = 0
    for first, stop in zip(cuts, cuts[1:]):
        while clips[ci][1] <= first:
            ci += 1
        while bi < len(events) and events[bi][1] <= first:
            bi += 1
        visible = events[bi] if bi < len(events) and events[bi][0] <= first else clips[ci]
        begin, end, path, src, available = visible[:5]
        # Map both endpoints proportionally so frame rounding cannot over-read original media.
        offset = available * (first-begin) / (end-begin)
        length = available * (stop-first) / (end-begin)
        graph.video(path, src+offset, length, stop-first, f"v{vi}", vw, vh)
        vi += 1
    picture = graph.concat([f"v{n}" for n in range(vi)], True)
    if background:
        # One uninterrupted bottom track for the whole composition. Reset neither at a cut
        # nor at a B-roll boundary. Track audio is deliberately never mapped.
        index = graph.input(background, repeat=True)
        graph.filters.append(
            f"[{index}:v:0]settb=1/30,setpts=N,fps={fps}:round=near,trim=end_frame={total_frames},"
            f"scale={w}:{h},setsar=1,format=yuv420p,setpts=N/({fps}*TB)[panbase]")
        graph.filters.append(
            f"[panbase][{picture}]overlay=x={x}:y={y}:eof_action=pass:shortest=1:repeatlast=0[decorated]")
        picture = "decorated"
    elif overlay:
        index = graph.input(overlay)
        graph.filters.append(f"[{picture}]pad={w}:{h}:{x}:{y}:black[base]")
        graph.filters.append(f"[base][{index}:v:0]overlay=0:0:eof_action=repeat[decorated]")
        picture = "decorated"
    voice = graph.concat([f"a{i}" for i in range(len(clips))], False)
    if mix_inputs:
        graph.filters.append(f"[{voice}]{''.join(mix_inputs)}amix=inputs={len(mix_inputs)+1}:duration=first:normalize=0[mix]")
        voice = "mix"
    caption_files(spec.get("captions", []), total_frames/fps, stage, spec.get("caption_style", {}), w,h)
    if burn:
        # Bundle only a known local fallback font into the temporary libass lookup directory.
        font = Path("/System/Library/Fonts/Supplemental/Arial Unicode.ttf")
        fontdir = ""
        if font.exists():
            (stage / "fonts").mkdir()
            (stage / "fonts/fallback.ttf").symlink_to(font)
            fontdir = ":fontsdir=fonts"
        graph.filters.append(f"[{picture}]ass=captions.ass{fontdir}[subtitled]")
        picture = "subtitled"
    return graph, picture, voice, total_frames


def filter_option(ffmpeg):
    version = re.search(r"ffmpeg version (?:n)?(\d+)\.",run([ffmpeg,"-version"]))
    return "-/filter_complex" if version and int(version.group(1)) >= 7 else "-filter_complex_script"


def render(timeline, output, directory):
    source = timeline.resolve(strict=True)
    spec = json.loads(source.read_text(encoding="utf-8-sig"))
    require(isinstance(spec, dict), "时间线应为 JSON 对象")
    ffmpeg, ffprobe = tools(directory, spec.get("burn_captions", False))
    output = output.absolute()
    require(not os.path.lexists(output), f"输出已存在，需指定新目录：{output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".panyuefei-edit-", dir=output.parent) as temp:
        stage = Path(temp)
        graph, picture, voice, count = compose(spec, Media(ffprobe, source.parent), stage)
        (stage/"graph.txt").write_text(";\n".join(graph.filters), encoding="utf-8")
        run([ffmpeg, "-v", "error", "-nostdin", "-filter_complex_threads", "2", *graph.inputs,
             filter_option(ffmpeg), "graph.txt", "-map", f"[{picture}]", "-map", f"[{voice}]",
             "-r", str(graph.fps), "-c:v","libx264", "-threads","3","-preset","veryfast","-crf","18",
             "-pix_fmt","yuv420p","-c:a","aac","-b:a","192k","-movflags","+faststart","edit.mp4"], stage)
        out = metadata(ffprobe, stage/"edit.mp4")
        video = next(s for s in out["streams"] if s["codec_type"] == "video")
        audio = next(s for s in out["streams"] if s["codec_type"] == "audio")
        require(int(video["nb_frames"]) == count and (video["width"],video["height"]) ==
                (spec["width"],spec["height"]), "导出画面帧数或尺寸不符")
        require(abs(float(audio["duration"]) - count/graph.fps) <= 0.03, "导出音频时长不符")
        names = ["edit.mp4"] + (["captions.srt"] if spec.get("captions") else [])
        output.mkdir()  # Exclusive publication, including concurrent invocations.
        moved = []
        try:
            for name in names:
                (stage/name).rename(output/name)
                moved.append(output/name)
        except OSError:
            for path in moved:
                path.unlink()
            output.rmdir()
            raise
    return {"files": [str(output/n) for n in names], "frames": count, "fps": graph.fps,
            "duration_seconds": count/graph.fps}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("timeline",type=Path)
    parser.add_argument("new_output_dir",type=Path)
    parser.add_argument("--ffmpeg-dir", help="Directory with ffmpeg and ffprobe")
    args = parser.parse_args()
    try:
        print(json.dumps(render(args.timeline, args.new_output_dir, args.ffmpeg_dir), ensure_ascii=False))
    except (OSError, ValueError, TypeError, KeyError, StopIteration) as error:
        sys.exit(f"渲染失败：{error}")
