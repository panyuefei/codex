#!/usr/bin/env python3
"""Export portable progress for published films. Keep local origins and scene notes on the Mac."""
import argparse
import json
import os
from pathlib import Path
import tempfile


def export_progress(source, output):
    ledger = json.loads(source.read_text())
    if ledger.get("format") != "pantan.film-template-queue.v1":
        raise ValueError("终稿台账格式不符")
    rows = []
    for film in ledger["records"]:
        row = {key: film[key] for key in ("rank", "action", "source_window_s", "review")}
        row["route"] = {key: film["route"][key] for key in ("family", "decision")}
        row["extractions"] = [{key: item[key] for key in ("template", "version", "role", "status")}
                              for item in film["extractions"]]
        rows.append(row)
    ranks = [r["rank"] for r in rows]
    if not rows or len(set(ranks)) != len(rows):
        raise ValueError("终稿台账为空或片号重复")
    data = {"format":"pantan.film-template-progress.v1", "snapshot":ledger["snapshot"], "records":rows}
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=output.parent, delete=False) as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(f.name, output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.source.resolve() == args.out.resolve():
        parser.error("精简镜像与本机完整台账应分开保存")
    export_progress(args.source, args.out)
