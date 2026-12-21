"""Read a bound Hermes session and project committed tools for the worker monitor.

Hermes owns its SQLite store. Nothing here opens a model, copies conversations
between providers or uses the most recent session as evidence for a request.
"""
import json
from pathlib import Path
import re
import sqlite3
from urllib.parse import quote

SESSION = re.compile(r'hermes_[0-9a-f]{32}')


def tool_state(name, content):
    record = None
    try:
        record = json.loads(content)
    except (ValueError, TypeError):
        pass
    meta = {}
    error = False
    if isinstance(record, dict):
        error = bool(record.get('error')) or record.get('success') is False
        if name == 'terminal':
            code = record.get('exit_code')
            if type(code) is int:
                meta['exit'] = code
                error |= code != 0
            if isinstance(record.get('output'), str):
                output = record['output']
                diagnostic = str(record.get('error') or '')
                content = output or diagnostic
                if type(code) is int and code != 0 and not output.strip():
                    content = diagnostic if diagnostic.strip() else f'Command exited with code {code}'
    return {'status': 'error' if error else 'completed', 'metadata': meta,
            'error' if error else 'output': content}


def project(rows, header, error):
    pending, seen, messages = {}, set(), []
    for row in rows:
        mid = str(row['id'])
        role = row['role']
        body = row['content'] or ''
        if not isinstance(body, str):
            raise error('Unexpected native message encoding')
        if role == 'tool':
            call = row['tool_call_id']
            part = pending.pop(call, None)
            if not part or row['tool_name'] not in (None, '', part['tool']):
                raise error('A native tool result has no unique matching call')
            part['state'].update(tool_state(part['tool'], body))
            continue
        if role not in ('user', 'assistant'):
            continue
        parts = []
        if body:
            parts.append({'type': 'text', 'id': mid + '-text', 'text': body})
        if role == 'assistant' and row['tool_calls']:
            calls = json.loads(row['tool_calls'])
            if not isinstance(calls, list) or len(calls) > 512:
                raise error('Invalid Hermes tool sequence')
            for index, entry in enumerate(calls):
                function = entry.get('function') if isinstance(entry, dict) else None
                if not isinstance(function, dict):
                    raise error('Invalid native function')
                call, name = entry.get('id'), function.get('name')
                args = function.get('arguments')
                if isinstance(args, str):
                    args = json.loads(args)
                if (not isinstance(call, str) or not call or call in seen or not isinstance(name, str)
                        or not name or not isinstance(args, dict)):
                    raise error('Malformed or duplicate native tool call')
                seen.add(call)
                part = {'type': 'tool', 'id': mid + '-' + str(index), 'callID': call,
                        'tool': name, 'state': {'status': 'running', 'input': args}}
                pending[call] = part
                parts.append(part)
        messages.append({'info': {'id': mid, 'role': role, 'finish': row['finish_reason']}, 'parts': parts})
    return {'info': {'id': header['id'], 'directory': header['cwd']}, 'messages': messages}


def snapshot(binding, limit, error, *, observing=False):
    sid = binding['nativeSessionId']
    if not SESSION.fullmatch(sid or ''):
        raise error('Invalid native Hermes identity')
    home = Path(binding['home'])
    path = home / '.hermes/state.db'
    if (home.resolve(strict=True) != home or path.resolve() != path
            or any(Path(str(path) + suffix).is_symlink() for suffix in ('', '-wal', '-shm', '-journal'))):
        raise error('The bound Hermes store changed location')
    if not path.is_file():
        if observing and not path.exists():
            return None
        raise error('The native Hermes database is unavailable')
    db = sqlite3.connect('file:' + quote(str(path)) + '?mode=ro', uri=True, timeout=2)
    try:
        db.row_factory = sqlite3.Row
        db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, limit)
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        # Older SQLite builds reject Hermes' JSON expression indexes when
        # parsing the schema in untrusted mode. Inspect only the catalog first.
        tables = {item['name'] for item in db.execute(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('sessions','messages')")}
        db.execute('PRAGMA trusted_schema=OFF')
        if len(tables) != 2:
            if observing:
                return None
            raise error('The native Hermes schema is unavailable')
        row = db.execute('SELECT id, cwd, parent_session_id FROM sessions WHERE id=?', (sid,)).fetchone()
        if not row and observing:
            return None
        if not row or row['cwd'] != binding['directory'] or row['parent_session_id']:
            raise error('Hermes session does not identify the bound working directory')
        columns = ('id', 'role', 'content', 'tool_call_id', 'tool_name', 'tool_calls', 'finish_reason')
        sizes = '+'.join(f'coalesce(length(CAST({k} AS BLOB)),0)' for k in columns)
        count, size = db.execute(f'SELECT count(*),sum({sizes}) FROM messages WHERE session_id=? AND active=1',
                                 (sid,)).fetchone()
        if count > 10000 or (size or 0) > limit:
            raise error('Native history exceeds the snapshot bound', status=413)
        rows = db.execute(f"SELECT {','.join(columns)} FROM messages WHERE session_id=? AND active=1 ORDER BY id",
                          (sid,))
        return project(rows, row, error)
    except (ValueError, sqlite3.Error, TypeError, RecursionError) as exc:
        raise error('The Hermes session cannot be read consistently') from exc
    finally:
        db.close()
