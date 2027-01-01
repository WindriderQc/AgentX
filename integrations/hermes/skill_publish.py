"""Independent release of a composed skill while the native gateway is stopped.

This is an operator process. It is not a web endpoint or conversation tool.
"""
import argparse
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import sys
import uuid

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))
from profile_changes.review import atomic, canonical
from profile_changes.runtime import Gateway
from skill_release import verify, sha, hashes, read_tree
from skill_catalog import fingerprint as package_hash


def narrow(config, root, keep):
    old = yaml.safe_load(config)
    target = root / keep
    if (not root.is_absolute() or root.resolve() != root or not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', keep)
            or target.parent != root or target.resolve() != target
            or not (target/'SKILL.md').is_file() or (target/'SKILL.md').is_symlink()):
        raise ValueError('Invalid external selection')
    current = old['skills']['external_dirs']
    if current == [str(target)]:
        return config
    if current != [str(root)] or config.count(b'- ' + str(root).encode() + b'\n') != 1:
        raise ValueError('Review external roots first')
    # Never drop another skill as a side effect of deduplication.
    if {p.relative_to(root).as_posix() for p in root.rglob('SKILL.md')} != {
            'agentx/SKILL.md', keep + '/SKILL.md'} or keep == 'agentx':
        raise ValueError('External catalogue changed')
    result = config.replace(b'- ' + str(root).encode() + b'\n', b'- ' + str(target).encode() + b'\n')
    old['skills']['external_dirs'] = [str(target)]
    if yaml.safe_load(result) != old:
        raise ValueError('Unrelated configuration change')
    return result


def plan(policy, stage, deployment, sheet, expected):
    active = Path(policy['home'])/'skills/agentx'
    config = Path(policy['home'])/'config.yaml'
    root = Path(deployment['externalRoot'])
    target = Path(deployment['sheet'])
    manifest = target.with_name('release.json')
    for p in (active, config, target, manifest):
        if p.resolve() != p:
            raise ValueError('Non-canonical destination')
    record = verify(stage, active, expected)
    data = sheet.read_bytes()
    if sha(data.decode().split('---\n', 2)[-1].encode()) != record['source']['references/instance.md']:
        raise ValueError('Instance sheet differs from package')
    if manifest.exists():
        prior = json.loads(manifest.read_bytes())
        prior_digest = prior.pop('digest')
        if (prior_digest != sha(json.dumps(prior, sort_keys=True).encode()) or
                prior['generated'] != record['previous']):
            raise ValueError('Reconcile against the previous generated tree')
    elif hashes(read_tree(active)) != record['previous']:
        raise ValueError('Bootstrap requires a verified copy of the installed profile')
    changes = {}
    for k in record['changes']:
        changes[active / k] = ((stage/'before'/k).read_bytes(), (stage/'candidate'/k).read_bytes())
    raw = config.read_bytes()
    changes[config] = (raw, narrow(raw, root, deployment['keep']))
    changes[target] = (target.read_bytes(), data)
    changes[manifest] = (manifest.read_bytes() if manifest.exists() else None, (stage/'manifest.json').read_bytes())
    return {p: pair for p, pair in changes.items() if pair[0] != pair[1]}


def fingerprint(changes, archives=()):
    files = {str(p): [sha(data) if data is not None else None for data in pair]
             for p, pair in changes.items()}
    if archives:
        files = dict(files=files, archives=[[str(a), str(b), digest] for a, b, digest in archives])
    return sha(canonical(files))


def check_move(src, dst, digest):
    if (src.resolve(strict=True) != src or dst.parent.resolve(strict=True) != dst.parent
            or not (src/'SKILL.md').is_file() or os.path.lexists(dst)
            or package_hash(src/'SKILL.md') != digest):
        raise ValueError('Archive changed or destination occupied')


def replace(path, before, after):
    if path.resolve() != path or path.is_symlink() or (path.read_bytes() if path.exists() else None) != before:
        raise ValueError('Target changed since review')
    if after is None:  # Only the new manifest can be absent in an initial rollback.
        path.unlink()
    else:
        atomic(path, after, (path.stat().st_mode & 0o777) if path.exists() else 0o600)


def publish(gateway, changes, transaction, expected, validate, *, archives=()):
    if not (changes or archives) or fingerprint(changes, archives) != expected:
        raise ValueError('Review the exact release first')
    transaction.mkdir(mode=0o700, exist_ok=False)
    row = dict(id=str(uuid.uuid4()), digest=expected, state='prepared', released=False)
    receipt = transaction/'receipt.json'

    def record(state):
        row['state'] = state
        atomic(receipt, canonical(row))

    for index, (path, (before, _)) in enumerate(changes.items()):
        if before is not None:
            atomic(transaction / str(index), before)
            if (transaction / str(index)).read_bytes() != before:
                raise ValueError('Backup verification failed')
    atomic(transaction/'paths.json', canonical([str(p) for p in changes]))
    if archives:
        atomic(transaction/'archives.json', canonical([[str(a), str(b), h] for a, b, h in archives]))
        for i, (src, dst, digest) in enumerate(archives):
            check_move(src, dst, digest)
            copy = transaction/f'archive-{i}'
            shutil.copytree(src, copy, symlinks=True)
            if package_hash(copy/'SKILL.md') != digest:
                raise ValueError('Archive backup verification failed')
    if not gateway.ready(True):
        record('busy')
        raise RuntimeError('Wait for the gateway to be idle')
    record('claiming')
    lease = gateway.lease(row['id'])
    if not lease:
        record('refused')
        raise RuntimeError('Maintenance lease unavailable')
    row['lease'] = lease
    written, moved = [], []
    try:
        record('claimed')
        if not gateway.ready(True):
            raise RuntimeError('Gateway became busy')
        record('stopping')
        gateway.stop()
        try:
            validate(False)
            record('publishing')
            for path, (before, after) in changes.items():
                replace(path, before, after)
                written.append(path)
            for src, dst, digest in archives:
                check_move(src, dst, digest)
                src.rename(dst)
                moved.append((src, dst, digest))
            validate(True)
            if not gateway.start():
                raise RuntimeError('Startup failed')
            validate(True)
            record('verified')
        except Exception:
            gateway.stop()
            for src, dst, digest in reversed(moved):
                check_move(dst, src, digest)
                dst.rename(src)
            for path in reversed(written):
                before, after = changes[path]
                replace(path, after, before)
            if not gateway.start():
                raise RuntimeError('Recovery requires the operator')
            record('rolled-back')
            raise
    except Exception:
        if row['state'] == 'claimed':
            record('busy')
        elif row['state'] != 'rolled-back':
            record('reconcile')
        raise
    finally:
        if row['state'] in ('verified', 'rolled-back', 'busy'):
            row['released'] = gateway.lease(row['id'], lease)
            record(row['state'])
    return row


def main():
    os.umask(0o077)
    cmd = argparse.ArgumentParser(description=__doc__)
    for k in ('policy', 'deployment', 'stage', 'sheet'):
        cmd.add_argument(k, type=Path)
    cmd.add_argument('manifest_digest')
    cmd.add_argument('--apply-reviewed-digest')
    args = cmd.parse_args()
    policy = json.loads(args.policy.read_bytes())
    if pwd.getpwuid(os.getuid()).pw_name != policy['reviewer']:
        raise PermissionError('Operator only')
    deployment = json.loads(args.deployment.read_bytes())
    changes = plan(policy, args.stage, deployment, args.sheet, args.manifest_digest)
    if not args.apply_reviewed_digest:
        print(json.dumps(dict(digest=fingerprint(changes), paths=[str(p) for p in changes])))
        return
    home = Path(policy['home'])
    if args.stage.resolve().is_relative_to(home.resolve()) or args.stage.resolve().stat().st_mode & 0o077:
        raise ValueError('Expected a private operator directory outside the conversation')
    if (Path(policy['store']) / 'unsettled').exists():
        raise ValueError('Reconcile the active operator change first')
    preserved = {p: sha((home / p).read_bytes()) for p in ['SOUL.md', *policy['preserve']]}
    if home/'config.yaml' not in changes:
        preserved['config.yaml'] = sha((home/'config.yaml').read_bytes())

    def validate(installed):
        verify(args.stage, home/'skills/agentx', args.manifest_digest, installed=installed)
        if (any(sha((home / p).read_bytes()) != digest for p, digest in preserved.items()) or
                any((p.read_bytes() if p.exists() else None) != pair[int(installed)] for p, pair in changes.items())):
            raise RuntimeError('Release or profile drift')

    print(json.dumps(publish(Gateway(policy), changes, args.stage/'transaction',
                             args.apply_reviewed_digest, validate)))


if __name__ == '__main__':
    main()
