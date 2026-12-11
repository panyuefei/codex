#!/usr/bin/env python3
"""Collect the actual participants' evidence before an editing turn can close."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys

sys.dont_write_bytecode = True
from editor import encode, ledger, publish_plan
from memory import DEFAULT_DB, inactive_ids, validate, write_record

ROLES = ("manager", "director", "intelligence", "operator", "reviewer")


def fingerprint(path):
    path = Path(path).expanduser().resolve(strict=True)
    if not path.is_file():
        raise ValueError(f"需要可读的产物文件：{path}")
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        before = os.fstat(stream.fileno())
        if not before.st_size:
            raise ValueError(f"产物是空文件：{path}")
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    after = path.stat()
    if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (
            after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns):
        raise ValueError(f"读取时产物已改变，请重试：{path}")
    return {"path": str(path), "bytes": before.st_size, "sha256": digest.hexdigest()}


def guarded_write(path, item, guard, follows=()):
    path = Path(path or DEFAULT_DB).expanduser()
    previous_mask = os.umask(0o077)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path, timeout=30)) as db:
            db.row_factory = sqlite3.Row
            return write_record(db, validate(item), guard, follows)
    finally:
        os.umask(previous_mask)


def active_input(rows, case, turn):
    retired = inactive_ids(rows)
    original = next((r for r in rows if r["event_id"] == turn), None)
    if (not original or turn in retired or original["case"] != case or original["type"] != "feedback"
            or "/handoff/" in turn or turn.endswith("/close") or "/portable/" in turn):
        raise ValueError("轮次必须引用该项目的有效输入事件")
    return original


def events(rows, turn):
    retired = inactive_ids(rows)
    prefix = turn + "/handoff/"
    for row in rows:
        event_id = row["event_id"]
        if event_id in retired or not event_id.startswith(prefix):
            continue
        action, _, digest = event_id[len(prefix):].partition("/")
        if (row["type"] != "feedback" or action not in {"assign", "record"} or
                digest != hashlib.sha256(row["lesson"].encode()).hexdigest()):
            continue
        data = json.loads(row["lesson"])
        if (data.get("format") == "edit.handoff.v1" and data.get("turn") == turn and
                data.get("action") == action):
            yield data, row


def participants(rows, turn):
    assigned, records = set(), []
    for data, row in events(rows, turn):
        if data["action"] == "assign":
            for role in data["roles"]:
                assigned.add((role, data.get("participant", role)))
        else:
            records.append(dict(data, event_id=row["event_id"], recorded_at=row["recorded_at"]))
    return assigned, records


def status(assigned, records, verify=True):
    latest = {(r["role"], r.get("participant", r["role"])): r for r in records}
    issues = []
    for (role, person), item in latest.items():
        for expected in item["artifacts"] if verify else ():
            try:
                current = fingerprint(expected["path"])
                if current["sha256"] == expected["sha256"]:
                    continue
                reason = "内容已变更"
            except (OSError, ValueError) as exc:
                reason = str(exc)
            issues.append({"role": role, "participant": person, "path": expected["path"], "reason": reason})
    missing = sorted(assigned - latest.keys())
    return {"assigned": sorted({r for r, _ in assigned}),
            "participants": [{"role": r, "participant": p} for r, p in sorted(assigned)],
            "missing_roles": sorted({r for r, _ in missing}),
            "missing_participants": [{"role": r, "participant": p} for r, p in missing],
            "artifact_issues": issues, "complete": verify and bool(assigned) and not missing and not issues,
            "handoffs": records}


def close_guard(rows, case, turn, files=None):
    active_input(rows, case, turn)
    assigned, records = participants(rows, turn)
    checked = status(assigned, records)
    if ("manager", "manager") not in assigned or not checked["complete"]:
        raise ValueError("本轮尚未收齐角色反馈：" + json.dumps(
            {k: checked[k] for k in ("participants", "missing_participants", "artifact_issues")},
            ensure_ascii=False))
    if files is not None:
        # Judgments can be handed back as text; the contributors who actually produced or
        # reviewed an export also bind their work to a file when this is a media delivery.
        latest = {(r["role"], r.get("participant", r["role"])): r for r in records}
        for role in ("operator", "reviewer"):
            role_records = [r for (assigned_role, _), r in latest.items() if assigned_role == role]
            delivered = {str(Path(path).resolve()) for path in files[role] if path}
            actual = {a["path"] for record in role_records for a in record["artifacts"]}
            if not actual.intersection(delivered):
                raise ValueError(f"交付视频需要 {role} 对本版实际时间线、输出或审片文件的交接")


def handoff_event(args, original, details):
    details.update(format="edit.handoff.v1", turn=args.turn, action=args.command)
    lesson = json.dumps(details, ensure_ascii=False, sort_keys=True)
    digest = hashlib.sha256(lesson.encode()).hexdigest()
    item = dict(type="feedback", case=args.case, scope=original["scope"], level="case", kind="observe",
                event_id=f"{args.turn}/handoff/{args.command}/{digest}", quote=original["quote"], lesson=lesson)
    if details.get("candidate"):
        item["transfer"] = "candidate"

    def guard(rows):
        active_input(rows, args.case, args.turn)
        if any(r["event_id"] == args.turn + "/close" for r in rows):
            raise ValueError("本轮已封存。新意见、新交接或返工请登记新的输入轮次。")
        if args.command == "record":
            assigned, _ = participants(rows, args.turn)
            if (args.role, args.participant or args.role) not in assigned:
                raise ValueError("请在本轮先登记该角色及实际参与者")

    return validate(item), guard


def store(args, original, details):
    item, guard = handoff_event(args, original, details)
    return guarded_write(args.db, item, guard)


def open_turn(db, source, roles):
    args = argparse.Namespace(command="assign", case=source["case"], turn=source["event_id"])
    assignment = handoff_event(args, source, {"roles": roles})
    return guarded_write(db, source, None, follows=[assignment])


def pending(rows):
    turns = {r["event_id"].split("/handoff/")[0] for r in rows if "/handoff/" in r["event_id"]}
    closed = {r["event_id"][:-6] for r in rows if r["event_id"].endswith("/close")}
    result = []
    cases = {r["event_id"]: r["case"] for r in rows}
    for turn in sorted(turns - closed - inactive_ids(rows)):
        assigned, records = participants(rows, turn)
        if assigned:
            detail = status(assigned, records, verify=False)
            result.append({"case": cases.get(turn), "turn": turn, "participants": detail["participants"],
                           "missing_participants": detail["missing_participants"]})
    return result


def handoff_summary(record):
    """Preserve text decisions and compact, location-independent artifact evidence on recall."""
    return {"role": record["role"], "participant": record.get("participant", record["role"]),
            "event_id": record["event_id"], "observation": record["observation"],
            "next": record.get("next_action", record.get("next")),
            "candidate": bool(record.get("candidate")), "decision": record.get("decision"),
            "artifacts": [{"file": Path(a["file"] if "file" in a else a["path"]).name,
                           "bytes": a["bytes"], "sha256": a["sha256"]} for a in record["artifacts"]]}


def manager_next_change(rows, turn):
    assigned, records = participants(rows, turn)
    if ("manager", "manager") not in assigned:
        return None
    for record in reversed(records):
        if record["role"] == "manager" and record.get("participant", "manager") == "manager":
            action = record.get("next_action", record.get("next"))
            if isinstance(action, str) and action.strip():
                return {"turn": turn, "event_id": record["event_id"], "next": action}
    return None


def last_round_next_change(rows, current_turn):
    """Prefer the newest user turn, even if an older round handed back its work late."""
    retired = inactive_ids(rows)
    active = {row["event_id"] for row in rows} - retired
    recorded_turns = {event_id.partition("/handoff/record/")[0]
                      for event_id in active if "/handoff/record/" in event_id}
    eligible = []
    for row in rows:
        turn = row["event_id"]
        if turn in recorded_turns and turn in active and row["type"] == "feedback":
            eligible.append(turn)
        if turn == current_turn:
            break
    for turn in reversed(eligible):
        change = manager_next_change(rows, turn)
        if change:
            return {**change, "closed": turn + "/close" in active}
    return None


def candidate_lesson(event):
    if "/handoff/record/" not in event["event_id"]:
        return event["lesson"]
    recorded = json.loads(event["lesson"])
    recorded["event_id"] = event["event_id"]
    return encode(handoff_summary(recorded))


def receipt(rows, case, turn):
    original = active_input(rows, case, turn)
    assigned, records = participants(rows, turn)
    closure = next((r for r in rows if r["event_id"] == turn + "/close"), None)
    checked = status(assigned, records, verify=False)
    entries = [handoff_summary(record) for record in records]
    # A portable receipt carries necessary editorial decisions and fingerprints, never the assets.
    data = {"format": "panyuefei.edit-turn-receipt.v1", "case": case, "turn": turn,
            "scope": original["scope"], "quote": original["quote"], "intent": original["lesson"],
            "participants": checked["participants"], "missing_participants": checked["missing_participants"],
            "entries": entries, "closed_at": closure["recorded_at"] if closure else None,
            "outcome": closure["lesson"].split("；交付文件 ")[0] if closure else None}
    digest = hashlib.sha256(encode(data).encode()).hexdigest()
    return {"sha256": digest, "receipt": data}


def return_receipt(db_path, case, turn, output):
    rows = ledger(db_path, "history", "--case", case)
    data = receipt(rows, case, turn)
    target = Path(output).expanduser().absolute()
    publish_plan(target, encode(data))
    return {"path": str(target), "sha256": data["sha256"]}


def import_receipt(db_path, path, case):
    packet = json.loads(Path(path).read_text(encoding="utf-8"))
    data = packet["receipt"]
    digest = hashlib.sha256(encode(data).encode()).hexdigest()
    if (packet["sha256"] != digest or data["format"] != "panyuefei.edit-turn-receipt.v1" or
            data["case"] != case):
        raise ValueError("回执校验值、格式或项目不符")
    # Imported receipts are case-scoped handover notes. They do not close local pending
    # turns, re-approve templates, or claim we opened files on a different device.
    item = dict(type="feedback", level="case", kind="observe", case=case, scope=data["scope"],
                event_id=f"{data['turn']}/portable/{digest}", quote=data["quote"],
                lesson="来自所附跨端交接回执。文件指纹由原执行端记录。\n" + encode(data))
    follow = []
    for r in data["entries"]:
        if r.get("candidate") is not True:
            continue
        lesson = "原执行端的待验证角色经验。\n" + encode(handoff_summary(r))
        candidate = dict(type="feedback", level="case", kind="observe", case=case, scope=data["scope"],
                         transfer="candidate", quote=data["quote"], lesson=lesson,
                         event_id=f"{data['turn']}/portable/candidate/{r['event_id'].rsplit('/', 1)[-1]}")
        follow.append((validate(candidate), None))
    return guarded_write(db_path, item, None, follows=follow)


def recalled_receipts(notes):
    """Bring the actual decisions from an imported turn into a new conversation."""
    by_turn = {}
    for event in notes:
        if "/portable/" not in event["event_id"] or "/portable/candidate/" in event["event_id"]:
            continue
        try:
            data = json.loads(event["lesson"].partition("\n")[2])
        except ValueError:
            continue
        if not isinstance(data, dict) or data.get("format") != "panyuefei.edit-turn-receipt.v1":
            continue
        previous = by_turn.get(data["turn"])
        if previous and previous.get("closed_at") and not data["closed_at"]:
            continue
        latest = {(r["role"], r["participant"]): r for r in data["entries"]}
        by_turn[data["turn"]] = dict(turn=data["turn"], source=event["event_id"], outcome=data["outcome"],
            closed_at=data["closed_at"], missing=data["missing_participants"],
            handoffs=[handoff_summary(record) for record in latest.values()])
    return list(by_turn.values())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    shared = argparse.ArgumentParser(add_help=False)
    shared.add_argument("--case", required=True)
    shared.add_argument("--turn", required=True, help="active user input event ID")
    assign = commands.add_parser("assign", parents=[shared])
    assign.add_argument("--roles", nargs="+", choices=ROLES, required=True)
    assign.add_argument("--participant", help="specific additional contributor to a single role")
    record = commands.add_parser("record", parents=[shared])
    record.add_argument("--role", choices=ROLES, required=True)
    record.add_argument("--participant", help="same contributor identifier used at assignment")
    record.add_argument("--artifact", action="append", default=[])
    record.add_argument("--decision", help="actual decision, observed limitation or conversation evidence")
    record.add_argument("--candidate", action="store_true",
                        help="recall this evidenced finding as a candidate in other cases of the same scope")
    record.add_argument("--observation", required=True)
    record.add_argument("--next", dest="next_action", required=True)
    check = commands.add_parser("status", parents=[shared])
    check.add_argument("--require-complete", action="store_true")
    queue = commands.add_parser("pending")
    queue.add_argument("--case", help="omit to locate pending turns in all projects on this ledger")
    export = commands.add_parser("receipt", parents=[shared])
    export.add_argument("--out", required=True)
    restore = commands.add_parser("import-receipt")
    restore.add_argument("--case", required=True)
    restore.add_argument("--file", required=True)
    args = parser.parse_args()

    if args.command == "receipt":
        result = return_receipt(args.db, args.case, args.turn, args.out)
    elif args.command == "import-receipt":
        result = import_receipt(args.db, args.file, args.case)
    else:
        rows = ledger(args.db, "history", "--case", args.case) if args.case else ledger(args.db, "history")
        if args.command == "pending":
            print(encode(pending(rows)), end="")
            return 0
        original = active_input(rows, args.case, args.turn)
        if args.command == "assign":
            details = {"roles": sorted(set(args.roles))}
            if args.participant is not None:
                if len(details["roles"]) != 1 or not args.participant.strip():
                    raise ValueError("指定参与者时请传一个角色及非空的参与者标识")
                details["participant"] = args.participant.strip()
            result = store(args, original, details)
        elif args.command == "status":
            result = status(*participants(rows, args.turn))
            print(encode(result), end="")
            return int(args.require_complete and not result["complete"])
        else:
            if not args.observation.strip() or not args.next_action.strip():
                raise ValueError("请填写本环节实际观察到的结果和下一步动作")
            decision = (args.decision or "").strip()
            if not args.artifact and not decision:
                raise ValueError("需要实际产物或本轮具体作出的判断。讨论和失败尝试可如实记录文字证据。")
            if args.participant is not None and not args.participant.strip():
                raise ValueError("参与者标识不能为空")
            if args.participant:
                args.participant = args.participant.strip()
            paths = sorted({Path(p).expanduser().resolve(strict=True) for p in args.artifact})
            details = {"role": args.role, "artifacts": [fingerprint(p) for p in paths],
                       "observation": args.observation.strip(), "next_action": args.next_action.strip()}
            if args.participant:
                details["participant"] = args.participant
            if decision:
                details["decision"] = decision
            if args.candidate:
                details["candidate"] = True
            result = store(args, original, details)
            if args.role == "manager" and (args.participant or "manager") == "manager":
                # A retry may refer to a superseded handoff. Echo the current saved decision.
                change = manager_next_change(ledger(args.db, "history", "--case", args.case), args.turn)
                result["next_change"] = change["next"] if change else None
    print(encode(result), end="")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, TypeError, KeyError, sqlite3.Error) as exc:
        print(encode({"error": str(exc)}), file=sys.stderr, end="")
        sys.exit(1)
