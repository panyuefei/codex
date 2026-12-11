#!/usr/bin/env python3
"""Keep separately versioned motion-template submissions within the requested batch size. A decision records the user's choice."""
import argparse
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile


FORMAT = "pantan.template-intake.v1"


def digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            sha.update(chunk)
    return sha.hexdigest()


def nonempty(value):
    if not value.strip():
        raise argparse.ArgumentTypeError("不可为空")
    return value.strip()


def sample_record(value):
    path = Path(value).expanduser().resolve(strict=True)
    if not path.is_file() or not path.stat().st_size:
        raise ValueError(f"试样缺失或为空：{path}")
    return {"file": str(path), "sha256": digest(path)}


def fingerprint(ticket):
    payload = json.dumps(ticket, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(payload.encode()).hexdigest()


def read_state(path):
    if not path.exists():
        return {"format": FORMAT, "pending": None, "history": []}
    state = json.loads(path.read_text(encoding="utf-8"))
    if (not isinstance(state, dict) or state.get("format") != FORMAT
            or not isinstance(state.get("history"), list) or "pending" not in state):
        raise ValueError("无法识别已有送审账本")
    return state


def store_state(path, state):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, prefix=".template-intake-",
                                     encoding="utf-8", delete=False) as temp:
        temp_path = Path(temp.name)
        try:
            json.dump(state, temp, ensure_ascii=False, indent=2)
            temp.write("\n")
            temp.flush()
            os.fsync(temp.fileno())
            os.replace(temp_path, path)
        finally:
            temp_path.unlink(missing_ok=True)


def require_ticket(current, args):
    if current is None or current["id"] != args.id or current["review_token"] != args.token:
        raise ValueError("送审对象或版本已改变，请读取当前送审单")


def apply_ticket(state, args):
    current, history = state["pending"], state["history"]
    if args.command == "pending":
        return {"pending": current}, False
    if args.command == "nominate" and current and current["id"] != args.id:
        raise ValueError(f"已有待审模板 {current['id']}，应先完成本次选版")
    if args.command in ("approve", "reject"):
        selected = getattr(args, "sample_sha256", None)
        # A repeated vote on a closed version returns the existing decision.
        prior = next((e for e in reversed(history) if e["ticket"]["id"] == args.id), None)
        if (current is None and prior and prior["ticket"]["review_token"] == args.token
                and prior["action"] == args.command and prior["quote"] == args.quote
                and prior.get("selected_sample_sha256") == selected):
            return {"pending": current, "decision": prior}, False
        require_ticket(current, args)
        if args.command == "approve":
            if selected and selected not in {s["sha256"] for s in current["samples"]}:
                raise ValueError("所选样片不在本版本送审单中")
            for sample in current["samples"]:
                if digest(Path(sample["file"])) != sample["sha256"]:
                    raise ValueError("试样内容已改变，请改版重新送审")
        decision = {"action": args.command, "quote": args.quote, "ticket": current,
                    "at": datetime.now(timezone.utc).isoformat()}
        if selected:
            decision["selected_sample_sha256"] = selected
        history.append(decision)
        state["pending"] = None
        return {"pending": None, "decision": decision}, True
    if args.command == "revise":
        require_ticket(current, args)
    samples = [sample_record(v) for v in args.sample]
    description = {"id": args.id, "description": args.description,
                   "original_cases": args.case, "samples": samples}
    if current and all(current.get(k) == v for k, v in description.items()):
        return {"pending": current}, False
    if args.command == "nominate" and current:
        raise ValueError("同一模板已有不同送审版，请显式使用 revise")
    prior = next((e for e in reversed(history) if e["ticket"]["id"] == args.id), None)
    if current is None and prior and all(prior["ticket"].get(k) == v for k, v in description.items()):
        return {"pending": None, "decision": prior}, False
    last = prior["ticket"]["revision"] if prior else 0
    if current:
        last = current["revision"]
        history.append({"action": "superseded", "ticket": current, "at": datetime.now(timezone.utc).isoformat()})
    ticket = dict(description, revision=last + 1)
    ticket["review_token"] = fingerprint(ticket)
    state["pending"] = ticket
    return {"pending": ticket}, True


def apply(state, args):
    tickets = state.get("pending_tickets", [state["pending"]] if state["pending"] else [])
    capacity = state.get("batch_capacity", 3)
    if (type(capacity) is not int or capacity < 1
            or not isinstance(tickets, list) or len(tickets) > capacity
            or len({t["id"] for t in tickets}) != len(tickets)
            or state["pending"] != next(iter(tickets), None)):
        raise ValueError("待审队列与首张送审单不一致")
    if args.command == "batch-size":
        if args.count < max(1, len(tickets)):
            raise ValueError("本批容量须为正数且能容纳尚未裁决的送审项")
        changed = capacity != args.count
        state["batch_capacity"] = args.count
        return {"capacity": args.count, "pending_tickets": tickets}, changed
    if args.command == "pending":
        return {"pending": state["pending"], "pending_tickets": tickets, "capacity": capacity}, False

    current = next((t for t in tickets if t["id"] == args.id), None)
    scoped = {"pending": current, "history": list(state["history"])}
    result, changed = apply_ticket(scoped, args)
    updated = list(tickets)
    if changed:
        if current:
            i = updated.index(current)
            if scoped["pending"]:
                updated[i] = scoped["pending"]
            else:
                updated.pop(i)
        elif scoped["pending"]:
            if len(updated) >= capacity:
                raise ValueError(f"本批 {capacity} 个待审位置已满")
            updated.append(scoped["pending"])
        if not updated:
            state.pop("batch_capacity", None)
        state.update(pending=next(iter(updated), None), pending_tickets=updated, history=scoped["history"])
    # A write returns the requested ticket; pending always reads the ordered queue.
    return {**result, "pending_tickets": updated}, changed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state", required=True, type=Path, help="本机送审状态文件")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("pending")
    size = commands.add_parser("batch-size", help="按本人要求设置本批数量；结清后恢复默认数量")
    size.add_argument("--count", required=True, type=int)
    for action in ("nominate", "revise", "approve", "reject"):
        cmd = commands.add_parser(action)
        cmd.add_argument("--id", required=True, type=nonempty)
        if action != "nominate":
            cmd.add_argument("--token", required=True, type=nonempty, help="当前送审版 review_token")
        if action in ("approve", "reject"):
            cmd.add_argument("--quote", required=True, type=nonempty, help="本人针对这次送审明确拍板的原话")
            if action == "approve":
                cmd.add_argument("--sample-sha256", type=nonempty, help="同票含多个方向时绑定被选择的样片")
        else:
            cmd.add_argument("--description", required=True, type=nonempty)
            cmd.add_argument("--case", action="append", required=True, type=nonempty, help="真实母片及其时码，可重复")
            cmd.add_argument("--sample", action="append", required=True, type=nonempty, help="本版实际试样文件，可重复")
    args = parser.parse_args()
    path = args.state.expanduser().resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    # Lock a stable sibling inode; replacing the data file must not release another writer.
    with path.with_name(path.name + ".lock").open("a+b") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        state = read_state(path)
        result, changed = apply(state, args)
        if changed:
            store_state(path, state)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError) as exc:
        sys.exit(str(exc))
