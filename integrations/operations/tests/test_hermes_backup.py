"""Local-only tests for native backup failure classification."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from recovery_set.hermes import create_backup


class HermesBackupTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.artifacts = self.work / 'artifacts'
        self.artifacts.mkdir()
        self.runtime = dict(id='personal', command=['hermes'], home=str(self.work))
        self.output = self.artifacts / 'personal.zip'
        self.name = '.gateway_state_abc123xy.tmp'
        self.message = ("  Archive kept, but 1 file(s) could not be added:\n"
                        f"  {self.name}: [Errno 2] No such file or directory: '{self.work / self.name}'\n")

    def fail(self, args, log, env):
        self.assertEqual(env['HERMES_HOME'], str(self.work))
        self.assertFalse(self.output.exists())
        self.output.write_bytes(b'rejected')
        log.write_text(self.message)
        raise RuntimeError('native failure')

    def test_recreates_only_the_failed_zip_and_keeps_both_logs(self):
        other = self.artifacts / 'other.zip'
        other.write_bytes(b'unchanged')

        def invoke(args, log, env):
            if log.name == 'personal.log':
                self.fail(args, log, env)
            self.assertFalse(self.output.exists())
            log.write_text('successful')
            with zipfile.ZipFile(self.output, 'w') as archive:
                archive.writestr('data', 'whole')

        with patch('recovery_set.hermes.run', side_effect=invoke) as run:
            create_backup(self.runtime, self.work, self.artifacts)
        self.assertEqual([c.args[1].name for c in run.call_args_list], ['personal.log', 'personal-retry.log'])
        self.assertEqual(run.call_args_list[0].args[0], run.call_args_list[1].args[0])
        self.assertEqual(other.read_bytes(), b'unchanged')
        with zipfile.ZipFile(self.output) as archive:
            self.assertEqual(archive.read('data'), b'whole')

    def test_second_heartbeat_failure_stops_the_capture(self):
        with patch('recovery_set.hermes.run', side_effect=self.fail) as run:
            with self.assertRaisesRegex(RuntimeError, 'native failure'):
                create_backup(self.runtime, self.work, self.artifacts)
        self.assertEqual(run.call_count, 2)

    def test_ordinary_missing_data_and_ambiguous_errors_are_never_retried(self):
        msg = self.message
        for source in (msg.replace(self.name, 'memory.md'), msg.replace('1 file', '2 file'),
                       msg.replace('[Errno 2]', '[Errno 13]'), msg.replace(str(self.work), '/other'),
                       'unexpected', msg + 'other failure\n'):
            with self.subTest(source=source), patch('recovery_set.hermes.run', side_effect=self.fail) as run:
                self.message = source
                with self.assertRaisesRegex(RuntimeError, 'native failure'):
                    create_backup(self.runtime, self.work, self.artifacts)
                self.assertEqual(run.call_count, 1)
                self.assertEqual(self.output.read_bytes(), b'rejected')
                self.output.unlink()

    def test_malformed_second_archive_is_rejected(self):
        def retry(args, log, env):
            if log.name == 'personal.log':
                self.fail(args, log, env)
            self.output.write_bytes(b'incomplete')
        with patch('recovery_set.hermes.run', side_effect=retry):
            with self.assertRaises(zipfile.BadZipFile):
                create_backup(self.runtime, self.work, self.artifacts)
