"""Synthetic recovery clock and supervisor checks, with no native backup calls."""
import contextlib
from datetime import datetime
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from recovery_set import cli
from recovery_set.common import save


class CaptureScheduleTests(unittest.TestCase):
    def due(self, at, completed=None, **options):
        plan = {'timezone': 'America/New_York', 'hours': [6, 12, 18, 0], **options}
        return cli.capture_due({'captureSchedule': plan, 'minimumCaptureIntervalSeconds': 1},
                               {'completedAt': completed}, datetime.fromisoformat(at))

    def test_first_run_and_late_completion_do_not_shift_the_next_hour(self):
        self.assertTrue(self.due('2026-01-10T08:00:00-05:00'))
        late = '2026-01-10T08:35:00-05:00'
        self.assertFalse(self.due('2026-01-10T11:59:59-05:00', late))
        self.assertTrue(self.due('2026-01-10T12:00:00-05:00', late))
        self.assertFalse(self.due('2026-01-10T17:59:00-05:00', '2026-01-10T17:00:00Z'))

    def test_deferred_slot_retries_and_coalesces_missed_checks(self):
        old = '2026-01-08T16:00:00Z'
        for hour in [9, 10, 11]:
            self.assertTrue(self.due(f'2026-01-09T{hour:02}:00:00+00:00', old, hours=[4, 16]))
        self.assertFalse(self.due('2026-01-10T03:01:00-05:00', '2026-01-09T21:30:00Z', hours=[4, 16]))
        self.assertTrue(self.due('2026-01-10T03:01:00-05:00', '2026-01-09T20:35:00Z', hours=[4, 16]))

    def test_early_completion_can_cover_only_the_nearby_slot(self):
        recent = '2026-01-10T16:35:00Z'
        self.assertTrue(self.due('2026-01-10T17:02:00+00:00', recent))
        self.assertFalse(self.due('2026-01-10T17:02:00+00:00', recent, acceptEarlyMinutes=60))
        self.assertTrue(self.due('2026-01-10T23:01:00+00:00', recent, acceptEarlyMinutes=60))

    def test_clock_changes_keep_one_local_occurrence(self):
        self.assertFalse(self.due('2026-03-08T06:59:59+00:00', '2026-03-07T08:00:00Z', hours=[2]))
        self.assertTrue(self.due('2026-03-08T07:00:00+00:00', '2026-03-07T08:00:00Z', hours=[2]))
        self.assertFalse(self.due('2026-11-01T06:15:00+00:00', '2026-11-01T05:30:00Z', hours=[1]))
        self.assertTrue(self.due('2026-07-01T10:00:00+00:00', '2026-07-01T04:30:00Z'))

    def test_invalid_schedule_cannot_trigger_even_the_first_capture(self):
        for bad in ({'hours': []}, {'hours': [True]}, {'hours': [24]}, {'hours': [2, 2]},
                    {'hours': ['9']}, {'hours': [-1]}, {'timezone': 'Invalid/Zone'},
                    {'acceptEarlyMinutes': 61}, {'acceptEarlyMinutes': -1}, {'minute': 15}):
            with self.subTest(bad=bad), self.assertRaises((ValueError, KeyError)):
                self.due('2026-01-10T12:01:00-05:00', **bad)

    def test_legacy_interval_includes_exact_age(self):
        latest = {'completedAt': '2026-01-10T06:35:00Z'}
        config = {'minimumCaptureIntervalSeconds': 21600}
        self.assertFalse(cli.capture_due(config, latest, datetime.fromisoformat('2026-01-10T12:34:59+00:00')))
        self.assertTrue(cli.capture_due(config, latest, datetime.fromisoformat('2026-01-10T12:35:00+00:00')))

    def test_unscheduled_tick_still_checks_critical_changes(self):
        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()):
            root = Path(tmp) / 'private'
            root.mkdir()
            config = root / 'config.json'
            save(config, {'version': 1, 'root': str(root), 'refreshOnCriticalChange': True,
                          'captureSchedule': {'hours': [0], 'timezone': 'UTC'}})
            save(root / 'latest.private.json', {'completedAt': cli.now(),
                                                  'criticalFingerprint': cli.fingerprint_hash({'v': 1})})
            with patch.object(cli, 'capture', return_value={'artifacts': []}) as capture, \
                    patch.object(cli, 'shared_fingerprint', side_effect=[{'v': 1}, {'v': 2}]):
                for expected in ['unchanged', 'captured']:
                    request = str(uuid.uuid4())
                    self.assertEqual(cli.main(['capture', '--config', str(config), '--request-id', request]), 0)
                    receipt = json.loads((root / 'capture-latest.private.json').read_text())
                    self.assertEqual(receipt['attemptState'], expected)
                capture.assert_called_once_with(json.loads(config.read_text()), request)

    def test_preparing_predecessor_defers_only_new_unstarted_check_until_resolved(self):
        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()):
            root = Path(tmp) / 'private'
            config = root / 'config.json'
            save(config, {'version': 1, 'root': str(root)})
            previous, check, retry = (str(uuid.uuid4()) for _ in range(3))
            prior = root / 'runs' / previous / 'capture.private.json'
            active = root / 'active.private.json'
            save(active, {'requestId': previous})
            save(prior, {'requestId': previous, 'state': 'preparing'})

            def run(key):
                return cli.main(['capture', '--config', str(config), '--request-id', key])

            with patch.object(cli, 'capture', return_value={'artifacts': []}) as capture:
                self.assertEqual(run(check), 0)
                result = cli.read(root / 'capture-latest.private.json')
                self.assertEqual((result['attemptState'], result['attemptVerified']), ('deferred', False))
                self.assertEqual((result['previousRequestId'], result['requestId']), (previous, check))
                self.assertEqual(cli.read(active), {'requestId': previous})
                self.assertFalse((root / 'runs' / check).exists())
                self.assertEqual(run(previous), 3)
                (root / 'runs' / check).mkdir()
                self.assertEqual(run(check), 3)
                save(prior, {'requestId': previous, 'state': 'unknown'})
                self.assertEqual(run(retry), 3)
                capture.assert_not_called()
                save(prior, {'requestId': previous, 'state': 'failed'})
                self.assertEqual(run(retry), 0)
                capture.assert_called_once_with(cli.read(config), retry)
