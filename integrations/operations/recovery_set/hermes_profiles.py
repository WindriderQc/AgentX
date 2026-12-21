"""Validate the declared Hermes homes and their private recovery dependencies."""
import hashlib
import json
import os
from pathlib import Path
import re
import tarfile
import tempfile
import zipfile

from .common import digest


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def scope(config):
    """Preserve explicit opt-in and support older, command-based generations."""
    if 'hermesRuntimeRoot' not in config:
        return None
    require(not config.get('openclaw') and not any(
        '.openclaw' in Path(path).parts for key in ('privatePaths', 'consistencyFiles', 'consistencyTrees')
        for path in config.get(key, [])), 'Independent recovery cannot require OpenClaw')
    roots, ids = set(), {}
    for runtime in config['hermes']:
        name, root = runtime['id'], Path(runtime['home'])
        nested = runtime.get('nestedProfiles', [])
        require(isinstance(nested, list) and 'command' not in runtime and all(
            re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}', key) for key in [name, *nested]),
            'Invalid Hermes recovery identity')
        require(root.is_absolute() and '..' not in root.parts and name not in ids
                and len(set(nested)) == len(nested)
                and not any(root.is_relative_to(p) or p.is_relative_to(root) for p in roots),
                'Duplicate or overlapping Hermes recovery scope')
        roots.add(root)
        ids[name] = (str(root), sorted(nested))
    require(ids, 'Missing Hermes recovery profiles')
    return ids


def pinned_runtime(config):
    root = Path(config['hermesRuntimeRoot'])
    require(root.is_absolute() and root.resolve() == root and root.is_dir()
            and (root / 'venv/bin/python').is_file()
            and (root / 'venv/bin/python').resolve().is_relative_to(root)
            and (root / 'workspace/hermes_cli/backup.py').is_file()
            and re.fullmatch('[a-f0-9]{40}', (root / 'revision').read_text().strip()),
            'Missing pinned Hermes backup runtime')
    return root


def sandbox(root, operation, home, archive):
    """Run the installed native implementation without invoking an installer."""
    home, archive = Path(home), Path(archive)
    require(home.resolve() == home and home.is_dir() and archive.is_absolute(),
            'Use physical profile and absolute archive paths')
    cmd = ['/usr/bin/bwrap', '--unshare-all', '--new-session', '--die-with-parent',
           '--cap-drop', 'ALL', '--clearenv', '--ro-bind', '/usr', '/usr',
           '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
           '--symlink', 'usr/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc',
           '--tmpfs', '/tmp', '--dir', '/tmp/operator', '--chdir', '/tmp',
           '--ro-bind', str(root), '/opt/hermes',
           '--ro-bind', str(Path(__file__).with_name('native_hermes.py').resolve()), '/operation.py']
    if operation == 'backup':
        # SQLite backup and the native backup lock need the actual source home.
        # Preserve its path for native diagnostics and heartbeat reconciliation.
        inside, target = str(home), '/out/' + archive.name
        cmd += ['--bind', str(archive.parent), '/out']
    else:
        require(operation == 'import' and not any(home.iterdir()), 'Expected a fresh private import home')
        inside, target = '/tmp/profile', '/native.zip'
        cmd += ['--ro-bind', str(archive), target]
    return cmd + ['--bind', str(home), inside, '--setenv', 'HERMES_HOME', inside,
                  '--setenv', 'HOME', '/tmp/operator', '--setenv', 'PATH', '/usr/bin:/bin',
                  '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'HERMES_DISABLE_LAZY_INSTALLS', '1',
                  '--', '/opt/hermes/venv/bin/python', '-IB', '/operation.py', operation, target]


def profile_paths(runtime):
    return [Path('.')] + [Path('profiles') / name for name in runtime.get('nestedProfiles', [])]


def inventory(config, *, private_digest=digest):
    """Fail before capture when a required home, memory or external key is absent."""
    scope(config)
    root = pinned_runtime(config)
    private = {Path(path) for path in config['privatePaths']}
    require(len(private) == len(config['privatePaths']), 'Duplicate private recovery source')
    require(root in private, 'Archive the pinned native runtime for recovery')
    require(all(p.is_absolute() and '..' not in p.parts and (p.exists() or p.is_symlink())
                for p in private), 'Missing private recovery dependency')
    files = {str(p): private_digest(p) for p in private if p.is_file() and not p.is_symlink()}
    files.update({str(p): digest(p) for p in (root / 'revision', root / 'workspace/hermes_cli/backup.py')})
    profiles = {}
    for runtime in config['hermes']:
        home, label = Path(runtime['home']), runtime['id']
        entries, links = {}, {}
        actual = {p.name for p in (home / 'profiles').glob('*')
                  if p.is_dir() and not p.is_symlink() and (p / 'config.yaml').is_file()}
        require(actual == set(runtime.get('nestedProfiles', [])), 'Incomplete nested Hermes profile scope')
        for prefix in profile_paths(runtime):
            profile = home / prefix
            require(profile.resolve() == profile and profile.is_dir(), 'Invalid Hermes recovery home')
            sources = {profile / name for name in ('config.yaml', 'SOUL.md', 'state.db')}
            for folder in (profile, profile / 'cron', profile / 'gateway'):
                sources.update(folder.glob('*.db'))
            for name in ['.env', 'auth.json', 'cron/jobs.json', 'vault.key', 'vault.json.enc']:
                path = profile / name
                if path.exists() or path.is_symlink():
                    sources.add(path)
            sources.update(p for p in (profile / 'memories').rglob('*') if p.is_file())
            for p in sorted(sources):
                key = str(p.relative_to(home))
                require(p.is_file(), 'Missing durable Hermes profile file')
                if p.is_symlink():
                    target = p.resolve(strict=True)
                    require(key.endswith(('.env', 'auth.json')) and str(target) in files,
                            'Hermes link requires an explicit private recovery target')
                    links[key] = dict(target=os.readlink(p), source=str(target))
                else:
                    require(p.resolve() == p, 'Indirect Hermes recovery source')
                    # SQLite belongs to the native online backup, not a raw byte copy.
                    entries[key] = 'sqlite' if p.suffix == '.db' else digest(p)
        profiles[label] = dict(files=entries, links=links)
    return dict(revision=(root / 'revision').read_text().strip(), profiles=profiles, private=files)


def verify_private(archive, expected):
    """Restore required private files under anonymous names without materializing links."""
    wanted = {name.lstrip('/'): value for name, value in expected.items()}
    found = set()
    with tarfile.open(archive, 'r|gz') as source:
        for member in source:
            if member.name not in wanted:
                continue
            require(member.isfile() and member.name not in found, 'Invalid private member')
            with source.extractfile(member) as data, tempfile.TemporaryFile() as restored:
                for chunk in iter(lambda: data.read(1024 * 1024), b''):
                    restored.write(chunk)
                restored.seek(0)
                require(hashlib.file_digest(restored, 'sha256').hexdigest() == wanted[member.name],
                        'Private recovery file changed during capture')
            found.add(member.name)
    require(found == set(wanted), 'Required private recovery file is absent')
    return len(found)


def verify_profile(archive, coverage, runtime, links, private):
    """Tie each native archive and external credential to the declared source."""
    files = coverage['files']
    with zipfile.ZipFile(archive) as z:
        names = z.namelist()
        require(len(set(names)) == len(names) and all(not Path(n).is_absolute()
                and '..' not in Path(n).parts and not n.endswith(('.db-wal', '.db-shm', '.db-journal'))
                for n in names), 'Invalid Hermes archive member')
        for prefix in profile_paths(runtime):
            for name in ['config.yaml', 'SOUL.md', 'state.db']:
                require(str(prefix / name) in files, 'Missing required Hermes recovery evidence')
        require(set(files) <= set(names), 'Native backup omitted durable profile data')
        for name, checksum in files.items():
            if checksum == 'sqlite':
                with z.open(name) as stream:
                    require(stream.read(16) == b'SQLite format 3\0', 'Invalid SQLite archive member')
            else:
                require(hashlib.sha256(z.read(name)).hexdigest() == checksum,
                        'Hermes source changed during capture')
    for relative, link in coverage['links'].items():
        require(link['source'] in private and {'path': relative, 'target': link['target']} in links
                and relative not in names, 'Unrecoverable external Hermes credential')


def counts(config, data):
    return dict(hermesHomes=len(config['hermes']),
                hermesProfiles=sum(len(profile_paths(item)) for item in config['hermes']),
                hermesCredentialLinks=sum(len(value['links']) for value in data['profiles'].values()),
                privateFiles=len(data['private']))


def inspect(config):
    """Read-only source and dependency preflight. No backup, admission or publication."""
    require(scope(config), 'Expected independent Hermes recovery')
    require(os.access('/usr/bin/bwrap', os.X_OK), 'Missing native sandbox')
    require(all(Path(p).is_file() for p in config.get('consistencyFiles', []))
            and all(Path(p).is_dir() for p in config.get('consistencyTrees', [])),
            'Missing consistency inputs')
    if config.get('restoreReadme'):
        require(Path(config['restoreReadme']).is_file(), 'Missing recovery guide')
    data = inventory(config)
    return dict(state='configured', revision=data['revision'], **counts(config, data))


def verify_coverage(config, artifacts, pinned):
    """Compare against the sealed source inventory. A drill needs no live homes."""
    data = json.loads((artifacts / 'hermes-coverage.private.json').read_bytes())
    links = json.loads((artifacts / 'hermes-links.private.json').read_bytes())
    require(data['revision'] == (pinned / 'revision').read_text().strip(),
            'Recovery requires the captured native revision')
    require(set(data['profiles']) == set(scope(config)) == set(links), 'Hermes recovery scope mismatch')
    verify_private(artifacts / 'instance-private.tar.gz', data['private'])
    for runtime in config['hermes']:
        label = runtime['id']
        verify_profile(artifacts / (label + '.zip'), data['profiles'][label], runtime, links[label], data['private'])
    return counts(config, data)
