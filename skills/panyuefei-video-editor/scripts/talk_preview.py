"""Render or reuse the approved four-records insert with this episode's actual cues."""
import argparse
import fcntl
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = "four-records-one-deal"


def sha(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def preview(config, cache, frames=None):
    from importlib.metadata import version
    cards = json.loads((ROOT / "references/motion-library.json").read_text())["templates"]
    card = next(card for card in cards if card["current"] and card["id"] == TEMPLATE)
    script = ROOT / card["source"]["engine_relative_to_skill"]
    spec = importlib.util.spec_from_file_location("pantan_record_renderer", script)
    renderer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(renderer)
    cfg = json.loads(Path(config).read_text())
    if frames and any(not math.isfinite(t) or not 0 <= t < cfg["duration"] for t in frames):
        raise ValueError("请在本段时长内选择关键帧")
    font = Path(renderer.chinese_font())
    menlo = Path("/System/Library/Fonts/Menlo.ttc")
    # This engine reads only its procedural scene, fonts and encoder; no source media is baked in.
    binary = None if frames else Path(renderer.ffmpeg()).resolve()
    signature = {"template": TEMPLATE+"@"+card["version"], "config": cfg, "frames": frames,
                 "engine_sha256": sha(script), "font": [font.name, sha(font)],
                 "mono_sha256": sha(menlo) if menlo.is_file() else None,
                 "encoder_sha256": sha(binary) if binary else None,
                 "runtime": [platform.platform(), platform.machine(), platform.python_version(),
                             version("Pillow"), version("numpy")]}
    key = hashlib.sha256(json.dumps(signature, sort_keys=True, ensure_ascii=False,
                                    allow_nan=False).encode()).hexdigest()
    dest = Path(cache).expanduser().resolve() / key
    dest.mkdir(parents=True, exist_ok=True)
    path = dest / ("关键帧.jpg" if frames else "动效.mp4")
    receipt = dest / "render.json"
    with (dest / ".lock").open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if receipt.is_file() and path.is_file():
            try:
                old = json.loads(receipt.read_text())
                if old["key"] == key and old["sha256"] == sha(path):
                    return dict(old, path=str(path), reused=True)
            except (KeyError, ValueError):
                pass
        with tempfile.TemporaryDirectory(dir=dest) as tmp:
            tmp = Path(tmp)
            cfg_file = tmp / "scene.json"
            cfg_file.write_text(json.dumps(cfg, ensure_ascii=False, allow_nan=False))
            output = tmp / path.name
            command = [sys.executable, script, cfg_file, output]
            if frames:
                command += ["--frames", *map(str, frames)]
            environment = dict(os.environ, PANTAN_FONT=str(font))
            if binary:
                environment["FFMPEG"] = str(binary)
            subprocess.run(command, env=environment, check=True)
            if not output.stat().st_size:
                raise ValueError("模板未产生可复用的输出")
            info = {"template": signature["template"], "key": key, "sha256": sha(output)}
            tmp_receipt = tmp / "render.json"
            tmp_receipt.write_text(json.dumps(info, indent=2) + "\n")
            output.replace(path)
            tmp_receipt.replace(receipt)
        return dict(info, path=str(path), reused=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--cache", required=True, type=Path, help="本期项目私有的动效复用目录")
    parser.add_argument("--frames", nargs="+", type=float, help="本段内的关键帧秒数；省略则渲染动态 MP4")
    args = parser.parse_args()
    print(json.dumps(preview(args.config, args.cache, args.frames), ensure_ascii=False))


if __name__ == "__main__":
    main()
