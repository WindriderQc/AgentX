"""No Docker daemon, network, native import or live models."""
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from recovery_set.common import digest, save
from recovery_set.boot import __main__ as cli
from recovery_set.boot.adapters import adapter_ports, metadata
from recovery_set.boot.prepare import APPS, INDEX, identity, pointer, require_independent
from recovery_set.boot.settings import settings
from recovery_set.boot.stack import Stack, check_container, health_ok


class IsolatedBootTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.uid = str(uuid.uuid4())

    def test_release_and_manifest_must_match(self):
        m = self.root / 'generations' / self.uid / 'manifest.private.json'
        stamp = datetime.now(timezone.utc).isoformat()
        save(m, dict(state='complete', generation=self.uid, startedAt=stamp,
                     completedAt=stamp, sourceRevisions={'agentx': 'rev'}))
        save(self.root / 'latest.private.json', dict(generation=self.uid, completedAt=stamp,
                                                     manifestSha256=digest(m)))
        receipts = self.root / 'source-releases'
        path = receipts / (self.uid + '-operator-terminal.private.json')
        ack = receipts / (self.uid + '-core-release.private.json')
        save(path, dict(contract='agentx.operator-heavy-work/v1', state='completed',
                        runtimeReleased=True, dispatchId='first', receiptRef='ref'))
        doc = dict(operationId='other', receiptSha256=digest(path), state='completed', receiptRef='ref')
        save(ack, doc)
        with self.assertRaisesRegex(RuntimeError, 'release'):
            pointer(self.root)
        save(ack, dict(doc, operationId='first'))
        self.assertEqual(pointer(self.root)[0], m.parent)
        path.write_text(path.read_text() + '\n')
        with self.assertRaisesRegex(RuntimeError, 'release'):
            pointer(self.root)
        m.write_text('{}')
        with self.assertRaisesRegex(RuntimeError, 'pointer'):
            pointer(self.root)

    def test_independent_boot_uses_exactly_the_two_history_apis(self):
        profiles = ['hermes-default', 'hermes-nestor', 'hermes-secondary']
        saved = dict(hermesRuntimeRoot='/opt/runtime',
                     hermes=[dict(id=n, home='/opt/' + n) for n in profiles])
        files = {'hermes-coverage.private.json', 'hermes-links.private.json', *(n + '.zip' for n in profiles)}
        counts = dict(hermesHomes=3, hermesProfiles=3, openclawDurableFiles=0)
        require_independent(saved, files, counts)
        self.assertEqual(set(adapter_ports(False)), {'nestor', 'default'})
        self.assertIn('openclaw', adapter_ports(True))
        for changed in [files - {'hermes-secondary.zip'}, files | {'openclaw-portable.tar.gz'}]:
            with self.assertRaises(RuntimeError):
                require_independent(saved, changed, counts)

    def test_identity_is_canonical(self):
        for label in ('../unsafe', self.uid.replace('-', ''), 'latest'):
            with self.assertRaises((RuntimeError, ValueError)):
                identity(label)

    def test_service_settings_never_inherit_host(self):
        with patch.dict('os.environ', {'MONGO_URL': 'external', 'API_KEY': 'sensitive'}):
            for key in APPS:
                env = settings(key)
                self.assertNotIn('API_KEY', env)
                self.assertNotIn('NODE_OPTIONS', env)
                if key != 'benchmark-runner':
                    self.assertEqual(env['HOST'], '127.0.0.1')
                    self.assertEqual(env['AGENTX_ISOLATED_BOOT'], '1')
                    self.assertEqual(env.get('MONGO_URL', env['MONGODB_URI']),
                                     'mongodb://127.0.0.1:27017/agentx_product')

    def test_namespace_and_owner_before_stop(self):
        host = dict(NetworkMode='none', Privileged=False, PortBindings={}, RestartPolicy={'Name': 'no'})
        meta = dict(Name='/db', Config={'Labels': {'agentx.recovery-request': self.uid}},
                    Image='pinned', HostConfig=host)
        check_container(meta, self.uid, 'db', 'none', 'pinned')
        for update in ({'Privileged': True}, {'NetworkMode': 'bridge'}, {'PortBindings': {'80/tcp': [{}]}}):
            with self.assertRaises(RuntimeError):
                check_container(dict(meta, HostConfig=dict(host, **update)), self.uid, 'db', 'none', 'pinned')
        with self.assertRaises(RuntimeError):
            check_container(meta, 'other', 'db', 'none', 'pinned')

    def test_native_store_only_exports_bounded_opaque_identities(self):
        path = self.root / INDEX
        path.parent.mkdir(parents=True)
        db = sqlite3.connect(path)
        db.execute('CREATE TABLE session_nodes(current_session_id TEXT, updated_at INT, secret TEXT)')
        db.executemany('INSERT INTO session_nodes VALUES(?, ?, ?)',
                       [(item, i, 'sensitive') for i, item in enumerate(
                           ('invalid', str(uuid.uuid4()), str(uuid.uuid4()), self.uid, self.uid, 'not-an-id'), 1)])
        db.commit()
        db.close()
        entries, kind = metadata(self.root)
        self.assertEqual(kind, 'session_nodes')
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0], dict(sessionId=self.uid, updatedAt=5))
        self.assertNotIn('sensitive', json.dumps(entries))

    @patch.object(cli, 'urlopen')
    def test_dispatch_needs_current_host_and_matching_native_admission(self, call):
        job = str(uuid.uuid4())
        config = dict(coreOrigin='https://localhost', resource='spare')

        def result(**data):
            r = MagicMock()
            r.__enter__.return_value.read.return_value = json.dumps(dict(data=data))
            return r

        current = result(id=job, dispatchId=self.uid, hosts=['spare'], kind='diagnostic',
                         executor={'mode': 'operator'})
        call.side_effect = [current, result(id=job, dispatchId='old', admitted=True)]
        with self.assertRaises(RuntimeError):
            cli.fence(config, job, self.uid)
        call.side_effect = [current]
        with self.assertRaises(RuntimeError):
            cli.fence(dict(config, resource='another'), job, self.uid)

    def test_readiness_includes_history_profile_and_vector_proxy(self):
        report = {key: dict(http=200, ok=True) for key in
                  ('data', 'benchmark', 'core', 'rag', 'nestor', 'general', 'openclaw', 'catalog')}
        report['catalog']['backend'] = 'hermes'
        report['rag']['vector'] = True
        report.update(web=dict(http=200, page=True), runner=dict(ok=True),
                      profile=dict(http=200, available=True), qdrant=dict(http=200))
        for item in ('ragStatus', 'ragProxy'):
            report[item] = dict(http=200, ready=True, docs=8, chunks=12)
        self.assertTrue(health_ok(report))
        self.assertFalse(health_ok(report, False))
        independent = {key: value for key, value in report.items() if key != 'openclaw'}
        self.assertTrue(health_ok(independent, False))
        self.assertFalse(health_ok(independent, True))
        report['ragProxy']['chunks'] = 11
        self.assertFalse(health_ok(report))
        report['ragProxy']['chunks'] = 12
        report['profile']['available'] = False
        self.assertFalse(health_ok(report))

    @patch.object(cli, 'prepare', return_value={})
    def test_reverse_cleanup_even_on_partial_start(self, _):
        stack = Stack(self.root, self.root, dict(dispatchId=self.uid, images={}), lambda: None)
        events = []

        def fail(_):
            stack.shutdown.callback(events.append, 'mongo')
            stack.shutdown.callback(events.append, 'qdrant')
            raise RuntimeError('import error')

        stack.stores = fail
        with self.assertRaisesRegex(RuntimeError, 'import error'):
            cli.exercise(stack, {}, {})
        self.assertEqual(events, ['qdrant', 'mongo'])

    @patch.object(cli, 'inputs')
    @patch.object(cli, 'fence')
    @patch.object(Stack, 'empty', return_value=True)
    @patch.object(cli, 'exercise', side_effect=InterruptedError)
    def test_failed_attempt_never_reuses_identity_or_supersedes_last_good(self, exercise, empty, fence, inputs):
        inputs.return_value = (self.root, {'fresh': True, 'images': {}})
        good = self.root / 'last-passed.json'
        save(good, {'verified': True})
        with patch('signal.signal'), self.assertRaises(InterruptedError):
            cli.run({}, self.root, 'request', self.uid)
        path = self.root / 'dispatches' / self.uid
        result = json.loads((path / 'result.json').read_text())
        self.assertTrue(result['removed'])
        self.assertFalse(result['verified'])
        self.assertFalse((path / 'scratch').exists())
        self.assertEqual(json.loads(good.read_text()), {'verified': True})
        with self.assertRaises(FileExistsError):
            cli.run({}, self.root, 'request', self.uid)
        exercise.assert_called_once()


if __name__ == '__main__':
    unittest.main()
