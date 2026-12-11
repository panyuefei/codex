"""Run the approved paper number card on the computer holding its licensed template."""
import os
from pathlib import Path
import sys


def main():
    override = os.environ.get("PANTAN_MOTION_LIBRARY")
    library = Path(override).expanduser() if override else Path(__file__).resolve().parents[4] / "潘谈动效模板库"
    entry = library / "纸面透视关键数字" / "调用.py"
    if not entry.is_file():
        sys.exit("请在已准备 MotionGit 的 Mac 上运行。若库不在工作区旁，"
                 "请将 PANTAN_MOTION_LIBRARY 设为该机的潘谈动效模板库目录。")
    os.execv(sys.executable, [sys.executable, str(entry), *sys.argv[1:]])


if __name__ == "__main__":
    main()
