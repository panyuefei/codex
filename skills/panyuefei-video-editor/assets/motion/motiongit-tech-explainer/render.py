"""Use the same formal library as the other Pan Tan templates."""
import os
from pathlib import Path
import sys


def main():
    override = os.environ.get("PANTAN_MOTION_LIBRARY")
    library = Path(override).expanduser() if override else Path(__file__).resolve().parents[4] / "潘谈动效模板库"
    entry = library / "酷炫科技风口播" / "调用.py"
    if not entry.is_file():
        sys.exit("请在装好此模板的 Mac 上运行。若移动了模板库，请将 "
                 "PANTAN_MOTION_LIBRARY 设为该机的潘谈动效模板库目录。")
    os.execv(sys.executable, [sys.executable, str(entry), *sys.argv[1:]])


if __name__ == "__main__":
    main()
