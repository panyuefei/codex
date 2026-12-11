#!/usr/bin/env python3
"""只读核对已登记的模板对话、脱敏回执与可选的本机送审记录。"""
import argparse
from collections import defaultdict
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import sys

sys.dont_write_bytecode = True
import cloud_receipt
from handoff import participants
from memory import DEFAULT_DB, decode_row, inactive_ids
import template_intake

REF = Path(__file__).resolve().parents[1] / "references"
CASES = ("动效模板扩库", "潘谈动效模板库", "模板库管理")
READ_ERRORS = (OSError, sqlite3.Error, ValueError, TypeError, KeyError, AttributeError, IndexError, RecursionError)


def _read_rows(path, cases):
    # Do not create an empty ledger, seed portable notes or load unrelated conversations.
    query = f"""SELECT payload, recorded_at FROM events
                WHERE json_extract(payload, '$.case') IN ({','.join('?' for _ in cases)})
                AND json_extract(payload, '$.type') IN ('feedback', 'revoke')
                AND instr(event_id, '/portable/')=0 ORDER BY seq"""
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.2)) as db:
        db.row_factory = sqlite3.Row
        rows = [decode_row(row) for row in db.execute(query, cases)]
    retired = inactive_ids(rows)
    return [r for r in rows if r["type"] == "feedback" and r["event_id"] not in retired]


def _receipt_index(closures):
    result = defaultdict(list)
    for file in sorted((REF / "receipts").glob("*.json")):
        if file.is_symlink():
            continue
        try:
            packet = json.loads(file.read_text(encoding="utf-8"))
            data = packet["receipt"]
            if data["closed_at"] not in closures:
                continue
            cloud_receipt.verify_public(packet)
            result[data["closed_at"]].append((file.name, data))
        except READ_ERRORS:
            # An unreadable or unreviewed packet never satisfies the local turn.
            continue
    return result


def _turns(rows):
    groups = defaultdict(list)
    closed = {}
    for row in rows:
        event = row["event_id"]
        if "/handoff/" in event:
            groups[row["case"], event.partition("/handoff/")[0]].append(row)
        elif event.endswith("/close"):
            closed[row["case"], event[:-6]] = row["recorded_at"]
    index = _receipt_index(set(closed.values()))
    turns = []
    for source in rows:
        case, turn = source["case"], source["event_id"]
        if (case, turn) not in groups:
            continue
        assigned, records = participants(groups[case, turn], turn)
        if not assigned:
            continue
        # Same reduction as cloud_receipt.summarized: only the last record per person counts.
        latest = {(r["role"], r.get("participant", r["role"])):
                  "summary/" + hashlib.sha256(r["event_id"].encode()).hexdigest() for r in records}
        timestamp = closed.get((case, turn))
        item = {"case": case, "turn": turn, "closed_at": timestamp, "opened_at": source["recorded_at"],
                "participants": [{"role": r, "participant": p} for r, p in sorted(assigned)],
                "missing_participants": [{"role": r, "participant": p}
                                         for r, p in sorted(assigned - latest.keys())],
                "receipt": "missing_or_invalid" if timestamp else "open"}
        turns.append(item)
        if not timestamp or assigned != latest.keys() or ("manager", "manager") not in assigned:
            continue
        # Older reviewed packets use public aliases for both case and turn. Neither a name
        # nor a timestamp alone links them to a source. Event IDs also bind the source turn.
        for name, data in index[timestamp]:
            entries = {(e["role"], e["participant"]): e["event_id"] for e in data["entries"]}
            if (data["scope"] != source["scope"] or len(data["participants"]) != len(assigned)
                    or latest != entries):
                continue
            exact = (case, turn) == (data["case"], data["turn"])
            item.update(receipt="verified" if exact else "alias", receipt_file=name,
                        receipt_turn=data["turn"])
            if exact:
                break
    return turns


def check(db_path=None, *, case=None):
    """Report only assigned turns. Neither chat coverage nor a cloud release is inferred."""
    cases = list(CASES)
    if case and case not in cases:
        cases.append(case)
    result = {"status": "unavailable", "cloud_status": "unverified", "cases": cases,
              "opened": 0, "closed": 0, "pending": [], "verified_receipts": 0,
              "aliased_receipts": 0, "needs_packaging": [], "turns": []}
    try:
        turns = _turns(_read_rows(Path(db_path or DEFAULT_DB).expanduser(), cases))
    except READ_ERRORS as exc:
        return {**result, "error": type(exc).__name__}
    pending = [t["turn"] for t in turns if not t["closed_at"]]
    missing = [t["turn"] for t in turns if t["receipt"] == "missing_or_invalid"]
    return {**result, "status": "ok" if turns and not pending and not missing else "incomplete",
            "opened": len(turns), "closed": len(turns) - len(pending), "pending": pending,
            "verified_receipts": len(turns) - len(pending) - len(missing),
            "aliased_receipts": sum(t["receipt"] == "alias" for t in turns),
            "needs_packaging": missing, "turns": turns}


def _matches(decision, card):
    ticket = decision["ticket"]
    samples = {s["sha256"] for s in ticket["samples"]}
    selected = decision.get("selected_sample_sha256")
    ref = card["reference"]
    primary = ref.get("approved_package_identity_sha256") or ref.get("preferred_sample_sha256")
    if selected:
        return selected in samples and selected == primary
    if primary:
        return primary in samples
    # The earliest source-quote card stores individual examples instead of a preferred reel.
    return any(e.get("sha256") in samples for e in ref.get("examples", []))


def check_intake(state_path):
    """Verify approval and queue fingerprints without reading media or modifying the queue."""
    try:
        path = Path(state_path).expanduser()
        if not path.is_file():
            raise FileNotFoundError
        state = template_intake.read_state(path)
        queue, _ = template_intake.apply(state, argparse.Namespace(command="pending"))
        pending = queue["pending_tickets"]
        approved = defaultdict(list)
        for row in state["history"]:
            if row["action"] == "approve" and row["quote"].strip():
                approved[row["ticket"]["id"]].append(row)
        for ticket in [d["ticket"] for ds in approved.values() for d in ds] + pending:
            if ticket["review_token"] != template_intake.fingerprint(
                    {k: v for k, v in ticket.items() if k != "review_token"}):
                raise ValueError("送审指纹不符")
        cards = defaultdict(list)
        for card in json.loads((REF / "motion-library.json").read_text(encoding="utf-8"))["templates"]:
            cards[card["id"]].append(card)
        missing = sorted(key for key in approved if not cards[key])
        unverified = sorted(key for key, votes in approved.items() if cards[key] and
                            not any(c["current"] and _matches(votes[-1], c) for c in cards[key]))
        # A pending revision can coexist with a previously approved version of the same ID.
        waiting = [t["id"] for t in pending]
        leaked = [key for key in waiting if any(not any(_matches(d, c) for d in approved.get(key, ()))
                                                for c in cards[key])]
        return {"status": "incomplete" if missing or unverified or leaked else "ok",
                "approved": len(approved), "approved_ids": sorted(approved),
                "verified_approvals": len(approved) - len(missing) - len(unverified),
                "missing_approved": missing, "unverified_versions": unverified,
                "pending": waiting, "pending_in_library": leaked}
    except READ_ERRORS as exc:
        return {"status": "unavailable", "error": type(exc).__name__}


def reconcile(messages, db_path=None):
    """Check an independent list of visible messages, not just events that already exist."""
    if not isinstance(messages, list) or not messages:
        raise ValueError("需要逐条读取的消息清单")
    seen=set()
    cases=set()
    for r in messages:
        if not isinstance(r,dict) or not all(isinstance(r.get(k),str) and r[k].strip() for k in ("id","case")):
            raise ValueError("清单缺消息 id 或 case")
        if r["id"] in seen:
            raise ValueError("重复消息 id")
        seen.add(r["id"])
        cases.add(r["case"])
    index = {(t["case"], t["turn"]):t for t in _turns(_read_rows(Path(db_path or DEFAULT_DB), sorted(cases)))}
    used=set()
    counts=defaultdict(int)
    items=[]
    for r in messages:
        pair=(r["case"],r.get("turn") or r["id"])
        found=index.get(pair)
        if not found: status="unregistered"
        elif not found["closed_at"] or found["missing_participants"]: status="incomplete"
        elif pair in used: status="grouped"
        else: status="closed"
        used.add(pair)
        counts[status]+=1
        items.append(dict(id=r["id"],case=pair[0],turn=pair[1],status=status,
                          receipt=found["receipt"] if found else None))
    return dict(status="ok" if counts["closed"]==len(messages) else "incomplete",
                messages=len(messages),counts=dict(counts),items=items,cloud_status="unverified")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path)
    parser.add_argument("--case", help="附加核对的模板项目")
    parser.add_argument("--state", type=Path, help="本机送审状态.json")
    parser.add_argument("--messages", type=Path, help="经独立读取后整理的消息 id、case、旧轮次 turn 对照清单")
    args = parser.parse_args()
    report = check(args.db, case=args.case)
    if args.messages:
        report["coverage"] = reconcile(json.loads(args.messages.read_text(encoding="utf-8")), args.db)
        if report["coverage"]["status"] != "ok" and report["status"] == "ok":
            report["status"] = "incomplete"
    if args.state:
        report["intake"] = check_intake(args.state)
        if report["intake"]["status"] != "ok" and report["status"] == "ok":
            report["status"] = "incomplete"
    print(json.dumps(report, ensure_ascii=False, indent=2))
