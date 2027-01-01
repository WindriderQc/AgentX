"""Prepare, verify and reconcile an operator skill. Never writes a live profile."""
import argparse
import difflib
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile
import zipfile

import yaml

RECEIPT = 'references/served.md'
ENTRY = 'SKILL.md'
LIMIT = 256 * 1024


def sha(data):
    return hashlib.sha256(data).hexdigest()


def hashes(tree):
    return {k: sha(v) for k, v in sorted(tree.items())}


def valid_name(name):
    return bool(re.fullmatch(r'(?:[\w-]+/)*[\w.-]+\.md', name)) and not Path(name).name.startswith('.')


def read_tree(root):
    if root.is_symlink() or not root.is_dir():
        raise ValueError('Expected a real skill directory')
    tree = {}
    for file in root.rglob('*'):
        key = file.relative_to(root).as_posix()
        if file.is_symlink():
            raise ValueError('Refusing linked content')
        if file.is_dir():
            continue
        if not file.is_file() or not valid_name(key) or file.stat().st_size > LIMIT:
            raise ValueError('Unexpected skill file: ' + key)
        tree[key] = file.read_bytes()
    return tree


def write_tree(root, data):
    root.mkdir(mode=0o700, parents=True, exist_ok=False)
    for key, value in data.items():
        if not valid_name(key):
            raise ValueError('Invalid path')
        dest = root / key
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with dest.open('xb') as stream:
            stream.write(value)


def package(bundle):
    data = {}
    with zipfile.ZipFile(bundle) as z:
        if len(z.infolist()) > 256:
            raise ValueError('Oversized package')
        for item in z.infolist():
            key = item.filename.removeprefix('agentx/')
            if (key == item.filename or key in data or not valid_name(key)
                    or item.file_size > LIMIT or (item.external_attr >> 28) not in (0, 8)):
                raise ValueError('Unexpected package entry')
            data[key] = z.read(item)
    if not {ENTRY, RECEIPT, 'references/instance.md'} <= data.keys():
        raise ValueError('Require the instance package from Core')
    receipt = data[RECEIPT].decode()
    revision = re.search(r'Product revision: .([0-9a-f]{7,40}).$', receipt, re.M)
    if not revision:
        raise ValueError('No package revision')
    return data, revision[1]


def compose(data, patch, spec):
    # Apply only the trusted, versioned private delta, in an empty disposable root.
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / 'stage'
        write_tree(root, data)
        subprocess.run(['git', 'apply', '--whitespace=error', '-'], input=patch,
                       cwd=root, check=True, timeout=20)
        result = read_tree(root)
    if data.keys() != result.keys() or data[RECEIPT] != result[RECEIPT]:
        raise ValueError('Overlay changed the file set or the receipt')
    before = result[ENTRY]
    prefix = spec['prefix']
    if (sha(before) != spec['original'] or not 0 < len(prefix) <= 60
            or before.count(b'description: "') != 1):
        raise ValueError('Reconcile the operator skill entry first')
    result[ENTRY] = before.replace(b'description: "', b'description: "' + prefix.encode() + b' ', 1)
    original, edited = [yaml.safe_load(t.decode().split('---\n', 2)[1]) for t in (before, result[ENTRY])]
    if (edited != dict(original, description=prefix + ' ' + original['description'])
            or edited['name'] != 'agentx' or len(edited['description']) > 1024):
        raise ValueError('Invalid skill metadata')
    return result


def reconcile(previous, active, candidate):
    """Use the previous *generated* tree, never the last merged profile, as base."""
    if set(previous) != set(active) or active.keys() != candidate.keys():
        raise ValueError('Reconcile added or removed files before release')
    result = dict(candidate)
    kept = []
    for key, value in active.items():
        if sha(value) == previous[key] or value == candidate[key]:
            continue
        if key == RECEIPT or sha(candidate[key]) != previous[key]:
            raise ValueError('Concurrent changes require review: ' + key)
        result[key] = value
        kept.append(key)
    return result, sorted(kept)


def prepare(bundle, patch, descriptions, active_dir, baseline, out, home_revision):
    data, revision = package(bundle)
    spec = json.loads(descriptions.read_bytes())['skills/agentx/SKILL.md']
    delta = patch.read_bytes()
    generated = compose(data, delta, spec)
    active = read_tree(active_dir)
    previous = json.loads(baseline.read_bytes())['generated']
    final, kept = reconcile(previous, active, generated)
    changes = [k for k in sorted(final) if final[k] != active[k]]
    record = dict(schema=1, revision=revision, homeRevision=home_revision,
                  patch=sha(delta), descriptions=sha(descriptions.read_bytes()),
                  source=hashes(data), previous=previous, before=hashes(active), generated=hashes(generated),
                  installed=hashes(final), retained=kept, changes=changes)
    record['digest'] = sha(json.dumps(record, sort_keys=True).encode())
    out.mkdir(mode=0o700, exist_ok=False)
    write_tree(out/'candidate', final)
    write_tree(out/'before', active)
    (out/'review.diff').write_text(''.join(''.join(difflib.unified_diff(
        active[k].decode().splitlines(True), final[k].decode().splitlines(True),
        'before/'+k, 'candidate/'+k)) for k in changes))
    (out/'manifest.json').write_text(json.dumps(record, indent=2) + '\n')
    return record


def verify(stage, active_dir, expected, *, installed=False):
    record = json.loads((stage/'manifest.json').read_bytes())
    digest = record.pop('digest')
    if digest != expected or sha(json.dumps(record, sort_keys=True).encode()) != expected:
        raise ValueError('Release identity changed')
    for root, key in [(stage/'before', 'before'), (stage/'candidate', 'installed'),
                      (active_dir, 'installed' if installed else 'before')]:
        if hashes(read_tree(root)) != record[key]:
            raise ValueError('Profile or candidate drift: ' + key)
    return record


if __name__ == '__main__':
    import os
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    for arg in ['bundle', 'patch', 'descriptions', 'active_dir', 'baseline', 'out']:
        cli.add_argument(arg, type=Path)
    cli.add_argument('home_revision')
    print(prepare(**vars(cli.parse_args()))['digest'])
