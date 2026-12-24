"""Build from a trusted Git revision and stage sealed inputs in disposable storage."""
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import uuid

from ..common import digest, now, save, verify
from ..drill import restore_baselines
from ..hermes_profiles import scope
from .settings import DB_NAME, PORTS

HERE = Path(__file__).resolve().parent
PRODUCT = HERE.parents[3]
APPS = ('benchmark-runner', *reversed(PORTS))
STORES = ('mongo', 'qdrant')
INDEX = 'agents/main/agent/openclaw-agent.sqlite'


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def read(path):
    return json.loads(path.read_bytes())


def identity(value):
    require(str(uuid.UUID(value)) == value, 'Invalid dispatch or generation ID')
    return value


def run(args, work, timeout=270):
    with (work / 'commands.log').open('ab') as log:
        subprocess.run(args, cwd=work, timeout=timeout, stdout=log, stderr=log,
                       stdin=subprocess.DEVNULL, check=True)


def image_id(ref):
    require(re.fullmatch('sha256:[0-9a-f]{64}', ref), 'Expected a pinned local image')
    actual = subprocess.check_output(['docker', 'image', 'inspect', '--format', '{{.Id}}', ref],
                                     timeout=15, text=True).strip()
    require(actual == ref, 'Docker image mismatch')
    return ref


def build(state, revision):
    """Use only the product tree. Never send the instance or the replica to Docker."""
    require(re.fullmatch('[0-9a-f]{40}', revision), 'Use a full Git commit')
    images = {}
    with tempfile.TemporaryDirectory(dir=state) as temp:
        work = Path(temp)
        tree = work / 'product'
        tree.mkdir()
        archive = work / 'product.tar'
        run(['git', '-C', PRODUCT, 'archive', '--output', archive, revision], work)
        run(['tar', '-xf', archive, '-C', tree], work)
        for app in APPS:
            print('Building', app, flush=True)
            target = work / (app + '.id')
            try:
                run(['docker', 'build', '--pull=false', '--iidfile', target,
                     '--build-arg', 'AGENTX_BUILD_REVISION=' + revision,
                     '-f', tree / 'docker' / (app + '.Dockerfile'), tree], work, timeout=900)
            except Exception:
                shutil.copyfile(work / 'commands.log', state / 'failed-build.log')
                raise
            images[app] = image_id(target.read_text().strip())
    pin_images(state, revision, images, {app: revision for app in images})


def pin_images(state, revision, images, revisions):
    # Keep the last usable set addressable across dangling-image cleanup.
    require(set(images) == set(revisions) == set(APPS), 'Incomplete build')
    for app, ref in images.items():
        require(re.fullmatch('[0-9a-f]{40}', revisions[app]), 'Invalid image revision')
        run(['docker', 'tag', image_id(ref), f'agentx-standby/{app}:' + revisions[app]], state)
    save(state / 'images.json', dict(revision=revision, images=images, imageRevisions=revisions, builtAt=now()))


def pointer(root):
    """Only accept a completed replica with the matching native release."""
    latest = read(root / 'latest.private.json')
    gen = identity(latest['generation'])
    g = root / 'generations' / gen
    manifest = g / 'manifest.private.json'
    require(g.resolve() == g and not manifest.is_symlink()
            and digest(manifest) == latest['manifestSha256'], 'Replica pointer mismatch')
    meta = read(manifest)
    require(meta['generation'] == gen and meta['state'] == 'complete'
            and meta['completedAt'] == latest['completedAt'], 'Incomplete replica')
    proofs = root / 'source-releases'
    ack = read(proofs / (gen + '-core-release.private.json'))
    receipt = proofs / (gen + '-operator-terminal.private.json')
    terminal = read(receipt)
    require(terminal['contract'] == 'agentx.operator-heavy-work/v1'
            and terminal['state'] == ack['state'] == 'completed'
            and terminal['runtimeReleased'] is True and terminal['dispatchId'] == ack['operationId']
            and terminal['receiptRef'] == ack['receiptRef']
            and digest(receipt) == ack['receiptSha256'], 'Source release mismatch')
    age = (datetime.now(timezone.utc) - datetime.fromisoformat(meta['startedAt'])).total_seconds()
    return g, dict(latest, sourceRevision=meta['sourceRevisions']['agentx'], ageSeconds=int(age))


def inputs(config, state):
    g, info = pointer(Path(config['replica']).expanduser().resolve())
    built = read(state / 'images.json')
    images = {**built['images'], **config['stores']}
    require(set(built['images']) == set(APPS) and set(config['stores']) == set(STORES),
            'Incomplete image set')
    for ref in images.values():
        image_id(ref)
    for path in ('/usr/bin/node', '/usr/bin/bwrap', '/usr/bin/nsenter', '/usr/bin/setpriv'):
        require(Path(path).is_file(), 'Missing ' + path)
    require(shutil.disk_usage(state).free >= config['minimumFreeBytes'], 'Insufficient scratch space')
    info.update(revision=built['revision'], images=images, imageRevisions=built['imageRevisions'],
                isolated=True, promotion=False,
                fresh=0 <= info['ageSeconds'] <= config['staleAfterSeconds'])
    return g, info


def extract(archive, destination, work):
    destination.mkdir(mode=0o700, exist_ok=True)
    run(['bwrap', '--unshare-all', '--die-with-parent', '--ro-bind', '/usr', '/usr',
         '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
         '--symlink', 'usr/bin', '/bin', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
         '--ro-bind', archive, '/archive.gz', '--bind', destination, '/dest', '--chdir', '/dest',
         '--', '/usr/bin/tar', '--no-same-owner', '-xzf', '/archive.gz'], work)


def kit_files(archive, directory, kit):
    kit.mkdir()
    with tarfile.open(archive, 'r|gz') as ar:
        for member in ar:
            if member.isfile() and member.name.rpartition('/')[0] == directory.lstrip('/'):
                with (kit / Path(member.name).name).open('xb') as out:
                    shutil.copyfileobj(ar.extractfile(member), out)
    hashes = read(kit / 'profile.json')['hashes']
    require(len(hashes) == 2, 'Incomplete offline Hermes install')
    for file, checksum in hashes.items():
        require(Path(file).name == file and digest(kit / file) == checksum,
                'Offline dependency mismatch')
        extract(kit / file, kit.parent / 'deps', kit.parent)


def prepare(config, g, info, work):
    """Recover the three repositories, native runtimes and comparison evidence."""
    manifest = g / 'manifest.private.json'
    meta = verify(g)
    require(digest(manifest) == info['manifestSha256'], 'Replica changed')
    files = {item['file'] for item in meta['artifacts']}
    repos = ('agentx', 'agentx-home', 'hermes-source')
    required = {'recovery-config.private.json', 'restore-validation.private.json',
                'native-receipts.private.tar.gz', 'instance-private.tar.gz',
                'hermes-nestor.zip', 'hermes-default.zip', 'mongo.archive.gz',
                'qdrant-full-storage.snapshot'}
    require((required | {k + suffix for k in repos for suffix in
                         ('.bundle', '-installed.private.patch')}) <= files, 'Missing sealed input')
    saved = read(g / 'recovery-config.private.json')
    validation = read(g / 'restore-validation.private.json')
    require(validation['state'] == 'passed' and validation['nativeStoresRestored'] is True
            and saved['mongo']['database'] == DB_NAME, 'Incompatible source')
    if saved.get('openclaw'):
        require({'openclaw-portable.tar.gz', 'openclaw-runtime.tar.gz', 'openclaw-version.txt'} <= files,
                'Missing sealed legacy input')
    else:
        require_independent(saved, files, validation['counts'])
    restore_baselines(g / 'native-receipts.private.tar.gz', work)
    for key in repos:
        dest = work / key
        rev = meta['sourceRevisions'][key]
        require(re.fullmatch('[0-9a-f]{40}', rev), 'Invalid source revision')
        run(['git', 'clone', '-q', '--no-checkout', g / (key + '.bundle'), dest], work)
        run(['git', '-C', dest, 'checkout', '-q', '--detach', rev], work)
        patch = g / (key + '-installed.private.patch')
        if patch.stat().st_size:
            run(['git', '-C', dest, 'apply', patch], work)
    kit_files(g / 'instance-private.tar.gz', config['hermesKit'], work / 'kit')
    extra = legacy_adapter(g, saved, work) if saved.get('openclaw') else []
    run(['python3', '-IB', HERE / 'adapters.py', 'prepare', '--work', work / 'homes',
         '--source', work / 'hermes-source', '--generation', g,
         '--profile', work / 'kit/profile.json', '--install', work / 'deps', *extra], work, timeout=530)
    return validation['counts']


def require_independent(saved, files, counts):
    profiles = scope(saved)
    require(profiles and {'hermes-nestor', 'hermes-default'} <= set(profiles)
            and {'hermes-coverage.private.json', 'hermes-links.private.json'} <= files
            and all(name + '.zip' in files for name in profiles)
            and counts['hermesHomes'] == len(profiles)
            and counts['hermesProfiles'] == sum(1 + len(nested) for _, nested in profiles.values())
            and not counts['openclawDurableFiles'] and not any(n.startswith('openclaw-') for n in files),
            'Incomplete independent recovery coverage')


def legacy_adapter(g, saved, work):
    extract(g / 'openclaw-runtime.tar.gz', work / 'runtime', work)
    claw = work / 'runtime' / saved['openclaw']['packageRoot'].lstrip('/')
    target = work / 'oc' / INDEX
    target.parent.mkdir(parents=True)
    with tarfile.open(g / 'openclaw-portable.tar.gz', 'r|gz') as ar:
        for member in ar:
            if member.isfile() and member.name.endswith('/portable-source/' + INDEX):
                with target.open('xb') as out:
                    shutil.copyfileobj(ar.extractfile(member), out)
                break
    require(target.is_file(), 'OpenClaw session index absent')
    return ['--claw', claw, '--openclaw-home', work / 'oc']
