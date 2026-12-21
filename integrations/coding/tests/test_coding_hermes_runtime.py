"""Offline harness checks, optionally including a real sandbox and native SQLite."""
import importlib.util
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import uuid4


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().parents[1] / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


runner = load('coding_run')
harness, relay = runner.coding_harness, runner.model_relay
launcher = load('coding_hermes_launcher')
events = load('coding_opencode_events')
migration = load('opencode_migration_smoke')
SID = 'hermes_' + 'a' * 32


class HermesRuntimeTests(unittest.TestCase):
    def test_private_relay_and_explicit_kit_only(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
                'AGENTX_CODING_HARNESS': 'hermes', 'AGENTX_HERMES_ROOT': tmp}):
            self.assertEqual(harness.selected(), 'hermes')
            root = Path(tmp)
            for directory in ('venv/bin', 'workspace', 'python'):
                (root / directory).mkdir(parents=True)
            (root / 'workspace/run_agent.py').touch()
            executable = root / 'venv/bin/python'
            executable.touch(mode=0o700)
            args = ('hermes', '/tmp/private-prompt', 'fixture-bound-model', 32768)
            with self.assertRaises(ValueError):
                harness.invocation(*args, native_session='previous')
            adapter = harness.invocation(*args, native_session=SID, read_only=True)
            command = adapter['command']
            self.assertIn('/home/agent/model.sock', command)
            self.assertIn('-IB', command)
            self.assertIn(SID, command)
            self.assertEqual(command[-1], 'report')
            self.assertNotIn('fixture-bound-model', json.dumps(adapter))
            self.assertEqual([name for _, name in adapter['binds']],
                             ['/opt/hermes/workspace', '/opt/hermes/venv', '/opt/hermes/python'])
            executable.unlink()
            executable.symlink_to('/usr/bin/python3')
            with self.assertRaises(RuntimeError):
                harness.invocation(*args, native_session=SID)

    def test_alias_binds_only_to_admitted_model_and_rejects_stream_or_fallback(self):
        body = {'model': 'agentx-primary', 'messages': [], 'stream': False}
        bound = relay.hermes_request(json.dumps(body).encode(), 'assigned')
        self.assertEqual(json.loads(bound), dict(body, model='assigned'))
        self.assertEqual(json.loads(relay.hermes_reply(bound, 'assigned')), body)
        with self.assertRaises(ValueError):
            relay.hermes_reply(bound, 'another')
        for bad in [dict(body, stream=True), dict(body, model='another'), []]:
            with self.assertRaises(ValueError):
                relay.hermes_request(json.dumps(bad).encode(), 'assigned')

    def test_scoped_hermes_source_policy_keeps_native_schema_and_bounds(self):
        body = {'tools': [{'type': 'function', 'function': {'name': name, 'parameters': {
            'properties': {'path': {'type': 'string'}}}}}
            for name in ['read_file', 'write_file', 'patch', 'search_files', 'terminal']]}
        policy = harness.implementation_policy(SimpleNamespace(step={
            'resultKind': 'source', 'sourceContext': 'complete_pair', 'sourcePaths': ['calculator.py']}))
        value = json.loads(relay.with_request_policy(json.dumps(body).encode(), policy))
        self.assertEqual(value['max_tokens'], 4096)
        self.assertEqual(value['reasoning_effort'], 'none')
        self.assertEqual([t['function']['name'] for t in value['tools']], ['read_file', 'write_file', 'patch'])
        schema = value['tools'][0]['function']['parameters']
        self.assertEqual(schema['properties']['path']['enum'], ['/workspace/calculator.py'])
        self.assertEqual(schema['required'], ['path'])

    def test_out_of_scope_call_rejected_before_tool_execution(self):
        def check(name, args):
            call = SimpleNamespace(function=SimpleNamespace(name=name, arguments=json.dumps(args)))
            launcher.check_call(call, launcher.FILE_TOOLS, 'source', ['/workspace/source.py'])

        check('read_file', {'path': '/workspace/source.py'})
        for name, args in [('patch', {'path': '/workspace/source.py', 'patch': 'multi-file'}),
                           ('terminal', {'command': 'test'}), ('write_file', {'path': '/workspace/other'}),
                           ('read_file', {'path': '/workspace/../other'})]:
            with self.assertRaises(SystemExit):
                check(name, args)


class ScriptedGateway(BaseHTTPRequestHandler):
    """Reply only to the local sandbox relay. Never contact Core or a model."""
    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if self.path != '/v1/chat/completions' or body.get('model') != 'assigned':
            self.send_error(400)
            return
        index = len(self.server.requests)
        self.server.requests.append(body)
        if getattr(self.server, 'lost_reply', False):
            self.close_connection = True
            return
        msg = {'role': 'assistant', 'content': 'DONE'}
        if index < len(self.server.steps):
            name, arguments = self.server.steps[index]
            msg.update(content='', tool_calls=[{'id': 'call_' + str(index), 'type': 'function',
                'function': {'name': name, 'arguments': json.dumps(arguments)}}])
        response = json.dumps({
            'object': 'chat.completion', 'created': 1, 'id': 'reply-' + str(index), 'model': body['model'],
            'choices': [{'index': 0, 'message': msg, 'finish_reason': 'tool_calls' if msg.get('tool_calls') else 'stop'}],
            'usage': {'prompt_tokens': 50, 'completion_tokens': 10, 'total_tokens': 60}}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(response)))
        self.end_headers()
        self.wfile.write(response)


@unittest.skipUnless(os.environ.get('AGENTX_TEST_HERMES_ROOT') and shutil.which('bwrap'),
                     'Set AGENTX_TEST_HERMES_ROOT to an isolated native kit to exercise Bubblewrap')
class NativeHermesWorkerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.receipts = root / 'receipts'
        self.work = root / 'repo'
        self.work.mkdir()
        migration.prepare_repair(self.work)
        for args in [('init', '-q'), ('add', '.'), ('-c', 'user.name=fixture',
                     '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial')]:
            subprocess.run(['git', '-C', str(self.work), *args], check=True)
        self.request = str(uuid4())
        self.progress = runner.coding_progress.Progress('0123', self.request, receipts=self.receipts)
        (self.receipts / (self.request + '.json')).write_text(json.dumps({
            'pipelineId': '0123', 'requestId': self.request, 'harness': 'hermes'}))
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), ScriptedGateway)
        self.server.requests = []
        self.addCleanup(self.server.server_close)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(self.server.shutdown)
        env = patch.dict(os.environ, {'AGENTX_CODING_HARNESS': 'hermes',
            'AGENTX_HERMES_ROOT': os.environ['AGENTX_TEST_HERMES_ROOT'], 'AGENTX_CODING_MODEL_URL': 'fixture'})
        env.start()
        self.addCleanup(env.stop)

    def exercise(self, steps, *, report=False, context=32768, lost_reply=False):
        self.server.lost_reply = lost_reply
        self.server.steps = steps
        data = {'data': {'lanes': {'synthetic': {'model': 'assigned', 'contextSize': context}}}}
        with patch.multiple(runner, RECEIPTS=self.receipts, GATEWAY_TOKEN='',
                            MODEL_URL=f'http://127.0.0.1:{self.server.server_port}/v1',
                            request=lambda *_args, **_kw: data):
            result = runner.run_worker(self.work, migration.REPAIR_PROMPT, 90, self.progress,
                                       model='assigned', read_only=report)
            if lost_reply:
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(len(self.server.requests), 1)
                self.assertEqual(self.progress.model_calls, 1)
                self.assertEqual(len(events.sessions(runner, self.work, self.request)), 1)
                return
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.progress.model_calls, len(steps) + 1)
            sessions = events.sessions(runner, self.work, self.request)
            self.assertEqual(len(sessions), 1)
            binding = next(iter(sessions.values()))
            self.assertEqual(binding['state'], 'exited')
            self.assertRegex(binding['nativeSessionId'], r'^hermes_[0-9a-f]{32}$')
            snapshot = events.history.bound_snapshot(binding)
            parts = [p for m in snapshot['messages'] for p in m['parts'] if p['type'] == 'tool']
            self.assertEqual([(p['tool'], p['state']['status']) for p in parts],
                             [(name, 'completed') for name, _ in steps])
            if report:
                capsule = events.capsule(runner, self.work, set(), self.request, 'step-01.json')
                self.assertEqual([p['name'] for p in capsule['pairs']], [name for name, _ in steps])

    def test_lost_reply_never_submits_a_second_turn(self):
        self.exercise([], lost_reply=True)

    def test_code_repairs_and_records_an_independent_terminal_exit(self):
        self.exercise([('read_file', {'path': 'calculator.py'}),
                       ('patch', {'path': 'calculator.py', 'old_string': 'return a - b', 'new_string': 'return a + b'}),
                       ('terminal', {'command': migration.REPAIR_TEST})])
        self.assertIn('return a + b', (self.work / 'calculator.py').read_text())
        self.assertEqual(self.progress.last_test, {'name': 'unittest', 'outcome': 'passed'})

    def test_source_step_uses_only_scoped_edit_tools(self):
        self.progress.begin_step(5, 90, 'source', result_kind='source')
        self.progress.step.update(sourceContext='complete_pair', sourcePaths=['calculator.py'])
        self.exercise([('read_file', {'path': '/workspace/calculator.py'}),
                       ('patch', {'path': 'calculator.py', 'old_string': 'return a - b', 'new_string': 'return a + b'})],
                      context=131072)
        self.assertIn('return a + b', (self.work / 'calculator.py').read_text())
        for body in self.server.requests:
            self.assertEqual(body.get('max_tokens'), 4096)
            self.assertEqual({t['function']['name'] for t in body['tools']}, launcher.FILE_TOOLS)

    def test_report_persists_paired_evidence_outside_read_only_repository(self):
        output = runner.worker_home(self.work) / 'deliverables' / self.request
        output.mkdir(parents=True)
        path = f'/home/agent/deliverables/{self.request}/step-01.json'
        self.progress.begin_step(5, 90, path)
        self.exercise([('read_file', {'path': '/workspace/calculator.py'}),
                       ('write_file', {'path': path, 'content': '{"test":true}'})], report=True)
        self.assertTrue(self.progress.report_drained)
        self.assertTrue(json.loads((output / 'step-01.json').read_text())['test'])
        self.assertFalse((self.work / 'step-01.json').exists())
        self.assertIn('return a - b', (self.work / 'calculator.py').read_text())
