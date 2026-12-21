"""Rehearse a sealed generation under an already admitted operator request.

Run with python3 -m recovery_set.drill in integrations/operations. Use a
trusted local --config for commands and images, a manifest hash from the
original release, and a fresh private --work path ending in the request UUID.
No native capture, queue replay or application service activation is performed.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import tarfile
import uuid

from .hermes_profiles import scope
from .common import digest, now, save, verify
from .queue import Uncertain
from .validate import validate


BASELINES = ('shared-before.private.ejson', 'qdrant-points-before.private.json')


def restore_baselines(archive, work):
    """Read only the original comparison inputs; never extract arbitrary paths."""
    found = set()
    with tarfile.open(archive, 'r:gz') as receipts:
        for member in receipts:
            if member.name not in BASELINES:
                continue
            if not member.isfile() or member.name in found:
                raise ValueError('Invalid original recovery comparison evidence')
            with receipts.extractfile(member) as source, (work / member.name).open('xb') as target:
                shutil.copyfileobj(source, target)
            found.add(member.name)
    if found != set(BASELINES):
        raise ValueError('Missing original recovery comparison evidence')


def stage(config, generation, expected, work):
    path = generation / 'manifest.private.json'
    if path.is_symlink() or digest(path) != expected:
        raise ValueError('Recovery manifest fingerprint mismatch')
    manifest = verify(generation)
    if manifest['generation'] != generation.name or digest(path) != expected:
        raise ValueError('Generation identity mismatch')
    hashes = {item['file']: item['sha256'] for item in manifest['artifacts']}
    artifacts = work / 'artifacts'
    artifacts.mkdir(mode=0o700)

    def copy(name):
        if name not in hashes:
            raise ValueError('Required recovery artifact is not sealed')
        source = generation / name
        target = artifacts / name
        with source.open('rb') as src, target.open('xb') as dst:
            shutil.copyfileobj(src, dst, length=1024 * 1024)
        target.chmod(0o600)
        if digest(target) != hashes[name]:
            raise ValueError('Recovery artifact changed during staging')
        return target

    # Commands, images and validation coverage must come from the trusted
    # installation. The archived config supplies only the old path and scope.
    saved = json.loads(copy('recovery-config.private.json').read_text())

    def profiles(settings):
        names = [runtime['id'] for runtime in settings.get('hermes', [])]
        if len(set(names)) != len(names) or any(not n or Path(n).name != n or n in ('.', '..') for n in names):
            raise ValueError('Invalid Hermes profile identity')
        return sorted(names)

    if saved.get('version') != 1 or config.get('version') != 1:
        raise ValueError('Unsupported recovery configuration')
    if (profiles(saved) != profiles(config) or scope(saved) != scope(config)
            or bool(saved.get('openclaw')) != bool(config.get('openclaw'))):
        raise ValueError('Native recovery profiles differ from the requested scope')
    if (saved['mongo']['database'] != config['mongo']['database'] or
            sorted(saved['mongo']['consistencyCollections']) != sorted(config['mongo']['consistencyCollections'])):
        raise ValueError('Mongo recovery scope differs from local configuration')
    previous = json.loads(copy('restore-validation.private.json').read_text())
    if previous['state'] != 'passed' or previous['nativeStoresRestored'] is not True:
        raise ValueError('The source generation lacks a successful initial restoration')
    restore_baselines(copy('native-receipts.private.tar.gz'), work)
    if sorted(json.loads((work / BASELINES[0]).read_text())) != sorted(config['mongo']['consistencyCollections']):
        raise ValueError('Incomplete Mongo comparison input')
    for name in profiles(config):
        copy(name + '.zip')
    if scope(config):
        if any(name.startswith('openclaw-') for name in hashes):
            raise ValueError('Unexpected legacy archive in independent generation')
        for name in ('hermes-coverage.private.json', 'hermes-links.private.json', 'instance-private.tar.gz'):
            copy(name)
    original_stage = None
    if config.get('openclaw'):
        root = Path(saved['root'])
        if not root.is_absolute() or '..' in root.parts:
            raise ValueError('Invalid original staging root')
        original_stage = root / 'runs' / generation.name / 'portable-source'
        # Only the isolated command reads this empty file. Never activate
        # recovered credentials or load the original user's live profile.
        save(work / 'portable-source' / 'openclaw.json', {})
        copy('openclaw-portable.tar.gz')
        copy('openclaw-inventory.private.json')
    copy('mongo.archive.gz')
    copy('qdrant-full-storage.snapshot')
    return artifacts, original_stage, previous['counts'], len(hashes)


def rehearse(config, generation, expected, work):
    if not generation.is_absolute() or generation.is_symlink() or not work.is_absolute():
        raise ValueError('Absolute recovery paths required')
    generation = generation.resolve(strict=True)
    work = work.parent.resolve(strict=True) / work.name
    if work.is_relative_to(generation) or work == generation or ',' in str(work):
        raise ValueError('Work must be an independent private directory')
    for name in (generation.name, work.name):
        if str(uuid.UUID(name)) != name:
            raise ValueError('An exact UUID is required')
    if work.name == generation.name:
        raise ValueError('A drill needs its own identity')
    work.mkdir(mode=0o700)
    receipt = work / 'drill.private.json'
    result = {'requestId': work.name, 'generation': generation.name, 'manifestSha256': expected,
              'state': 'running', 'startedAt': now(), 'verified': False}
    save(receipt, result)
    try:
        artifacts, original, previous, files = stage(config, generation, expected, work)
        result['artifactsVerified'] = files
        validate(config, work, artifacts, original_stage=original)
        current = json.loads((artifacts / 'restore-validation.private.json').read_text())
        counts = current['counts']
        if any(counts[k] != previous[k] for k in ('hermesFiles', 'hermesSQLite', 'mongoCriticalCollections',
                                                   'qdrantCollections', 'qdrantPoints')):
            raise RuntimeError('Rehearsal counts diverged from original restoration')
        if scope(config) and counts != previous:
            raise RuntimeError('Independent rehearsal coverage changed')
        if counts['openclawDurableFiles'] < previous['openclawDurableFiles']:
            raise RuntimeError('OpenClaw durable coverage decreased')
        if digest(generation / 'manifest.private.json') != expected:
            raise RuntimeError('Source manifest changed during rehearsal')
        result.update(current, verified=True)
    except Uncertain:
        result.update(state='unknown', finishedAt=now())
        save(receipt, result)
        raise
    except Exception as error:
        result.update(state='failed', code=type(error).__name__, finishedAt=now())
        save(receipt, result)
        raise
    # The validator has accounted for both database containers. Retain only
    # operator evidence, never discard the work of an unresolved request.
    for name in ('restore-check', 'artifacts', 'portable-source'):
        directory = work / name
        if directory.exists():
            shutil.rmtree(directory)
    result['finishedAt'] = now()
    save(receipt, result)
    return result


def main(argv=None):
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True, type=Path)
    parser.add_argument('--generation', required=True, type=Path)
    parser.add_argument('--manifest-sha256', required=True)
    parser.add_argument('--work', required=True, type=Path)
    args = parser.parse_args(argv)
    try:
        result = rehearse(json.loads(args.config.read_text()), args.generation, args.manifest_sha256, args.work)
    except (Uncertain, FileExistsError):
        print(json.dumps({'state': 'unknown', 'verified': False, 'code': 'RECONCILE_ORIGINAL_REQUEST'}))
        return 3
    except Exception as error:
        print(json.dumps({'state': 'failed', 'verified': False, 'code': type(error).__name__}))
        return 1
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
