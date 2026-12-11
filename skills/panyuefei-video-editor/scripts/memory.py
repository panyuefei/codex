#!/usr/bin/env python3
"""Local, append-only editing feedback. Uses only the Python standard library."""

import argparse
import json
import os
import sqlite3
import sys
from contextlib import closing, contextmanager
from pathlib import Path
from urllib.parse import urlsplit


DEFAULT_DB = Path.home() / "Library/Application Support/PanyuefeiVideoEditor/memory.sqlite3"
CONTENT_TYPES = {"feedback", "template", "method"}
CONTROL_TYPES = {"revoke", "activate_template"}
FIELDS = {
    "feedback": {"kind", "quote", "lesson", "level", "confirmation", "supersedes", "timecode", "transfer"},
    "template": {"key", "version", "settings", "status", "confirmation"},
    "method": {"key", "url", "revision", "application", "before", "after", "status", "evidence"},
    "revoke": {"target", "reason"},
    "activate_template": {"target", "reason"},
}
COMMON_FIELDS = {"event_id", "type", "case", "scope"}


def require_text(item, *fields):
    for field in fields:
        if not isinstance(item.get(field), str) or not item[field].strip():
            raise ValueError(f"{field} must be nonempty text")


def require_choice(item, field, choices):
    if not isinstance(item.get(field), str) or item[field] not in choices:
        raise ValueError(f"{field} must be one of: {', '.join(sorted(choices))}")


def validate(item):
    if not isinstance(item, dict):
        raise ValueError("record expects a JSON object")
    require_text(item, "event_id", "type", "case", "scope")
    kind = item["type"]
    require_choice(item, "type", CONTENT_TYPES | CONTROL_TYPES)
    unknown = set(item) - FIELDS[kind] - COMMON_FIELDS
    if unknown:
        raise ValueError(f"Unknown fields: {', '.join(sorted(unknown))}")
    if kind == "feedback":
        item.setdefault("level", "case")
        require_choice(item, "level", {"case", "standing"})
        require_choice(item, "kind", {"keep", "change", "avoid", "observe"})
        require_text(item, "quote", "lesson")
        if item["level"] == "standing":
            require_text(item, "confirmation")
        if "transfer" in item and (item["level"] != "case" or item["transfer"] != "candidate"):
            raise ValueError("transfer=candidate is only available on case feedback")
    elif kind == "template":
        require_text(item, "key")
        if type(item.get("version")) is not int or item["version"] < 1:
            raise ValueError("version must be a positive integer")
        if not isinstance(item.get("settings"), dict) or not item["settings"]:
            raise ValueError("settings must be a nonempty object")
        require_choice(item, "status", {"trial", "approved"})
        if item["status"] == "approved":
            require_text(item, "confirmation")
    elif kind == "method":
        require_text(item, "key", "url", "revision", "application", "before")
        url = urlsplit(item["url"])
        if url.scheme not in {"http", "https"} or not url.hostname or url.username or url.password:
            raise ValueError("url must be a public source reference using http(s) without credentials")
        require_choice(item, "status", {"trial", "adopted", "rejected"})
        if item["status"] in {"adopted", "rejected"}:
            require_text(item, "after", "evidence")
    else:
        require_text(item, "target", "reason")
    for field in ("supersedes", "timecode", "confirmation", "after", "evidence"):
        if field in item:
            require_text(item, field)
    return item


def decode_row(row):
    item = json.loads(row["payload"])
    item["recorded_at"] = row["recorded_at"]
    return item


def read_rows(db):
    return [decode_row(row) for row in db.execute("SELECT * FROM events ORDER BY seq")]


def inactive_ids(rows):
    # A replacement makes the original preference historical even if its successor is later retired.
    return ({row["target"] for row in rows if row["type"] == "revoke"}
            | {row["supersedes"] for row in rows if "supersedes" in row})


def validate_relations(item, rows):
    kind = item["type"]
    by_id = {row["event_id"]: row for row in rows}
    inactive = inactive_ids(rows)
    target_id = item.get("target") or item.get("supersedes")
    if target_id:
        prior = by_id.get(target_id)
        if not prior or target_id in inactive:
            raise ValueError("target event is missing or already inactive")
        if prior["scope"] != item["scope"]:
            raise ValueError("target scope mismatch")
        if kind == "revoke" and prior["type"] == "revoke":
            raise ValueError("revocations are permanent; record a new decision")
        if prior["type"] == "feedback" and prior["level"] == "case" and prior["case"] != item["case"]:
            raise ValueError("case feedback belongs to another case")
        if kind == "activate_template" and (prior["type"], prior.get("status")) != ("template", "approved"):
            raise ValueError("activate_template requires an approved template version")
        if "supersedes" in item:
            if prior["type"] != "feedback" or prior["level"] != item["level"]:
                raise ValueError("supersedes requires feedback at the same level")
    if kind == "template":
        editions = [r for r in rows if r["type"] == "template" and r["scope"] == item["scope"]
                    and r["key"] == item["key"] and r["version"] == item["version"]]
        for edition in editions:
            if edition["settings"] != item["settings"]:
                raise ValueError("template versions are immutable; increment version for changed settings")
            if edition["event_id"] in inactive:
                continue
            if edition["status"] == item["status"]:
                raise ValueError("template has an event with this version and status; use its ID or a new version")
            if edition["status"] == "approved" and item["status"] == "trial":
                raise ValueError("this version is already approved; use a new version for a new trial")


def append_record(db, item, guard):
    encoded = json.dumps(item, ensure_ascii=False, sort_keys=True, allow_nan=False)
    prior = db.execute("SELECT payload FROM events WHERE event_id = ?", (item["event_id"],)).fetchone()
    if prior:
        if prior["payload"] != encoded:
            raise ValueError("event_id is already used for a different record")
        return {"event_id": item["event_id"], "inserted": False}
    rows = read_rows(db)
    validate_relations(item, rows)
    if guard is not None:
        guard(rows)
    db.execute("INSERT INTO events(event_id,payload) VALUES (?,?)", (item["event_id"], encoded))
    return {"event_id": item["event_id"], "inserted": True}


def write_record(db, item, guard=None, follows=()):
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS events (
            seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE NOT NULL, payload TEXT NOT NULL,
            recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))""")
        result = append_record(db, item, guard)
        for next_item, next_guard in follows:
            append_record(db, next_item, next_guard)
    return result


def recall(rows, case, scopes):
    inactive = inactive_ids(rows)
    by_id = {row["event_id"]: row for row in rows}
    result = {"case_notes": [], "related_lessons": [], "rules": [], "templates": [], "methods": [],
              "trial_templates": [], "trial_methods": [], "rejected_methods": []}
    templates, template_trials, method_decisions, method_trials = {}, {}, {}, {}
    for row in rows:
        if row["event_id"] in inactive:
            continue
        kind = row["type"]
        if kind == "feedback" and row["case"] == case:
            result["case_notes"].append(row)
        if row["scope"] not in scopes and row["scope"] != "global":
            continue
        if kind == "feedback":
            if row["level"] == "standing":
                result["rules"].append(row)
            elif row["case"] != case and row.get("transfer") == "candidate":
                result["related_lessons"].append(row)
        elif kind == "template":
            key = (row["scope"], row["key"])
            edition = (*key, row["version"])
            if row["status"] == "trial":
                template_trials[edition] = row
            else:
                templates[key] = row
                template_trials.pop(edition, None)
        elif kind == "activate_template" and row["target"] not in inactive:
            target = by_id[row["target"]]
            templates[(target["scope"], target["key"])] = target
        elif kind == "method":
            key = (row["scope"], row["key"])
            revision = (*key, row["revision"])
            if row["status"] == "trial":
                method_trials[revision] = row
            else:
                # Replacing a value alone does not update dictionary insertion order.
                method_decisions.pop(revision, None)
                method_decisions[revision] = row
                method_trials.pop(revision, None)
    result["templates"] = list(templates.values())
    result["trial_templates"] = list(template_trials.values())
    result["trial_methods"] = list(method_trials.values())
    adopted = {}
    for row in method_decisions.values():
        if row["status"] == "adopted":
            adopted[(row["scope"], row["key"])] = row
        else:
            result["rejected_methods"].append(row)
    result["methods"] = list(adopted.values())
    return result


@contextmanager
def plan_transaction(path=None):
    """Serialize plan selection and registration, leaving feedback events untouched."""
    path = Path(path).expanduser() if path else DEFAULT_DB
    previous_mask = os.umask(0o077)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path, timeout=30)) as db:
            db.row_factory = sqlite3.Row
            with db:
                db.execute("BEGIN IMMEDIATE")
                db.execute("""CREATE TABLE IF NOT EXISTS plans (
                    seq INTEGER PRIMARY KEY, output_path TEXT UNIQUE NOT NULL, case_name TEXT NOT NULL,
                    recipe TEXT NOT NULL, request_hash TEXT NOT NULL, payload TEXT NOT NULL)""")
                db.execute("CREATE INDEX IF NOT EXISTS plan_revisions ON plans(case_name,recipe,seq)")
                yield db
    finally:
        os.umask(previous_mask)


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    cmds = parser.add_subparsers(dest="command", required=True)
    cmds.add_parser("record").add_argument("input", help="JSON file, or - for stdin")
    read = cmds.add_parser("recall")
    read.add_argument("--case", required=True)
    read.add_argument("--scope", action="append", required=True)
    cmds.add_parser("get").add_argument("event_id")
    cmds.add_parser("history").add_argument("--case")
    return parser.parse_args()


def main():
    args = parse_args()
    path = args.db.expanduser()
    if args.command == "record":
        source = sys.stdin.read() if args.input == "-" else Path(args.input).read_text(encoding="utf-8")
        item = validate(json.loads(source))
        os.umask(0o077)
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path, timeout=30)) as db:
            db.row_factory = sqlite3.Row
            return write_record(db, item)
    rows = []
    if path.is_file():
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=30)) as db:
            db.row_factory = sqlite3.Row
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").fetchone():
                rows = read_rows(db)
    if args.command == "recall":
        return recall(rows, args.case, args.scope)
    if args.command == "history":
        return [row for row in rows if not args.case or row["case"] == args.case]
    for row in rows:
        if row["event_id"] == args.event_id:
            return {"event": row, "active_record": row["event_id"] not in inactive_ids(rows)}
    raise ValueError("event_id not found")


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=False, indent=2))
    except (ValueError, OSError, sqlite3.Error) as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
