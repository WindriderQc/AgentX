"""Operator-only staged retirement and refresh of reviewed Hermes skills."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import sys

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))
from skill_catalog import index, fingerprint as tree_hash
from skill_publish import Gateway, fingerprint, publish, check_move, sha


def origin(data):
    # Match Hermes tools.skills_sync.dir_hash for a SKILL.md-only package.
    return hashlib.md5(b'SKILL.md' + data, usedforsecurity=False).hexdigest()


def disabled(raw, add, remove):
    """Only change the reviewed global list. Keep comments and platform settings."""
    obj = yaml.safe_load(raw)
    current = obj['skills'].get('disabled', [])
    if (not isinstance(current, list) or not all(isinstance(x, str) for x in current)
            or set(current) & add or not remove <= set(current)):
        raise ValueError('Review active selection first')
    desired = sorted((set(current) | add) - remove)
    block = '  disabled:\n' + ''.join(f'    - {s}\n' for s in current)
    anchor = 'skills:\n'
    text = raw.decode()
    if len(re.findall(r'^skills:$', text, re.M)) != 1:
        raise ValueError('Expected one skills mapping')
    prefix, _, rest = text.partition('\n' + anchor) if not text.startswith(anchor) else ('', anchor, text[len(anchor):])
    if 'disabled' in obj['skills']:
        if not current or not rest.startswith(block):
            raise ValueError('Review disabled list formatting first')
        rest = rest[len(block):]
    if desired:
        rest = '  disabled:\n' + ''.join(f'    - {s}\n' for s in desired) + rest
        obj['skills']['disabled'] = desired
    else:
        obj['skills'].pop('disabled', None)
    result = (prefix + ('\n' if prefix else '') + anchor + rest).encode()
    if yaml.safe_load(result) != obj:
        raise ValueError('Unexpected configuration delta')
    return result


def checked(path):
    if path.resolve(strict=True) != path or not path.is_file() or path.stat().st_nlink != 1:
        raise ValueError('Expected a single independent profile file')
    return path.read_bytes()


def preserved(path):
    # Read-only plugins can be symlinked to operator-managed installations.
    # Pin both the selected file and its bytes. Write targets still use checked().
    target = path.resolve(strict=True)
    return target, sha(checked(target))


def plan(policy, engine, selection, phase):
    if (selection['schema'] != 1 or selection['profile'] != policy['profile']
            or phase not in ('disable', 'archive')):
        raise ValueError('Invalid selection or profile')
    root = Path(policy['home'])
    tree = root/'skills'
    config = root/'config.yaml'
    manifest = tree/'.bundled_manifest'
    raw, original = checked(config), checked(manifest)
    patched = original
    local = index(tree)
    bundled, optional = (index(engine/k) for k in ('skills', 'optional-skills'))
    if not bundled or not optional:
        raise ValueError('Missing installed distribution')
    hub = tree/'.hub/lock.json'
    managed = json.loads(checked(hub))['installed'] if hub.exists() else {}
    seen, retired, dormant = set(), set(), set()
    changes, moves = {}, []
    for entry in selection['entries']:
        key = entry['path']
        if not re.fullmatch(r'(?:[a-zA-Z0-9_-]+/)+SKILL\.md', key):
            raise ValueError('Invalid selection path')
        path = tree/key
        name = path.parent.name
        op = entry['action']
        if (name in seen or local.get(name) != [path] or name in managed
                or name in bundled or path.resolve(strict=True) != path):
            raise ValueError('Ambiguous or managed selection: ' + name)
        seen.add(name)
        active = checked(path)
        observed = tree_hash(path)
        if op == 'update':
            if len(optional.get(name, [])) != 1:
                raise ValueError('Missing single source')
            src = optional[name][0]
            if (src.relative_to(engine/'optional-skills').as_posix() != key
                    or any(list(f.parent.iterdir()) != [f] for f in (path, src))
                    or tree_hash(src) != entry['source']):
                raise ValueError('Only pinned single-file documentation updates are supported')
            if phase == 'disable':
                new = src.read_bytes()
                changes[path] = (active, new)
                old_line = f'{name}:{origin(active)}'.encode()
                if original.splitlines().count(old_line) != 1:
                    raise ValueError('Unknown original manifest entry')
                patched = re.sub(rb'^' + re.escape(old_line) + rb'$', f'{name}:{origin(new)}'.encode(),
                                 patched, flags=re.M)
            elif f'{name}:{origin(active)}'.encode() not in original.splitlines():
                raise ValueError('Updated manifest mismatch')
        elif op == 'archive' and name not in optional:
            retired.add(name)
            destination = tree/'.archive'/name
            check_move(path.parent, destination, observed)
            if phase == 'archive':
                moves.append((path.parent, destination, observed))
        elif op == 'disable' and name in optional:
            dormant.add(name)
        else:
            raise ValueError('Review distribution changes before selecting ' + name)
        wanted = entry['source'] if phase == 'archive' and op == 'update' else entry['installed']
        if observed != wanted:
            raise ValueError('Reconcile the local skill first: ' + name)
    if original != patched:
        changes[manifest] = (original, patched)
    if phase == 'disable':
        new = disabled(raw, retired | dormant, set())
    else:
        if not dormant <= set(yaml.safe_load(raw)['skills'].get('disabled', [])):
            raise ValueError('Expected the verified first phase')
        new = disabled(raw, set(), retired)
    if raw != new:
        changes[config] = (raw, new)
    return changes, moves


def main():
    os.umask(0o077)
    cmd = argparse.ArgumentParser(description=__doc__)
    for k in ('policy', 'engine', 'selection', 'transaction'):
        cmd.add_argument(k, type=Path)
    cmd.add_argument('phase', choices=('disable', 'archive'))
    cmd.add_argument('--apply-reviewed-digest')
    a = cmd.parse_args()
    policy = json.loads(a.policy.read_bytes())
    if pwd.getpwuid(os.getuid()).pw_name != policy['reviewer']:
        raise PermissionError('Operator only')
    selection = json.loads(a.selection.read_bytes())
    home = Path(policy['home'])
    changes, moves = plan(policy, a.engine, selection, a.phase)
    if not changes and not moves:
        cmd.error('No changes in this phase')
    expected = fingerprint(changes, moves)
    if not a.apply_reviewed_digest:
        config = home/'config.yaml'
        selected = changes[config][1] if config in changes else checked(config)
        print(json.dumps(dict(digest=expected, phase=a.phase, files=[str(p.relative_to(home)) for p in changes],
                              archives=[src.name for src, _, _ in moves],
                              disabled=yaml.safe_load(selected)['skills'].get('disabled', []))))
        return
    if (a.transaction.resolve() != a.transaction or a.transaction.is_relative_to(home)
            or a.transaction.parent.stat().st_mode & 0o077 or (Path(policy['store'])/'unsettled').exists()):
        raise ValueError('Require a private independent transaction and no outstanding change')
    preserve = {home/k: preserved(home/k) for k in ['SOUL.md', *policy['preserve']]}

    def validate(installed):
        if (any(preserved(p) != value for p, value in preserve.items())
                or any(checked(p) != pair[int(installed)] for p, pair in changes.items())):
            raise RuntimeError('Profile changed')
        for src, dst, digest in moves:
            check_move(dst, src, digest) if installed else check_move(src, dst, digest)
        if not installed:
            if fingerprint(*plan(policy, a.engine, selection, a.phase)) != expected:
                raise RuntimeError('Selection changed')
        elif a.phase == 'disable':
            plan(policy, a.engine, selection, 'archive')
    print(json.dumps(publish(Gateway(policy), changes, a.transaction, a.apply_reviewed_digest,
                             validate, archives=moves)))


if __name__ == '__main__':
    main()
