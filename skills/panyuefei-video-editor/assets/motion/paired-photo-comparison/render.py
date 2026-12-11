"""Render field footage or two actual photographs into a show's existing picture area."""
import argparse
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

VERSION = "1.1.0"


def ffmpeg():
    executable = os.environ.get("FFMPEG") or shutil.which("ffmpeg")
    if executable:
        return executable
    bundled = next((Path.home() / ".cache/uv/archive-v0").glob(
        "*/imageio_ffmpeg/binaries/ffmpeg-macos-aarch64-*"), None)
    if bundled:
        return str(bundled)
    raise SystemExit("Set FFMPEG to the path of an FFmpeg executable.")


def encode(arguments, output):
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as scratch:
        temporary = Path(scratch) / "render.mp4"
        subprocess.run([ffmpeg(), "-hide_banner", "-loglevel", "error",
                        "-filter_complex_threads", "2", *arguments,
                        "-c:v", "libx264", "-crf", "16", "-preset", "fast",
                        "-pix_fmt", "yuv420p", "-colorspace", "bt709",
                        "-color_primaries", "bt709", "-color_trc", "bt709",
                        "-c:a", "aac", "-b:a", "224k", "-ar", "48000",
                        "-movflags", "+faststart", str(temporary)], check=True)
        os.replace(temporary, output)


def scale_to_box(width, height, fit):
    if fit == "contain":
        return (f"scale={width}:{height}:force_original_aspect_ratio=decrease:"
                f"force_divisible_by=2:flags=lanczos,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1")
    if fit == "cover":
        return (f"scale={width}:{height}:force_original_aspect_ratio=increase:"
                f"force_divisible_by=2:flags=lanczos,crop={width}:{height},setsar=1")
    raise ValueError(f"Unknown fit method {fit}")


def render(configuration):
    cfg = json.loads(configuration.read_text())
    if (cfg["template"], cfg["version"]) != ("paired-photo-comparison", VERSION):
        raise ValueError("Template name or version mismatch")
    def path(name):
        return (configuration.parent / name).resolve()
    fps = cfg["fps"]
    frames = cfg["length_frames"]
    duration = str(frames / fps)
    x, y, width, height = cfg["stage"]
    if min(fps, frames, width, height) <= 0 or min(x, y, cfg["source_in_sec"]) < 0:
        raise ValueError("Invalid frame count, source start or stage")
    args = ["-ss", str(cfg["source_in_sec"]), "-t", duration, "-i", str(path(cfg["source"]))]
    filters = [f"[0:v:0]fps={fps},setpts=PTS-STARTPTS,setsar=1,format=yuv444p[stage0]"]
    next_input, previous_end = 1, 0
    for step, cut in enumerate(cfg["inserts"]):
        at, length = cut["at"], cut["length"]
        if at < previous_end or length <= 0 or at + length > frames:
            raise ValueError("Overlapping or out-of-bounds insert")
        previous_end = at + length
        if cut["kind"] == "footage":
            args += ["-ss", str(cut["in_sec"]), "-i", str(path(cut["file"]))]
            label = f"{next_input}:v:0"
            next_input += 1
            filters.append(f"[{label}]fps={fps},{scale_to_box(width, height, cut['fit'])}[insert{step}]")
        elif cut["kind"] == "photo_pair":
            if len(cut["files"]) != 2 or width % 2:
                raise ValueError("A photo pair needs two photographs and an even stage width")
            for n, name in enumerate(cut["files"]):
                args += ["-loop", "1", "-framerate", str(fps), "-t", duration, "-i", str(path(name))]
                filters.append(f"[{next_input}:v:0]{scale_to_box(width // 2, height, cut['fit'])},"
                               f"format=yuv444p[photo{step}_{n}]")
                next_input += 1
            filters.append(f"[photo{step}_0][photo{step}_1]hstack=inputs=2[insert{step}]")
        else:
            raise ValueError("Unknown insert kind")
        filters.append(f"[insert{step}]format=yuv444p,trim=end_frame={length},"
                       f"setpts=(N+{at})/({fps}*TB)[timed{step}]")
        filters.append(f"[stage{step}][timed{step}]overlay=x={x}:y={y}:format=yuv444:"
                       f"eof_action=pass:repeatlast=0:enable='between(n,{at},{at + length - 1})'[stage{step + 1}]")
    image = f"stage{len(cfg['inserts'])}"
    if caption := cfg.get("head_caption"):
        left, top, box_width, box_height = caption["rect"]
        head = caption["frames"]
        if not 0 < head <= caption["donor_frame"] < frames:
            raise ValueError("The caption pickup must come from the same line later in the cut")
        donor = cfg["source_in_sec"] + caption["donor_frame"] / fps
        args += ["-ss", str(donor), "-i", str(path(cfg["source"]))]
        filters.append(f"[{next_input}:v:0]fps={fps},format=yuv444p,"
                       f"crop={box_width}:{box_height}:{left}:{top},trim=end_frame=1,"
                       f"setpts=PTS-STARTPTS,tpad=stop={head}:stop_mode=clone[titlepatch]")
        filters.append(f"[{image}][titlepatch]overlay=x={left}:y={top}:format=yuv444:"
                       f"eof_action=pass:repeatlast=0:enable='lt(n,{head})'[captioned]")
        image = "captioned"
    hold = cfg.get("hold_tail_frames", 0)
    if hold:
        if not 0 < hold < frames:
            raise ValueError("Invalid number of hold frames")
        filters.append(f"[{image}]trim=end_frame={frames-hold},"
                       f"tpad=stop={hold}:stop_mode=clone[ending]")
        image = "ending"
    filters.append(f"[{image}]format=yuv420p[v]")
    filters.append(f"[0:a:0]atrim=duration={duration},asetpts=PTS-STARTPTS[a]")
    args += ["-filter_complex", ";".join(filters), "-map", "[v]", "-map", "[a]", "-t", duration]
    encode(args, path(cfg["output"]))


def compile_reel(configurations, output):
    args = []
    inputs = []
    for i, configuration in enumerate(configurations):
        cfg = json.loads(configuration.read_text())
        video = (configuration.parent / cfg["output"]).resolve()
        args.extend(["-i", str(video)])
        inputs.append(f"[{i}:v:0][{i}:a:0]")
    graph = "".join(inputs) + f"concat=n={len(inputs)}:v=1:a=1[v][a]"
    encode([*args, "-filter_complex", graph, "-map", "[v]", "-map", "[a]"], output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("config", nargs="+", type=Path)
    parser.add_argument("--reel", type=Path, help="Join the cases in the given order after rendering")
    parser.add_argument("--join-only", action="store_true", help="Use existing rendered cases for the reel")
    args = parser.parse_args()
    if args.join_only and not args.reel:
        parser.error("--join-only requires --reel")
    if not args.join_only:
        for configuration in args.config:
            render(configuration)
    if args.reel:
        compile_reel(args.config, args.reel)
