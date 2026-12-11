#!/usr/bin/env python3
"""Seed a new editing workspace with the published rules and method decisions."""
import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys

sys.dont_write_bytecode = True
from memory import DEFAULT_DB, validate, write_record

RULES = Path(__file__).resolve().parents[1] / 'references' / 'portable-rules.json'


def published_events(db):
    """Include the decision history of portable rules so a revocation survives a release."""
    result = []
    ids = set()
    for (payload,) in db.execute('SELECT payload FROM events ORDER BY seq'):
        event = json.loads(payload)
        if (event.get('level') == 'standing' or event['type'] in ('method', 'template')
                or event.get('target') in ids):
            if event.get('supersedes') and event['supersedes'] not in ids:
                raise ValueError('缺少被替代规则的发布记录')
            result.append(event)
            ids.add(event['event_id'])
    return result


def seed(db_path=None):
    records = json.loads(RULES.read_text())['events']
    path = Path(db_path or DEFAULT_DB).expanduser()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not path.exists():
        path.touch(mode=0o600, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=30)) as db:
        db.row_factory = sqlite3.Row
        inserted = sum(write_record(db, validate(event))['inserted'] for event in records)
        for receipt_path in sorted((RULES.parent / 'receipts').glob('*.json')):
            packet = json.loads(receipt_path.read_text())
            turn = packet['receipt']['turn']
            existing = db.execute('SELECT 1 FROM events WHERE event_id IN (?,?) LIMIT 1',
                                  (turn+'/close', turn+'/portable/'+packet['sha256'])).fetchone()
            if existing:
                continue
            from handoff import import_receipt
            import_receipt(path, receipt_path, packet['receipt']['case'])
            inserted += 1
    return inserted


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['seed', 'export'])
    parser.add_argument('--db', type=Path, default=DEFAULT_DB)
    args = parser.parse_args()
    if args.command == 'seed':
        print(seed(args.db))
        return
    with closing(sqlite3.connect(args.db.expanduser().resolve().as_uri()+'?mode=ro', uri=True)) as db:
        data = {'format':'panyuefei.portable-rules.v1', 'events':published_events(db)}
    RULES.write_text(json.dumps(data, ensure_ascii=False, indent=2)+'\n')
    print(len(data['events']))


if __name__ == '__main__':
    main()
