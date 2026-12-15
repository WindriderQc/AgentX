"""Synthetic offline rehearsal. No native executable or live service is used."""
from contextlib import ExitStack
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import uuid
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from recovery_set.common import digest, save, seal, verify
from recovery_set.drill import BASELINES, rehearse
from recovery_set.queue import Uncertain


class DrillTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.work = self.root / str(uuid.uuid4())
        self.generation = self.root / 'generations' / str(uuid.uuid4())
        self.config = {'version': 1, 'root': '/original/offline/private',
                       'mongo': {'container': 'mongo-local', 'database': 'data', 'consistencyCollections': ['profile']},
                       'qdrant': {'container': 'q-local', 'clientContainer': 'node-local'},
                       'hermes': [{'id': 'fixture', 'command': ['hermes-local']}],
                       'openclaw': {'command': ['openclaw-local']}}
        g = self.generation
        save(g / 'recovery-config.private.json', dict(self.config, openclaw={'command': ['do-not-run']}))
        self.records = {'profile': [{'_id': 'v1'}]}
        self.points = {'docs': {'points': 2, 'sha256': 'fixture-digest'}}
        self.counts = {'hermesFiles': 1, 'hermesSQLite': 0, 'openclawDurableFiles': 1,
                       'mongoCriticalCollections': 1, 'qdrantCollections': 1, 'qdrantPoints': 2}
        save(g / 'restore-validation.private.json',
             {'state': 'passed', 'nativeStoresRestored': True, 'counts': self.counts})
        save(g / 'mongo.archive.gz', self.records)
        save(g / 'qdrant-full-storage.snapshot', self.points)
        save(g / 'openclaw-portable.tar.gz', {})
        save(g / 'openclaw-inventory.private.json', {
            'files': [{'path': 'workspace/USER.md', 'sha256': digest(g / 'openclaw-portable.tar.gz'), 'sqlite': False}]})
        with zipfile.ZipFile(g / 'fixture.zip', 'w') as archive:
            archive.writestr('SOUL.md', 'test')
        with tarfile.open(g / 'native-receipts.private.tar.gz', 'w:gz') as archive:
            archive.add(g / 'mongo.archive.gz', arcname=BASELINES[0])
            archive.add(g / 'qdrant-full-storage.snapshot', arcname=BASELINES[1])
        self.seal()
        self.commands = []
        self.mounted = []
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch('recovery_set.validate.json_command', return_value=[{'Image': 'fake-image'}]))
        stack.enter_context(patch('recovery_set.validate.run', side_effect=self.native))
        stack.enter_context(patch('recovery_set.validate.subprocess.run', side_effect=self.docker))

    def seal(self):
        seal(self.generation, {'generation': self.generation.name})
        self.expected = digest(self.generation / 'manifest.private.json')

    def run_drill(self):
        return rehearse(self.config, self.generation, self.expected, self.work)

    def docker(self, command, **kwargs):
        self.commands.append(command)
        self.assertEqual(command[0], 'docker')
        if command[1] == 'inspect':
            return subprocess.CompletedProcess(command, 1)
        if command[1] == 'create':
            self.assertIn('--network', command)
            self.assertIn('none', command)
            mount = command[command.index('--mount') + 1]
            self.assertTrue(mount.startswith('type=bind,src=' + str(self.work / 'artifacts') + '/'))
            self.assertTrue(mount.endswith(',readonly'))
            self.mounted.append(mount)
        return subprocess.CompletedProcess(command, 0, 'synthetic')

    def native(self, command, log, output=None, env=None):
        self.commands.append(command)
        if command[0] == 'hermes-local':
            (Path(env['HERMES_HOME']) / 'SOUL.md').write_text('test')
        elif command[0] == 'openclaw-local':
            self.assertTrue(Path(env['OPENCLAW_CONFIG_PATH']).is_relative_to(self.work))
            target = Path(command[command.index('--target') + 1])
            profile = target / self.config['root'].lstrip('/') / 'runs' / self.generation.name / 'portable-source'
            save(profile / 'openclaw.json', {})
            save(profile / 'workspace/USER.md', {})
            save(output, {'ok': True, 'entryCount': 2})
        elif command[0] == 'docker':
            if 'mongorestore' in command:
                self.assertIn('--stopOnError', command)
            if output:
                save(output, {'mongo-restored.private.ejson': self.records, 'mongo-inventory.private.json':
                     {'collections': 5, 'documents': 22}, 'qdrant-restored.private.json': self.points}[output.name])
        else:
            self.fail('Untrusted command was executed')

    def test_restore_relocated_generation_preserves_seal_and_checks_every_store(self):
        before = {p.name: digest(p) for p in self.generation.iterdir()}
        proof = self.run_drill()
        self.assertTrue(proof['verified'])
        self.assertEqual(proof['counts'], dict(self.counts, mongoCriticalDocuments=1, mongoRestoredCollections=5,
                                               mongoEstimatedDocuments=22, openclawNativeEntries=2))
        self.assertEqual(len(self.mounted), 2)
        self.assertFalse((self.work / 'artifacts').exists())
        self.assertFalse((self.work / 'restore-check').exists())
        self.assertEqual(before, {p.name: digest(p) for p in self.generation.iterdir()})
        verify(self.generation)
        with self.assertRaises(FileExistsError):
            self.run_drill()
        self.assertEqual(len(self.mounted), 2)

    def test_decline_tampered_artifact_before_native_commands(self):
        (self.generation / 'mongo.archive.gz').write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'integrity'):
            self.run_drill()
        self.assertFalse(self.commands)

    def test_refuse_work_anywhere_in_source_generation(self):
        self.work = self.generation / self.work.name
        with self.assertRaises(ValueError):
            self.run_drill()
        self.assertFalse(self.work.exists())

    def test_do_not_reduce_scope_based_on_local_configuration(self):
        self.config.pop('hermes')
        with self.assertRaisesRegex(ValueError, 'profiles'):
            self.run_drill()
        self.assertFalse(self.commands)

    def test_reject_missing_evidence_before_native_commands(self):
        with tarfile.open(self.generation / 'native-receipts.private.tar.gz', 'w:gz'):
            pass
        self.seal()
        with self.assertRaisesRegex(ValueError, 'Missing original'):
            self.run_drill()
        self.assertFalse(self.commands)

    def test_record_failed_point_comparison_even_with_unchanged_count(self):
        self.points['docs']['sha256'] = 'different'
        with self.assertRaisesRegex(RuntimeError, 'point/vector'):
            self.run_drill()
        self.assertEqual(json.loads((self.work / 'drill.private.json').read_text())['state'], 'failed')
        self.assertEqual(sum(cmd[1] == 'rm' for cmd in self.commands), 2)
        self.assertTrue((self.work / 'artifacts').exists())

    def test_unknown_docker_release_preserves_scratch_and_requires_reconciliation(self):
        def release_failed(command, *args, **kwargs):
            if command[1] == 'rm':
                raise RuntimeError('unconfirmed removal')
            return self.native(command, *args, **kwargs)

        with patch('recovery_set.validate.run', side_effect=release_failed), self.assertRaises(Uncertain):
            self.run_drill()
        self.assertEqual(json.loads((self.work / 'drill.private.json').read_text())['state'], 'unknown')
        self.assertTrue((self.work / 'artifacts').exists())
