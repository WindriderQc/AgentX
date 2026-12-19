from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
import sys
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from host_jobs import triage_health
from host_jobs.store import JobError, save, Store


class Watchdog(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store(tmp.name)
        self.at = datetime.now(timezone.utc)
        self.job = dict(kind="gmail-triage", id="inbox", enabled=True, schedule=dict(type="interval", minutes=60))
        self.cfg = dict(version=1, revision=4, jobs=[self.job])
        save(self.store.config_path, self.cfg)

    def test_due_window_and_idempotence(self):
        for _ in range(2):
            triage_health.set_cadence(self.store, "inbox", 5, self.at)
        self.assertEqual(self.store.config()["revision"], 5)
        self.assertEqual(self.store.state()["jobs"]["inbox"]["lastDueAt"], self.at.isoformat())
        self.assertEqual(self.store.config()["jobs"][0]["schedule"]["minutes"], 5)

    def test_never_resume_or_edit_another_job(self):
        self.job["enabled"] = False
        save(self.store.config_path, self.cfg)
        triage_health.set_cadence(self.store, "inbox", 5, self.at)
        self.assertEqual(self.cfg, self.store.config())
        self.job["kind"] = "secretary-health"
        save(self.store.config_path, self.cfg)
        with self.assertRaises(JobError):
            triage_health.set_cadence(self.store, "inbox", 5, self.at)

    def test_pending_mail_evidence_or_journal_accelerate(self):
        probe = Mock()
        args = Mock(audit_log="audit", evidence_status="status")
        probe.run_probe.return_value = 0
        probe.check_evidence_health.return_value = False
        probe.read_audit_records.return_value = []
        self.assertEqual(triage_health.check(args, probe), 60)
        probe.check_evidence_health.return_value = True
        probe.catchup_running.return_value = False
        self.assertEqual(triage_health.check(args, probe), 5)
        probe.catchup_running.return_value = True
        self.assertEqual(triage_health.check(args, probe), 60)
        probe.read_audit_records.return_value = [{"tool": "gmail_secretary_backlog_next", "journalPending": 1}]
        self.assertEqual(triage_health.check(args, probe), 5)
