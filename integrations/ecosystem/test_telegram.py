"""Local fixtures for native process and accepted long-poll evidence."""
import asyncio
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    lib = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(lib)
    return lib


root = Path(__file__).resolve().parent
reader = module('observe', root / 'observe.py')
plugin = module('pulse', root.parent / 'hermes/telegram-health/__init__.py')


class HealthTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.pid = os.getpid()
        start = int(Path('/proc/self/stat').read_text().rsplit(')', 1)[1].split()[19])
        self.platform = dict(state='connected', writer_pid=self.pid, writer_start_time=start)
        self.state = dict(pid=self.pid, start_time=start, updated_at=datetime.now(timezone.utc).isoformat(),
                          gateway_state='running', platforms={'telegram': self.platform})
        self.adapter = SimpleNamespace(_polling_last_progress_monotonic=plugin.time.monotonic(),
                                       _polling_progress_accepting=True, _teardown_started=False,
                                       _polling_network_error_count=0, has_fatal_error=False)
        self.pulse = plugin.sample(self.adapter)

    def verdict(self, expected):
        (self.home / 'gateway_state.json').write_text(json.dumps(self.state))
        plugin.publish(self.home, self.pulse)
        unit = 'gateway.service'
        checks = [dict(id='chat', kind='systemd', scope='user', targets=[unit], telegramHome=str(self.home))]
        data = f'Id={unit}\nLoadState=loaded\nActiveState=active\nSubState=running\nMainPID={self.pid}'
        with patch.object(reader, 'command', return_value=data):
            row, = reader.process_checks(checks, 'systemd', 'user')
        self.assertEqual(row['state'], expected)
        self.assertEqual(row['observedAt'] is None, expected == 'unknown')
        self.assertEqual(set(row), {'id', 'source', 'state', 'observedAt'})

    def test_network_error_overrules_cached_connected(self):
        self.verdict('online')
        self.adapter._polling_network_error_count = 1
        self.pulse = plugin.sample(self.adapter)
        self.verdict('degraded')
        self.adapter._polling_network_error_count = 0
        self.pulse = plugin.sample(self.adapter)
        self.verdict('online')
        self.platform['state'] = 'disconnected'
        self.verdict('offline')

    def test_stale_sample_dead_poller_old_writer_and_bad_files(self):
        for changes, expected in [({'observedAt': 1}, 'unknown'), ({'pid': 0}, 'unknown'),
                                  ({'progressAge': 91}, 'degraded'), ({'progressAge': None}, 'degraded')]:
            with patch.dict(self.pulse, changes):
                self.verdict(expected)
        with patch.dict(self.platform, writer_start_time=1):
            self.verdict('unknown')
        with patch.dict(self.state, updated_at='2001-01-01T00:00:00+00:00'):
            self.verdict('unknown')
        (self.home / 'gateway/telegram-poll.json').write_text('{')
        self.assertEqual(reader.telegram_check(self.home, self.pid), ('unknown', None))

    def test_relay_and_socket_do_not_depend_on_dashboard(self):
        targets = ['studio.service', 'studio.socket', 'ui.service']
        checks = [dict(id=f'check-{i}', kind='systemd', scope='user', targets=[name]) for i, name in enumerate(targets)]
        reader.validate(dict(version=1, checks=checks))
        data = '\n\n'.join(f'Id={unit}\nLoadState=loaded\nActiveState=active\nSubState={state}'
                             for unit, state in zip(targets, ['dead', 'listening', 'running']))
        with patch.object(reader, 'command', return_value=data):
            self.assertEqual([x['state'] for x in reader.process_checks(checks, 'systemd', 'user')],
                             ['offline', 'online', 'online'])
        for target in ['../root', '/a/../b', '/etc/file\n', 'relative', '/']:
            with self.assertRaises(ValueError):
                reader.validate(dict(version=1, checks=[dict(checks[0], telegramHome=target)]))

    def test_lifecycle_wrapper_preserves_connection_and_isolates_telemetry_errors(self):
        class Adapter:
            pass

        class Lifecycle:
            async def _connect_adapter_bounded(self, adapter, platform, *, is_reconnect, initial):
                await asyncio.sleep(0)
                return (platform, is_reconnect, initial)

        async def exercise():
            plugin.install(Lifecycle, self.home)
            plugin.install(Lifecycle, self.home)
            adapter = Adapter()
            adapter.__dict__.update(self.adapter.__dict__)
            with patch.object(plugin, 'publish', side_effect=OSError) as publish:
                for name in ('other', 'telegram'):
                    result = await Lifecycle()._connect_adapter_bounded(adapter, name, is_reconnect=True, initial=False)
                    self.assertEqual(result, (name, True, False))
                self.assertEqual(publish.call_count, 1)
        with self.assertLogs('agentx.telegram_health', level='WARNING'):
            asyncio.run(exercise())
