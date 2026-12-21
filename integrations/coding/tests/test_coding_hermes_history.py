"""Native dispatch, progress and recovery use only disposable session databases."""
from contextlib import redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
from types import SimpleNamespace
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().parents[1] / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


api = load('coding_sessions_control')
history, control = api.history, api.control
saving = load('coding_report_save')
events = saving.native


class TerminalProjection(unittest.TestCase):
    def project(self, code, output, error=None):
        return history.hermes.tool_state('terminal', json.dumps(
            {'exit_code': code, 'output': output, 'error': error}))

    def test_reports_the_actual_exit_code_when_both_fields_are_blank(self):
        for code, output, error in [(7, '', None), (3, ' \n', '  '), (-9, '', '')]:
            with self.subTest(code=code):
                self.assertEqual(self.project(code, output, error), {
                    'status': 'error', 'error': f'Command exited with code {code}',
                    'metadata': {'exit': code}})

    def test_preserves_existing_diagnostics(self):
        for output, error, expected in [('  ', 'failure', 'failure'),
                                        ('', '  error detail\n', '  error detail\n'),
                                        (' log\n', 'other', ' log\n')]:
            with self.subTest(output=output):
                self.assertEqual(self.project(1, output, error)['error'], expected)

    def test_does_not_invent_a_failure_or_an_exit_code(self):
        for code in [0, None, True, '7']:
            with self.subTest(code=code):
                meta = {'exit': 0} if type(code) is int else {}
                self.assertEqual(self.project(code, ''), {
                    'status': 'completed', 'metadata': meta, 'output': ''})


class HermesSessions(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.request = str(uuid4())
        self.workspace = root / 'workspace'
        self.home = root / 'home'
        self.workspace.mkdir()
        (self.home / '.hermes').mkdir(parents=True)
        self.receipts = root / 'runs'
        for name, value in [('STATE', root), ('RECEIPTS', self.receipts), ('unit_active', lambda: False),
                            ('queued_tasks', lambda: [dict(pipelineId='0123', title='Test', status='queued',
                                                          service='agentx-coding')])]:
            mock = patch.object(control, name, value)
            mock.start()
            self.addCleanup(mock.stop)
        env = patch.dict(os.environ, {'AGENTX_CODING_HARNESS': 'hermes'})
        env.start()
        self.addCleanup(env.stop)
        self.task = '0123'
        self.args = [self.task, self.request, 'worker-a']
        self.progress = control.progress_module.Progress(self.task, self.request, receipts=self.receipts)
        self.cwd = '/home/agent/deliverables/' + self.request
        self.runner = SimpleNamespace(RECEIPTS=self.receipts, worker_home=lambda w: self.home,
                                      coding_harness=SimpleNamespace(selected=lambda: 'hermes'))
        self.original = dict(requestId=self.request, pipelineId=self.task, harness='hermes', phase='accepted')
        control.save_receipt(self.original)
        self.progress.begin_step(8, 120, self.cwd + '/step-01.json')
        self.before = saving.snapshot(self.runner, self.workspace, self.request)
        self.capture = history.Capture(self.progress, self.home, self.workspace, harness='hermes', read_only=True)
        self.observer = events.Observer(self.capture)
        self.observer.scan(self.progress)
        self.sid = self.capture.value['nativeSessionId']
        self.db = sqlite3.connect(self.home / '.hermes/state.db')
        self.addCleanup(self.db.close)
        self.db.executescript("""
          PRAGMA journal_mode=WAL;
          CREATE TABLE state_meta(value);
          CREATE INDEX idx_state_meta_local_lineage ON state_meta(json_array_length(value));
          CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, parent_session_id TEXT);
          CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id, role, content, tool_call_id, tool_name,
                                 tool_calls, finish_reason, active DEFAULT 1, reasoning);
        """)
        self.db.execute('INSERT INTO sessions VALUES(?,?,NULL)', (self.sid, self.cwd))
        self.call = {'id': 'call_id', 'type': 'function', 'function': {
            'name': 'terminal', 'arguments': json.dumps({'command': 'python3 -m unittest test_calculator.py'})}}
        self.db.execute("INSERT INTO messages(session_id,role,tool_calls,reasoning) VALUES(?, 'assistant', ?, 'excluded')",
                        (self.sid, json.dumps([self.call])))
        self.db.commit()
        self.inv = self.capture.value['invocationId']

    def result(self, call='call_id', code=0):
        self.db.execute("INSERT INTO messages(session_id,role,tool_call_id,tool_name,content) VALUES(?, 'tool',?,'terminal',?)",
                        (self.sid, call, json.dumps({'exit_code': code, 'output': 'Ran 1 test\nOK'})))
        self.db.commit()

    def capsule(self):
        return saving.capsule(self.runner, self.workspace, self.before, self.request, 'step-01.json')

    def read(self, revision='-'):
        return api.execute('read', *self.args, self.inv, '0', revision)

    def test_preallocated_session_is_bound_even_if_stdout_lies(self):
        stream = self.home / 'output'
        stream.write_text('{"sessionID":"ses_another"}\n')
        self.capture.scan(stream)
        sessions = api.execute('list', *self.args)['sessions']
        self.assertEqual(sessions[0]['nativeSessionId'], self.sid)
        self.assertEqual(sessions[0]['harness'], 'hermes')
        data = self.read()
        self.assertNotIn('excluded', json.dumps(data))
        self.assertNotIn(str(self.home), json.dumps(data))
        self.assertFalse(data['canHandoff'])
        with self.assertRaises(history.SessionError):
            api.execute('handoff', *self.args, self.inv, data['revision'], 'copy')
        self.result()
        with self.assertRaisesRegex(history.SessionError, 'changed'):
            self.read(data['revision'])
        self.capture.finish(0)
        self.assertFalse(self.read()['handoffConfigured'])
        self.assertEqual(self.read()['messages'][0]['parts'][0]['state']['metadata']['exit'], 0)

    def test_research_is_paired_once_after_the_exact_session_exits(self):
        self.observer.scan(self.progress)
        self.assertTrue(self.progress.pending_tests)
        self.result()
        self.observer.scan(self.progress)
        self.observer.scan(self.progress)
        self.assertFalse(self.progress.pending_tests)
        self.assertEqual(len(self.progress.seen_tests), 1)
        with self.assertRaises(ValueError):
            self.capsule()
        self.capture.finish(0)
        delivered = self.capsule()
        self.assertEqual((delivered['harness'], delivered['session']), ('hermes', self.sid))
        self.assertEqual(len(delivered['pairs']), 1)
        self.assertEqual(delivered['pairs'][0]['callId'], 'call_id')
        self.assertNotIn('excluded', json.dumps(delivered))
        self.assertEqual(delivered, self.capsule())
        history.Capture(self.progress, self.home, self.workspace, harness='hermes', read_only=True)
        with self.assertRaisesRegex(ValueError, 'uniquely'):
            self.capsule()

    def test_wrong_session_and_replaced_database_are_refused(self):
        self.db.execute("UPDATE sessions SET cwd='/workspace'")
        self.db.commit()
        with self.assertRaises(history.SessionError):
            self.read()
        db = self.home / '.hermes/state.db'
        db.rename(db.with_name('different'))
        db.symlink_to('different')
        with self.assertRaises(history.SessionError):
            self.read()

    def test_missing_and_duplicate_results_do_not_become_evidence(self):
        self.capture.finish(1)
        with self.assertRaises(ValueError):
            self.capsule()
        self.result()
        self.result()
        with self.assertRaises(history.SessionError):
            self.read()

    def test_launch_requires_the_selected_harness_under_lock_and_replays_once(self):
        key = str(uuid4())
        with patch.object(control, 'start_worker') as start:
            with self.assertRaises(control.ControlError):
                control.launch(self.task, key, 0)
            self.assertIsNone(control.read_receipt(key))
            control.atomic_json(self.receipts / 'latest', '', raw=True)
            with patch.object(sys, 'argv', ['control', 'launch', self.task, key, '0', '--expected-harness', 'hermes']):
                with redirect_stdout(io.StringIO()) as result:
                    control.main()
                self.assertEqual(json.loads(result.getvalue())['data']['run']['harness'], 'hermes')
            self.assertTrue(control.launch(self.task, key, 0, expected_harness='hermes')['replayed'])
            with patch.dict(os.environ, AGENTX_CODING_HARNESS='opencode'):
                with self.assertRaises(control.ControlError):
                    control.launch(self.task, str(uuid4()), 0, expected_harness='hermes')
                self.assertEqual(control.status(key)['run']['harness'], 'hermes')
            start.assert_called_once()

    def test_legacy_receipt_keeps_original_identity_and_cannot_resume_on_hermes(self):
        original = dict(self.original)
        original.pop('harness')
        control.save_receipt(original)
        value = {**self.capture.value, 'schema': history.SCHEMA, 'harness': 'opencode', 'nativeSessionId': 'ses_123'}
        history.atomic(self.capture.path, value)
        self.assertEqual(control.status(self.request)['run']['harness'], 'opencode')
        self.assertEqual(api.execute('list', *self.args)['sessions'][0]['harness'], 'opencode')
        with patch.object(control, 'resumable_kind', return_value='assembly'), patch.object(control, 'start_worker') as start:
            with self.assertRaisesRegex(control.ControlError, 'different harness'):
                control.launch(self.task, self.request, 0, expected_harness='hermes')
            start.assert_not_called()
        self.assertEqual(json.loads((self.receipts / (self.request + '.json')).read_bytes()), original)

    def test_initialization_does_not_count_as_completion(self):
        self.db.execute("DELETE FROM messages")
        self.db.commit()
        self.observer.scan(self.progress)
        with self.assertRaisesRegex(history.SessionError, 'No committed messages'):
            self.capture.finish(0)
        self.capture.finish(None)
        self.assertEqual(self.read()['state'], 'uncertain')
        with self.assertRaisesRegex(ValueError, 'drained'):
            self.capsule()
