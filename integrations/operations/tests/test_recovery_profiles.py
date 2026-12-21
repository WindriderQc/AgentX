"""Offline profile, publication and safety checks with disposable files only."""
from contextlib import closing, redirect_stdout
import io
import json
from pathlib import Path
import shutil
import sqlite3
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import uuid
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from recovery_set import cli, hermes, hermes_profiles
from recovery_set.common import PrivateSnapshot, archive_paths, digest, now, save, seal
from recovery_set.drill import BASELINES, stage
from recovery_set.validate import validate_hermes


class ProfileRecoveryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home, self.pinned = self.root / 'personal', self.root / 'trusted'
        self.private = self.root / 'secret.env'
        self.private.write_text('SYNTHETIC=fixture')
        for path in ['venv/bin/python', 'workspace/hermes_cli/backup.py', 'revision']:
            target = self.pinned / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text('1' * 40)
        for parent in [self.home, self.home / 'profiles/secondary']:
            parent.mkdir(parents=True)
            for name in ['SOUL.md', 'config.yaml', 'auth.json', 'cron/jobs.json', 'memories/fixture.md']:
                save(parent / name, {})
            with closing(sqlite3.connect(parent / 'state.db')) as db:
                db.execute('CREATE TABLE sample (id INTEGER PRIMARY KEY)')
                db.execute('INSERT INTO sample VALUES (1)')
                db.commit()
        (self.home / '.env').symlink_to(self.private)
        self.profiles = [{'id': 'fixture', 'home': str(self.home), 'nestedProfiles': ['secondary']}]
        self.config = dict(version=1, root=str(self.root / 'private'), hermesRuntimeRoot=str(self.pinned),
                           hermes=self.profiles, privatePaths=[str(self.private), str(self.pinned)])
        self.artifacts = self.root / 'artifacts'
        self.artifacts.mkdir()
        self.archive = self.artifacts / 'fixture.zip'

    def prepare(self, omit=None, extra=None):
        data = hermes_profiles.inventory(self.config)
        save(self.artifacts / 'hermes-coverage.private.json', data)
        save(self.artifacts / 'hermes-links.private.json',
             {'fixture': [{'path': '.env', 'target': str(self.private)}]})
        archive_paths(self.artifacts / 'instance-private.tar.gz', self.config['privatePaths'])
        with zipfile.ZipFile(self.archive, 'w') as archive:
            for name in data['profiles']['fixture']['files']:
                if name != omit:
                    archive.write(self.home / name, name)
            if extra:
                archive.writestr(extra, b'sidecar')

    def verify(self):
        return hermes_profiles.verify_coverage(self.config, self.artifacts, self.pinned)

    def test_preflight_is_read_only_and_outputs_no_names_paths_or_secrets(self):
        config = self.root / 'profile.json'
        save(config, self.config)
        with patch.object(hermes_profiles.os, 'access', return_value=True), patch.object(cli, 'capture') as capture:
            with redirect_stdout(io.StringIO()) as output:
                self.assertEqual(cli.main(['inspect', '--config', str(config)]), 0)
        capture.assert_not_called()
        self.assertFalse(Path(self.config['root']).exists())
        self.assertNotIn('fixture', output.getvalue())
        self.assertNotIn(str(self.home), output.getvalue())
        self.assertEqual(json.loads(output.getvalue())['hermesProfiles'], 2)

    def test_private_atomic_replacement_keeps_original_inventory_version(self):
        state = self.root / 'state.json'
        save(state, {'revision': 1})
        self.config['privatePaths'].append(str(state))
        self.prepare()
        with PrivateSnapshot() as snapshot:
            data = hermes_profiles.inventory(self.config, private_digest=snapshot.fingerprint)
            self.assertEqual(data, hermes_profiles.inventory(self.config))
            save(state, {'revision': 2, 'payload': 'changed length'})
            archive_paths(self.artifacts / 'instance-private.tar.gz', self.config['privatePaths'],
                          snapshot=snapshot)
        self.assertTrue(all(f.closed for f in snapshot.files.values()))
        self.verify()
        with tarfile.open(self.artifacts / 'instance-private.tar.gz') as archive:
            self.assertEqual(json.load(archive.extractfile(str(state).lstrip('/'))), {'revision': 1})
        self.assertEqual(json.loads(state.read_bytes())['revision'], 2)

    def test_private_in_place_change_still_blocks_verification(self):
        self.prepare()
        with PrivateSnapshot() as snapshot:
            hermes_profiles.inventory(self.config, private_digest=snapshot.fingerprint)
            self.private.write_text('changed')
            archive_paths(self.artifacts / 'instance-private.tar.gz', self.config['privatePaths'],
                          snapshot=snapshot)
        with self.assertRaisesRegex(ValueError, 'changed during capture'):
            self.verify()

    def test_private_snapshot_never_follows_substituted_link(self):
        with PrivateSnapshot() as snapshot, self.assertRaises(OSError):
            snapshot.fingerprint(self.home / '.env')

    def test_relocation_requires_no_homes_or_external_credentials(self):
        self.prepare()
        shutil.rmtree(self.home)
        self.private.unlink()
        result = self.verify()
        self.assertEqual((result['hermesHomes'], result['hermesProfiles'], result['hermesCredentialLinks']), (1, 2, 1))

        def run(command, log, env):
            self.assertEqual(env, {})
            self.assertEqual(command[0], '/usr/bin/bwrap')
            self.assertIn('--unshare-all', command)
            self.assertNotIn('--share-net', command)
            self.assertIn('--clearenv', command)
            self.assertNotIn(str(self.home), command)
            self.assertNotIn(str(self.private), command)
            self.assertEqual(command[-2:], ['import', '/native.zip'])
            target = Path(command[command.index('--bind') + 1])
            self.assertFalse(any(target.iterdir()))
            with zipfile.ZipFile(self.archive) as archive:
                archive.extractall(target)

        with patch('recovery_set.validate.run', side_effect=run):
            counts = validate_hermes(self.profiles, self.root, self.artifacts, self.pinned)
        self.assertEqual(counts, {'hermesFiles': 12, 'hermesSQLite': 2})

    def test_drill_stages_independent_evidence_and_rejects_narrower_scope(self):
        self.prepare()
        config = dict(self.config, mongo=dict(database='test', consistencyCollections=['critical']))
        save(self.artifacts / 'recovery-config.private.json', config)
        save(self.artifacts / 'restore-validation.private.json',
             dict(state='passed', nativeStoresRestored=True, counts=self.verify()))
        save(self.artifacts / 'mongo.archive.gz', {'critical': []})
        save(self.artifacts / 'qdrant-full-storage.snapshot', {})
        with tarfile.open(self.artifacts / 'native-receipts.private.tar.gz', 'w:gz') as logs:
            logs.add(self.artifacts / 'mongo.archive.gz', arcname=BASELINES[0])
            logs.add(self.artifacts / 'qdrant-full-storage.snapshot', arcname=BASELINES[1])
        seal(self.artifacts, {'generation': self.artifacts.name})
        expected = digest(self.artifacts / 'manifest.private.json')
        shutil.rmtree(self.home)
        self.private.unlink()
        work = self.root / 'drill'
        work.mkdir()
        target, legacy, previous, _ = stage(config, self.artifacts, expected, work)
        self.assertIsNone(legacy)
        self.assertFalse((work / 'portable-source').exists())
        self.assertEqual(hermes_profiles.verify_coverage(config, target, self.pinned), previous)
        other = self.root / 'other'
        other.mkdir()
        config['hermes'] = [dict(self.profiles[0], nestedProfiles=[])]
        with self.assertRaisesRegex(ValueError, 'scope'):
            stage(config, self.artifacts, expected, other)

    def test_detects_sqlite_row_loss_after_a_valid_import(self):
        self.prepare()

        def import_with_loss(command, log, env):
            target = Path(command[command.index('--bind') + 1])
            with zipfile.ZipFile(self.archive) as archive:
                archive.extractall(target)
            with closing(sqlite3.connect(target / 'state.db')) as db:
                db.execute('DELETE FROM sample')
                db.commit()

        with patch('recovery_set.validate.run', side_effect=import_with_loss), self.assertRaisesRegex(
                RuntimeError, 'contents differ'):
            validate_hermes(self.profiles, self.root, self.artifacts, self.pinned)

    def test_native_backup_uses_no_global_launcher(self):
        self.prepare()
        with patch('recovery_set.hermes.run') as run:
            hermes.create_backup(self.profiles[0], self.root, self.artifacts, self.pinned)
        command = run.call_args.args[0]
        self.assertEqual(run.call_args.kwargs['env'], {})
        self.assertIn(str(self.home), command)
        self.assertNotIn(str(self.private), command)
        self.assertNotIn('--share-net', command)
        self.assertEqual(command[-2:], ['backup', '/out/fixture.zip'])

    def test_rejects_unmapped_or_changed_external_secret(self):
        config = dict(self.config, privatePaths=[str(self.pinned)])
        with self.assertRaisesRegex(ValueError, 'explicit'):
            hermes_profiles.inventory(config)
        self.prepare()
        self.private.write_text('changed')
        archive_paths(self.artifacts / 'instance-private.tar.gz', self.config['privatePaths'])
        with self.assertRaisesRegex(ValueError, 'changed'):
            self.verify()
        self.prepare()
        save(self.artifacts / 'hermes-links.private.json', {'fixture': []})
        with self.assertRaisesRegex(ValueError, 'credential'):
            self.verify()

    def test_rejects_gaps_in_identity_or_durable_state(self):
        for name in ['profiles/secondary/state.db', 'memories/fixture.md', 'cron/jobs.json', 'auth.json']:
            with self.subTest(name=name):
                self.prepare(omit=name)
                with self.assertRaisesRegex(ValueError, 'omitted'):
                    self.verify()
        self.prepare(extra='state.db-wal')
        with self.assertRaisesRegex(ValueError, 'member'):
            self.verify()
        (self.home / 'state.db').write_text('invalid')
        self.prepare()
        with self.assertRaisesRegex(ValueError, 'SQLite'):
            self.verify()

    def test_rejects_invalid_scope_before_capture(self):
        first = self.profiles[0]
        nested = {'id': 'secondary', 'home': str(self.home / 'profiles/secondary')}
        for delta in [dict(hermes=[]), dict(hermes=[first, nested]), dict(hermes=[dict(first, id='../bad')]),
                      dict(hermes=[dict(first, nestedProfiles=[])]), dict(hermes=[dict(first, command=['unexpected'])]),
                      dict(openclaw={'command': ['unexpected']}), dict(consistencyFiles=['/old/.openclaw/config'])]:
            with self.subTest(delta=delta), self.assertRaises(ValueError):
                hermes_profiles.inventory(dict(self.config, **delta))

    def test_manual_refresh_preserves_identity_and_unknown_fence(self):
        request = str(uuid.uuid4())
        config = self.root / 'config.json'
        root = Path(self.config['root'])
        save(config, self.config)
        save(root / 'latest.private.json', {'completedAt': now()})
        args = ['capture', '--request-id', request, '--config', str(config)]
        with patch.object(cli, 'capture', return_value={'artifacts': []}) as capture, redirect_stdout(io.StringIO()):
            self.assertEqual(cli.main(args), 0)
            capture.assert_not_called()
            self.assertEqual(cli.main(args + ['--force-capture']), 0)
            capture.assert_called_once_with(self.config, request)
            self.assertEqual(cli.main(args + ['--force-capture']), 3)
            self.assertEqual(capture.call_count, 1)
