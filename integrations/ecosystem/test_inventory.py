"""Synthetic inventory tests. Never reads the local host or network."""
import json
import pathlib
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import inventory as m  # noqa: E402

OBSERVER = {'script': '/synthetic/inventory.py', 'config': '/synthetic/host-inventory.json'}


def manifest(*hosts):
    return {'version': 1, 'observer': OBSERVER, 'hosts': list(hosts)}


class InventoryTests(unittest.TestCase):
    def test_manifest_refuses_options_shell_text_and_unknown_fields(self):
        unit = {'id': 'engine', 'name': 'Engine', 'scope': 'system', 'targets': ['engine.service']}
        self.assertTrue(m.validate(manifest({'id': 'node-a', 'ssh': 'node-a', 'units': [unit]})))
        for host in [{'id': 'node-a'}, {'id': 'node-a', 'docker': {}, 'command': 'id'}, {'id': 'node-a', 'ssh': '-oProxyCommand=x', 'units': [unit]},
                     {'id': 'node-a', 'units': [{**unit, 'targets': ['a.service; id']}]}, {'id': 'node-a', 'units': [{**unit, 'targets': ['--all']}]},
                     {'id': 'node-a', 'units': [unit, unit]}, {'id': 'node-a', 'vms': {'host': 'x"} or up{a="'}},
                     {'id': 'node-a', 'docker': {'names': {'app': 'two\nlines'}}}]:
            with self.assertRaises(ValueError, msg=json.dumps(host)):
                m.validate(manifest(host))
        with self.assertRaises(ValueError):
            m.validate(manifest({'id': 'node-a', 'docker': {}}, {'id': 'node-a', 'docker': {}}))

    def test_containers_are_grouped_by_project_with_names_and_states_only(self):
        lines = ['shop\tshop-web-1\trunning\tUp 2 days (healthy)\tshop-web:1.2', 'shop\tshop-db-1\trunning\tUp 2 days (unhealthy)\tdb:7',
                 '\tlonely\trunning\tUp 2 weeks\t3113cb4376cc', 'old\told-1\texited\tExited (0) 4 months ago\told:1',
                 'hidden\thidden-1\trunning\tUp\thidden:1', 'shop\tshop-seed\texited\tExited (0) 7 weeks ago\tseed:1']
        seen = []
        def command(args, ssh=None):
            seen.append(args)
            return '\n'.join(lines)
        with patch.object(m, 'command', command):
            host, = m.observe(manifest({'id': 'node-a', 'docker': {'names': {'shop': 'Boutique'}, 'hide': ['hidden'], 'ignore': ['shop-seed']}}))
        self.assertEqual(seen, [['docker', 'ps', '--all', '--no-trunc', '--format', m.DOCKER]])
        for private in ('Ports', 'Mounts', 'Command', 'Labels', 'Networks', '.Env'):
            self.assertNotIn(private, m.DOCKER)
        self.assertEqual([(s['id'], s['name'], s['kind'], s['state']) for s in host['stacks']], [
            ('node-a/lonely', 'lonely', 'container', 'online'), ('node-a/old', 'old', 'compose', 'offline'), ('node-a/shop', 'Boutique', 'compose', 'degraded')])
        self.assertEqual(host['stacks'][0]['members'], [{'name': 'lonely', 'state': 'running', 'health': None}])
        self.assertEqual(host['stacks'][2]['members'][0], {'name': 'shop-db-1', 'state': 'running', 'health': 'unhealthy', 'image': 'db:7'})

    def test_units_read_over_ssh_keep_a_missing_unit_unknown(self):
        def command(args, ssh=None):
            self.assertEqual(ssh, 'node-b')
            self.assertEqual(args[:4], ['systemctl', 'show', '--no-pager', '--property=Id,LoadState,ActiveState,SubState'])
            return ('Id=engine.service\nLoadState=loaded\nActiveState=active\nSubState=running\n\n'
                    'Id=gone.service\nLoadState=not-found\nActiveState=inactive\nSubState=dead\n\n'
                    'Id=stopped.service\nLoadState=loaded\nActiveState=failed\nSubState=failed\n')
        units = [{'id': name, 'name': name, 'scope': 'system', 'targets': [name + '.service']} for name in ('engine', 'gone', 'stopped')]
        with patch.object(m, 'command', command):
            host, = m.observe(manifest({'id': 'node-b', 'ssh': 'node-b', 'units': units}))
        self.assertEqual([s['state'] for s in host['stacks']], ['online', 'unknown', 'offline'])

    def test_guests_carry_the_scrape_date_not_the_query_date(self):
        def prom(query):
            if query.startswith('timestamp('):
                return [{'metric': {}, 'value': [2000, '1000']}, {'metric': {}, 'value': [2000, '1000']}]
            self.assertEqual(query, 'windows_hyperv_vm_state{host="NodeC"} == 1')
            return [{'metric': {'vm': 'Dev', 'state': 'running', 'vm_id': 'private'}, 'value': [2000, '1']},
                    {'metric': {'vm': 'Lab', 'state': 'off'}, 'value': [2000, '1']}]
        with patch.object(m, 'prom_vector', prom):
            host, = m.observe(manifest({'id': 'node-c', 'vms': {'host': 'NodeC'}}))
        self.assertEqual(host['observedAt'], '1970-01-01T00:16:40.000Z')
        self.assertEqual([(s['id'], s['kind'], s['state']) for s in host['stacks']], [('node-c/dev', 'vm', 'online'), ('node-c/lab', 'vm', 'offline')])
        self.assertNotIn('private', json.dumps(host))

    def test_a_failed_host_is_unobserved_whole_and_leaves_the_others(self):
        def command(args, ssh=None):
            if ssh:
                raise subprocess.TimeoutExpired('ssh private-address', 4)
            return 'app\tapp-1\trunning\tUp\tapp:1'
        unit = {'id': 'engine', 'name': 'Engine', 'scope': 'system', 'targets': ['engine.service']}
        with patch.object(m, 'command', command):
            up, down = m.observe(manifest({'id': 'node-a', 'docker': {}}, {'id': 'node-b', 'ssh': 'node-b', 'units': [unit]}))
        self.assertEqual(up['stacks'][0]['state'], 'online')
        self.assertEqual(down, {'id': 'node-b', 'observedAt': None, 'stacks': []})


if __name__ == '__main__':
    unittest.main()
