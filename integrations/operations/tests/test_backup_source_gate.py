import io
import json
import unittest
from unittest.mock import patch

from host_jobs import schedule


class TestBackupSourceGate(unittest.TestCase):
    job = {"gate": {"type": "core-backup", "url": "http://invalid.example/status"}}
    completion = "2026-08-29T09:05:00.000Z"

    def test_only_real_zoned_completion_can_admit_a_copy(self):
        for value in (None, "", "invalid", "2026-08-29", "1970-01-01T00:00:00.000Z", self.completion):
            with self.subTest(value=value):
                body = {"config": {"policyEvidence": {"schedule": {"lastSuccessAt": value}}}}
                with patch.object(schedule, "urlopen", return_value=io.StringIO(json.dumps(body))):
                    result = schedule.source_marker(self.job)
                self.assertEqual(result["ready"], value == self.completion)
                if result["ready"]:
                    self.assertEqual(result["sourceAt"], self.completion)

    def test_outage_reuses_only_a_valid_cached_completion(self):
        for value in (None, "1970-01-01T00:00:00.000Z", self.completion):
            with self.subTest(value=value):
                previous = {"ready": True, "marker": "cached", "sourceAt": value}
                with patch.object(schedule, "urlopen", side_effect=OSError("offline")):
                    result = schedule.source_marker(self.job, previous)
                self.assertEqual(result["ready"], value == self.completion)
                self.assertEqual(result.get("cached", False), value == self.completion)
