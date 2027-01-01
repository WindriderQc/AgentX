"""Import a local browser draft as an unapproved, single-file proposal."""
import argparse
import json
import os
from pathlib import Path
import pwd
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from profile_changes.review import MAX_FILE, Store, identity, locate, sha


def submit(store, draft):
    mode = draft['mode']
    required = {'id', 'mode', 'profile', 'target', 'before', 'reason', 'change' if mode == 'edit' else 'restore'}
    if (set(draft) != required or mode not in ('edit', 'restore') or
            draft['profile'] != store.profile or not draft['target'].startswith('skills/') or
            not draft['target'].endswith('/SKILL.md')):
        raise ValueError('Unsupported skill request')
    key = identity(draft['id'])
    with store.lock():
        if mode == 'restore':
            old = store.read(identity(draft['restore']))
            p = old['proposal']
            if (old['state'] != 'applied' or not old.get('verified') or not old.get('released') or
                    p['target'] != draft['target'] or p['after'] != draft['before']):
                raise ValueError('Stale or unverified restoration')
            backup = store.root / (old['id'] + '.before')
            if backup.is_symlink() or backup.stat().st_size > MAX_FILE:
                raise ValueError('Invalid backup')
            change = backup.read_bytes()
            if sha(change) != p['before']:
                raise ValueError('Backup mismatch')
            candidate = change.decode()
        else:
            candidate = draft['change']
        if (store.root / (key + '.json')).exists():
            row = store.read(key)
            if row['proposal']['before'] != draft['before']:
                raise ValueError('Conflicting request')
        elif sha(locate(store.cfg, draft['target'])[0].read_bytes()) != draft['before']:
            raise ValueError('Reload the skill before reviewing this draft')
        row = store.propose(key, draft['target'], candidate, draft['reason'])
        if row['proposal']['before'] != draft['before']:
            raise ValueError('Profile changed during import. Discard the proposal.')
        return store.summary(row)


if __name__ == '__main__':
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('policy', type=Path)
    cli.add_argument('draft', type=Path)
    args = cli.parse_args()
    policy = json.loads(args.policy.read_bytes())
    if pwd.getpwuid(os.getuid()).pw_name != policy['reviewer']:
        raise PermissionError('Independent operator required')
    if args.draft.is_symlink() or not args.draft.is_file() or args.draft.stat().st_size > 800 * 1024:
        raise ValueError('Expected one bounded local draft')
    print(json.dumps(submit(Store(policy), json.loads(args.draft.read_bytes()))))
