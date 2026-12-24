import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest import mock

with mock.patch.object(sys, 'path', [str(Path(__file__).resolve().parents[1]), *sys.path]):
    import hermes_repair_smoke as smoke


class HermesRepairSmokeTest(unittest.TestCase):
    def test_rejects_a_host_network_before_starting_any_cli(self):
        with mock.patch.object(smoke.socket, 'if_nameindex', return_value=[(1, 'lo'), (2, 'eth0')]), \
                mock.patch.object(subprocess, 'run') as execute:
            with self.assertRaisesRegex(AssertionError, 'loopback-only'):
                smoke.run(Path(sys.executable))
            execute.assert_not_called()

    def test_missing_read_proof_cannot_become_a_repair(self):
        with smoke.RepairProvider(None) as server:
            body = {'messages': [{'role': 'user', 'content': smoke.REPAIR_PROMPT}],
                    'tools': [{'function': {'name': name}} for name, _ in smoke.STEPS]}
            self.assertEqual(server.reply(body)[0]['function']['name'], 'read_file')
            body['messages'].append({'role': 'tool', 'content': 'missing file'})
            with self.assertRaisesRegex(AssertionError, 'Missing native read'):
                server.reply(body)

    def test_native_sequence_with_fake_cli_and_independent_real_test(self):
        real_run = subprocess.run
        paths = []

        def execute(command, *, cwd, env, **kwargs):
            if command == smoke.REPAIR_TEST.split():
                return real_run(command, cwd=cwd, env=env, **kwargs)
            paths.append(cwd)
            self.assertNotIn('OPENAI_API_KEY', env)
            self.assertEqual(Path(env['HERMES_HOME']), Path(env['HOME']) / '.hermes')
            self.assertEqual(command[-2:], ['-t', 'file,terminal'])
            config = json.loads((Path(env['HERMES_HOME']) / 'config.yaml').read_text())
            base = command[command.index('--base-url') + 1]
            self.assertEqual(config['model']['base_url'], base)
            self.assertTrue(base.startswith('http://127.0.0.1:'))
            port = int(base.split(':')[-1].split('/')[0])
            messages = [{'role': 'user', 'content': smoke.REPAIR_PROMPT}]
            tools = [{'function': {'name': name}} for name, _ in smoke.STEPS]
            source = cwd / 'calculator.py'
            for index in range(4):
                client = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
                try:
                    client.request('POST', '/v1/chat/completions', json.dumps({
                        'model': 'agentx-primary', 'tools': tools, 'messages': messages, 'stream': True}))
                    response = client.getresponse()
                    self.assertEqual(response.status, 200)
                    delta = json.loads(response.read().splitlines()[0][6:])['choices'][0]['delta']
                finally:
                    client.close()
                if index == 3:
                    return subprocess.CompletedProcess(command, 0, stdout=delta['content'])
                call = delta['tool_calls'][0]['function']
                self.assertEqual(call['name'], ('read_file', 'patch', 'terminal')[index])
                args = json.loads(call['arguments'])
                if index == 0:
                    proof = source.read_text()
                elif index == 1:
                    source.write_text(source.read_text().replace(args['old_string'], args['new_string']))
                    proof = 'patched'
                else:
                    self.assertEqual(args['command'], smoke.REPAIR_TEST)
                    proof = 'Ran 1 test. OK'
                messages.append({'role': 'tool', 'content': proof})

        with mock.patch.object(smoke.socket, 'if_nameindex', return_value=[(1, 'lo')]), \
                mock.patch.dict(os.environ, {'OPENAI_API_KEY': 'synthetic-only'}), \
                mock.patch.object(subprocess, 'run', side_effect=execute):
            result = smoke.run(Path(sys.executable), 'file,terminal')
        self.assertTrue(result['passed'])
        self.assertEqual(result['liveModelCalls'], 0)
        self.assertEqual(len(result['requestBytes']['repair']), 4)
        self.assertNotIn('synthetic-only', json.dumps(result))
        self.assertFalse(paths[0].exists())


if __name__ == '__main__':
    unittest.main()
