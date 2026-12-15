import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('identity', Path(__file__).resolve().parents[1] / 'coding_process_identity.py')
identity = importlib.util.module_from_spec(spec)
spec.loader.exec_module(identity)


class InstallationProcessesTest(unittest.TestCase):
    def test_executable_and_script_paths_match_but_embedded_command_text_does_not(self):
        with tempfile.TemporaryDirectory() as t:
            proc = Path(t)
            for pid, exe, args in [(1, '/isolated/bin/server', ['server']),
                                   (2, '/usr/bin/python3', ['python3', '-c', "root='/isolated'; print(root)"]),
                                   (3, '/usr/bin/python3', ['python3', '/isolated/bin/control.py']),
                                   (4, '/isolated-other/server', ['server'])]:
                p = proc / str(pid); p.mkdir(); (p / 'exe').symlink_to(exe)
                (p / 'cmdline').write_bytes(b'\0'.join(x.encode() for x in args))
            self.assertEqual([x['pid'] for x in identity.installation_processes('/isolated', proc)], [1, 3])

    def test_disappearing_process_is_not_a_live_match(self):
        with tempfile.TemporaryDirectory() as t:
            (Path(t) / '1').mkdir()
            self.assertEqual(identity.installation_processes('/isolated', t), [])

    def test_unreadable_own_process_does_not_prove_termination(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as t:
            (Path(t) / '1').mkdir()
            with patch.object(os, 'readlink', side_effect=PermissionError('uncertain')):
                with self.assertRaises(PermissionError): identity.installation_processes('/isolated', t)

    def unreadable(self, proc, pid, group, args):
        p = proc / str(pid); p.mkdir()
        (p / 'cgroup').write_text(f'0::{group}\n')
        (p / 'cmdline').write_bytes(b'\0'.join(x.encode() for x in args))

    def scan(self, proc, groups):
        from unittest.mock import patch
        with patch.object(os, 'readlink', side_effect=PermissionError('protected')):
            return identity.installation_processes('/isolated', proc, launch_cgroups=groups)

    def test_unreadable_process_outside_the_launch_group_is_not_this_launch(self):
        with tempfile.TemporaryDirectory() as t:
            self.unreadable(Path(t), 1, '/user.slice/init.scope', ['manager', '--user'])
            self.assertEqual(self.scan(Path(t), ['/user.slice/run-7.scope']), [])
            # No launch at all: nothing can be uncertain on account of a launch.
            self.assertEqual(self.scan(Path(t), []), [])

    def test_unreadable_process_inside_the_launch_group_stays_uncertain(self):
        for group in ['/user.slice/run-7.scope', '/user.slice/run-7.scope/child']:
            with tempfile.TemporaryDirectory() as t:
                self.unreadable(Path(t), 1, group, ['server'])
                with self.assertRaises(PermissionError): self.scan(Path(t), ['/user.slice/run-7.scope'])

    def test_similar_group_name_is_not_inside_the_launch_group(self):
        with tempfile.TemporaryDirectory() as t:
            self.unreadable(Path(t), 1, '/user.slice/run-70.scope', ['manager'])
            self.assertEqual(self.scan(Path(t), ['/user.slice/run-7.scope']), [])

    def test_unreadable_process_outside_the_group_still_matches_by_argument(self):
        with tempfile.TemporaryDirectory() as t:
            self.unreadable(Path(t), 1, '/user.slice/init.scope', ['python3', '/isolated/bin/control.py'])
            self.assertEqual(self.scan(Path(t), ['/user.slice/run-7.scope']), [{'pid': 1, 'executable': None}])

    def test_unreadable_process_without_a_unified_group_stays_uncertain(self):
        with tempfile.TemporaryDirectory() as t:
            self.unreadable(Path(t), 1, '', ['manager'])
            (Path(t) / '1' / 'cgroup').write_text('1:name=systemd:/user.slice\n')
            with self.assertRaises(RuntimeError): self.scan(Path(t), ['/user.slice/run-7.scope'])

    def test_process_cgroup_reads_this_process(self):
        self.assertTrue(identity.process_cgroup(os.getpid()).startswith('/'))


if __name__ == '__main__': unittest.main()
