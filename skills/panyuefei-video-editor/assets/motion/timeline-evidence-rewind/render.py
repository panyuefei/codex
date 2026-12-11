"""Render the approved optical ruler as a silent, replaceable program insert."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
WIDTH = 912
HEIGHT = 774


def ffmpeg_path():
    binary = os.environ.get("FFMPEG_BINARY") or shutil.which("ffmpeg")
    if binary:
        return binary
    try:
        import imageio_ffmpeg
    except ImportError:
        # Also recognize the FFmpeg wheel supplied by the local editing workstation.
        cached = next((Path.home() / ".cache/uv/archive-v0").glob(
            "*/imageio_ffmpeg/binaries/ffmpeg-macos-aarch64-*"), None)
        if not cached:
            raise SystemExit("需要安装 FFmpeg 或指定 FFMPEG_BINARY。")
        return str(cached)
    return imageio_ffmpeg.get_ffmpeg_exe()


def render(config_path, output):
    cfg = json.loads(config_path.read_text())
    fps, frames, stops = cfg["fps"], cfg["frames"], cfg["stops"]
    if not isinstance(fps, int) or fps < 1 or not isinstance(frames, int) or frames < 2:
        raise ValueError("fps 和 frames 需要是正整数，并至少保留两帧。")
    start, arrive = cfg["travel"]
    if not 0 <= start < arrive < frames / fps:
        raise ValueError("travel 中的起动和到位时间应依先后落在样片时长内。")
    if not isinstance(stops, list) or not 2 <= len(stops) <= 16:
        raise ValueError("尺面需要 2 至 16 个刻位。")
    if any(not isinstance(stop.get(k), str) or not stop[k].strip()
           for stop in stops for k in ("value", "label")):
        raise ValueError("每个刻位都需要非空字符串 value 和 label。")

    ffmpeg = ffmpeg_path()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as folder:
        temp = Path(folder)
        binary, atlas, partial = temp / "stage", temp / "glyphs.rgba", temp / "encoded.mp4"
        subprocess.run(["swiftc", "-O", HERE / "MetalRender.swift", "-o", binary], check=True)
        subprocess.run([sys.executable, HERE / "尺面.py", config_path, atlas], check=True)
        stage = [binary, HERE / "光学台.metal", atlas, 1024 * len(stops), 750,
                 frames, fps, start, arrive, len(stops), WIDTH, HEIGHT, "-"]
        with subprocess.Popen([str(x) for x in stage], stdout=subprocess.PIPE) as renderer:
            try:
                subprocess.run([ffmpeg, "-hide_banner", "-v", "error", "-nostdin", "-y",
                    "-f", "rawvideo", "-pix_fmt", "rgba", "-s", f"{WIDTH}x{HEIGHT}",
                    "-r", str(fps), "-i", "-", "-vf",
                    "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
                    "-c:v", "libx264", "-preset", "fast", "-crf", "15", "-pix_fmt", "yuv420p",
                    "-color_primaries", "bt709", "-colorspace", "bt709", "-color_trc", "bt709",
                    "-movflags", "+faststart", partial], stdin=renderer.stdout, check=True)
            finally:
                renderer.stdout.close()
            if renderer.wait():
                raise RuntimeError("Metal 尺面渲染提前结束。")
        partial.replace(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    render(args.config, args.out)
