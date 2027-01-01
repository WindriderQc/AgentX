"""Offline join of restricted native projections. No message text or tool payloads."""
from collections import Counter, defaultdict
import argparse
import hashlib
import json
from pathlib import Path
import re
import sqlite3
from contextlib import closing

IDENT = re.compile(r"[a-zA-Z][a-zA-Z0-9._:-]{0,119}")
DIGEST = re.compile("[a-f0-9]{64}")
SQL = """
WITH timeline AS (
 SELECT session_id, id, role, tool_name, tool_call_id, observed, effect_disposition,
        MAX(CASE WHEN role='user' THEN id END) OVER
          (PARTITION BY session_id ORDER BY id ROWS UNBOUNDED PRECEDING) AS turn
 FROM messages WHERE active=1
)
SELECT source, session_key, session_id, turn, tool_name, tool_call_id, observed, effect_disposition
FROM timeline JOIN sessions ON timeline.session_id=sessions.id
WHERE role='tool' ORDER BY timeline.id
"""


def fingerprint(*values):
    data = json.dumps(values, ensure_ascii=False, separators=(',', ':')).encode()
    return hashlib.sha256(data).hexdigest()


def project(db, profile):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,48}", profile):
        raise ValueError("Invalid installed profile")
    for source, key, session, turn, name, call, observed, disposition in db.execute(SQL):
        channel = {'api_server': 'api', 'tui': 'terminal', 'telegram': 'telegram',
                   'local': 'local', 'subagent': 'delegate'}.get(source, 'unknown')
        tool = name if IDENT.fullmatch(name or '') else 'unknown'
        # A missing native identity must never join by timestamp, label or tool alone.
        link = fingerprint('call', profile, key, call, tool) if key and call and tool != 'unknown' else None
        yield dict(actor='model', profile=profile, channel=channel, call=link, tool=tool,
                   turn=fingerprint('turn', profile, session, turn) if turn is not None else None,
                   outcome='unknown' if disposition == 'unknown' else 'returned' if observed else 'attempted')


def reconcile(rows, core=(), effects=()):
    """core and effects must be supplied by trusted readers, never the chat request."""
    index, receipts = defaultdict(list), defaultdict(list)
    for item in core:
        index[item['call']].append(item)
    for item in effects:
        receipts[item['call']].append(item)
    rows = list(rows)
    counts = Counter(item['call'] for item in rows)
    for raw in rows:
        row = dict(raw)
        key = row['call']
        if not key or row['turn'] is None:
            yield row
            continue
        if counts[key] != 1 or len(index[key]) > 1 or len(receipts[key]) > 1:
            yield dict(row, outcome='conflict')
            continue
        if index[key]:
            proof, = index[key]
            if (row['channel'] != 'api' or proof.get('channel') not in ('text', 'voice', 'api')
                    or proof.get('profile') != row['profile'] or proof.get('tool') != row['tool']
                    or not DIGEST.fullmatch(proof.get('turn', ''))
                    or proof.get('outcome') not in ('attempted', 'returned', 'failed', 'refused', 'conflict')):
                yield dict(row, outcome='conflict')
                continue
            row.update(channel=proof['channel'], turn=proof['turn'], outcome=proof['outcome'])
        if receipts[key]:
            proof, = receipts[key]
            if (not all(proof.get(k) == row[k] for k in ('channel', 'profile', 'turn', 'tool'))
                    or proof.get('outcome') not in ('failed', 'refused', 'confirmed')
                    or not DIGEST.fullmatch(proof.get('receipt', ''))
                    or row['outcome'] in ('refused', 'failed', 'conflict') and row['outcome'] != proof['outcome']):
                yield dict(row, outcome='conflict')
                continue
            row.update(outcome=proof['outcome'], receipt=proof['receipt'])
        yield row


def operator(receipt):
    """Project a separately fetched native maintenance receipt, never a tool result."""
    action = receipt.get("action")
    if (receipt.get("contract") != "agentx.maintenance-action/v1" or not IDENT.fullmatch(action or '')
            or not receipt.get('startedAt') or not receipt.get('finishedAt')):
        raise ValueError('Invalid operator receipt')
    # Even a completed lease is not evidence of the requested business effect.
    outcome = {'refused': 'refused', 'failed': 'failed', 'completed': 'returned'}.get(receipt.get('outcome'), 'unknown')
    return dict(actor='operator', channel='operations', tool=action, outcome=outcome,
                receipt=fingerprint('operator', action, receipt['startedAt'], receipt['finishedAt']))


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('db', type=Path)
    cli.add_argument('profile')
    cli.add_argument('--core', type=Path, help='Trusted Core toolTrace array')
    cli.add_argument('--effects', type=Path, help='Independently verified domain receipt projection')
    cli.add_argument('--operator', type=Path, action='append', default=[])
    cli.add_argument('--summary', action='store_true')
    args = cli.parse_args()
    def load(file):
        return json.loads(file.read_text()) if file else []
    with closing(sqlite3.connect(args.db.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        rows = list(reconcile(project(db, args.profile), load(args.core), load(args.effects)))
    rows.extend(operator(load(path)) for path in args.operator)
    if args.summary:
        print(json.dumps(Counter('/'.join(row[k] for k in ('actor','channel','outcome')) for row in rows), sort_keys=True))
    else:
        for row in rows:
            print(json.dumps(row))


if __name__ == '__main__':
    main()
