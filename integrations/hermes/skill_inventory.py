"""Generate bounded, content-free facts for the Skills page from trusted host paths."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import tempfile
import sys

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))
from skill_catalog import catalog
from skill_release import hashes, read_tree, sha, RECEIPT

NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,100}')


def valid_file(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 1024 * 1024:
        raise ValueError('Not a bounded regular file')
    return path.read_bytes()


def projection(name, profile, roots):
    home = Path(profile['home'])
    active = home / 'skills'
    records = {}
    for row in catalog(active, *roots):
        if row['duplicate']:
            raise ValueError('Ambiguous local skill name')
        entry = active / row['path']
        key = entry.parent.name
        if not NAME.fullmatch(key):
            raise ValueError('Unsupported skill name')
        records[key] = dict(name=key, path=row['path'], source=row['source'],
                            modified=row['modified'], hash=sha(valid_file(entry)),
                            packageHash=row['installed'], referenceHash=row['upstream'],
                            local=True, shadowed=False)
    configured = profile.get('origins', {})
    for key, source in configured.items():
        if key not in records:
            raise ValueError('Missing expected skill: ' + key)
        records[key]['source'] = source
    external_dirs = []
    if profile.get('externalRoots'):
        # Resolve only trusted, configured roots. Do not follow a dashboard edit
        # to an arbitrary directory. Accept a single skill or its containing folder.
        configured = yaml.safe_load(valid_file(home / 'config.yaml'))
        for external in configured.get('skills', {}).get('external_dirs', []):
            root = Path(external)
            if external not in profile['externalRoots'] or root.resolve() != root:
                raise ValueError('Unreviewed external skill root')
            if (root / 'SKILL.md').is_file():
                external_dirs.append(root)
            else:
                external_dirs.extend(p.parent for p in root.rglob('SKILL.md'))
    for directory in external_dirs:
        if directory.resolve() != directory:
            raise ValueError('Linked external skill')
        key = directory.name
        digest = sha(valid_file(directory/'SKILL.md'))
        if key in records:
            records[key].update(shadowed=True, shadowHash=digest)
        else:
            records[key] = dict(name=key, source='product', local=False, shadowed=False,
                                hash=digest, path=key+'/SKILL.md')
    for key in profile.get('customDescriptions', []):
        records[key]['custom'] = True
    out = dict(name=name, skills=list(records.values()), history=[])
    if profile.get('manifest'):
        manifest = json.loads(valid_file(Path(profile['manifest'])))
        signed = dict(manifest)
        if signed.pop('digest') != sha(json.dumps(signed, sort_keys=True).encode()):
            raise ValueError('Corrupt release manifest')
        current = hashes(read_tree(active / 'agentx'))
        release = {k: manifest[k] for k in ('digest', 'revision', 'homeRevision', 'source', 'installed', 'retained')}
        release['observed'] = current
        out['release'] = release
    if profile.get('reviews'):
        # Never copy a reason, proposed text, operator credential, test or backup.
        from profile_changes.review import canonical, identity
        store = Path(profile['reviews'])
        if not store.is_dir():
            raise ValueError('Missing review store')
        for path in sorted(store.glob('*.json'), key=lambda f: f.stat().st_mtime, reverse=True):
            if not re.fullmatch('[0-9a-f-]{36}', path.stem):
                continue
            row = json.loads(valid_file(path))
            item = row['proposal']
            if (identity(path.stem) != item['id'] or item['id'] != row['id'] or
                    item['profile'] != name or sha(canonical(item)) != row['digest']):
                raise ValueError('Inconsistent review')
            parts = item['target'].split('/')
            if parts[0] != 'skills' or len(parts) < 3:
                continue
            state = row['state']
            if state in ('pending', 'approved', 'queued') and item['expires'] <= datetime.now().timestamp():
                state = 'expired'
            out['history'].append(dict(id=row['id'], digest=row['digest'], state=state,
                target='/'.join(parts[1:]), before=item['before'], after=item['after'],
                verified=row.get('verified') is True, released=row.get('released') is True,
                time=int(path.stat().st_mtime)))
            if len(out['history']) >= 100:
                break
    return out


def snapshot(cfg):
    roots = [Path(cfg['engine']) / k for k in ('skills', 'optional-skills')]
    if not all(r.is_dir() for r in roots):
        raise ValueError('Missing Hermes release')
    return dict(schema=1, observedAt=datetime.now(timezone.utc).isoformat(),
                profiles=[projection(k, v, roots) for k, v in cfg['profiles'].items()])


def publish(cfg, output):
    payload = json.dumps(snapshot(cfg), sort_keys=True).encode()
    if len(payload) > 1024 * 1024:
        raise ValueError('Excessive inventory')
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as f:
        f.write(payload)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, output)


if __name__ == '__main__':
    os.umask(0o077)
    cmd = argparse.ArgumentParser(description=__doc__)
    cmd.add_argument('config', type=Path)
    cmd.add_argument('output', type=Path)
    args = cmd.parse_args()
    publish(json.loads(args.config.read_bytes()), args.output)
