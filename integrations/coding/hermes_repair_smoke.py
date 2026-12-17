"""Offline native Hermes repair with the OpenCode smoke's prompt and byte measures.

Run inside an isolated network namespace with only loopback. The CLI uses a
new home and a scripted local provider. This tests tool execution and request
size independently of any model, Core gateway or installed personal profile.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading

from opencode_migration_smoke import Handler, Provider, REPAIR_PROMPT, REPAIR_TEST, prepare_repair, require


STEPS = (
    ('read_file', {'path': 'calculator.py'}),
    ('patch', {'path': 'calculator.py', 'old_string': 'return a - b', 'new_string': 'return a + b'}),
    ('terminal', {'command': REPAIR_TEST}),
)


class HermesHandler(Handler):
    """Count native discovery separately from the scripted chat requests."""
    def do_GET(self):
        self.server.discovery += 1
        if self.path != '/v1/models':
            self.send_error(404)
            return
        data = json.dumps({'object': 'list', 'data': [
            {'id': 'agentx-primary', 'object': 'model', 'owned_by': 'fixture'}]}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if self.path == '/api/show':
            self.server.discovery += 1
            self.send_error(404)
            return
        super().do_POST()


class RepairProvider(Provider):
    def __init__(self, workspace):
        super().__init__(HermesHandler)
        self.workspace = workspace
        self.discovery = 0
        self.turns = 0

    def reply(self, body):
        messages = body['messages']
        tools = {item['function']['name'] for item in body.get('tools', [])}
        if not tools or not any(m['role'] == 'user' and REPAIR_PROMPT in str(m['content']) for m in messages):
            return None, 'SYNTHETIC_AUXILIARY'
        require(all(name in tools for name, _ in STEPS), 'Missing native repair tools')
        results = [m['content'] for m in messages if m['role'] == 'tool']
        i = len(results)
        require(i == self.turns and i <= len(STEPS), 'Unexpected repair sequence')
        if i == 1:
            require('return a - b' in results[-1], 'Missing native read result')
        elif i == 2:
            require('return a + b' in (self.workspace / 'calculator.py').read_text(), 'Missing native repair')
        elif i == 3:
            require('Ran 1 test' in results[-1] and 'OK' in results[-1], 'Missing native test success')
        self.turns += 1
        if i == len(STEPS):
            return None, 'MIGRATION_EDIT_TEST_OK'
        name, args = STEPS[i]
        return {'index': 0, 'id': f'call_migration_{i}', 'type': 'function',
                'function': {'name': name, 'arguments': json.dumps(args)}}, ''


def run(binary, toolsets='default'):
    require({name for _, name in socket.if_nameindex()} == {'lo'}, 'Run in a loopback-only network namespace')
    binary = binary.absolute()
    require(binary.is_file() and os.access(binary, os.X_OK), 'Provide an executable Hermes CLI')
    with tempfile.TemporaryDirectory(prefix='hermes-repair-') as directory:
        root = Path(directory)
        workspace, home = root / 'work', root / 'home'
        profile = home / '.hermes'
        workspace.mkdir()
        profile.mkdir(parents=True)
        prepare_repair(workspace)
        test = workspace / 'test_calculator.py'
        original = test.read_bytes()
        env = {'HOME': str(home), 'HERMES_HOME': str(profile), 'USER': 'agent', 'LOGNAME': 'agent',
               'PATH': f'{binary.parent}:/usr/bin:/bin', 'SHELL': '/bin/bash', 'TERM': 'dumb',
               'LANG': 'C.UTF-8', 'NO_COLOR': '1', 'PYTHONDONTWRITEBYTECODE': '1', 'HERMES_DISABLE_LAZY_INSTALLS': '1'}
        with RepairProvider(workspace) as server:
            base = f'http://127.0.0.1:{server.server_port}/v1'
            (profile / 'config.yaml').write_text(json.dumps({'model': {
                'provider': 'custom', 'base_url': base, 'api_key': 'synthetic-local',
                'api_mode': 'chat_completions', 'default': 'agentx-primary'}}))
            args = [str(binary), 'chat', '--oneshot', '-Q', '-q', REPAIR_PROMPT, '--provider', 'custom',
                    '--base-url', base, '--api-key', 'synthetic-local', '-m', 'agentx-primary']
            if toolsets != 'default':
                args.extend(['-t', toolsets])
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                cli = subprocess.run(args, cwd=workspace, env=env, stdin=subprocess.DEVNULL,
                                     text=True, capture_output=True, timeout=60)
            finally:
                server.shutdown()
                thread.join()
            require(not server.failures, 'Synthetic provider refused a request')
            require(cli.returncode == 0 and 'MIGRATION_EDIT_TEST_OK' in cli.stdout, 'Hermes CLI did not finish')
            require(server.turns == len(STEPS) + 1, 'Incomplete repair')
            require(test.read_bytes() == original, 'Native repair changed its test')
            tested = subprocess.run(REPAIR_TEST.split(), cwd=workspace, env=env, capture_output=True, timeout=10)
            require(tested.returncode == 0, 'Independent behavior test failed')
            return {'schema': 'agentx.hermes-repair-smoke/v1', 'passed': True, 'toolsets': toolsets,
                    'liveModelCalls': 0, 'discoveryRequests': server.discovery,
                    'syntheticProviderCalls': len(server.requests), 'requestBytes': {'repair': server.request_bytes},
                    'checks': {'nativeReadPatchTest': True, 'independentTest': True}}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--binary', type=Path, required=True)
    parser.add_argument('--toolsets', choices=('default', 'file,terminal'), default='default')
    args = parser.parse_args()
    print(json.dumps(run(args.binary, args.toolsets)))
