from datetime import datetime, timedelta, timezone
from pathlib import Path
import json
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from host_jobs import reports, schedule
from host_jobs.store import JobError, save
from host_jobs.supervisor import Supervisor
from host_jobs.worker import Worker


class ReportTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.worker = Worker(self.root / "worker")
        self.name = "shared-drive-janitor-assessment"
        self.cfg = {"version": 1, "revision": 1, "hosts": {"local": {"label": "Server", "transport": "local",
                    "stateRoot": str(self.worker.store.root)}}, "jobs": [{"id": self.name, "hostId": "local",
                    "kind": "scheduled-report", "name": "Report", "enabled": False, "timeoutSeconds": 200,
                    "schedule": {"type": "daily", "at": "03:00", "timezone": "America/Toronto"}}]}
        save(self.root / "config.json", self.cfg)
        self.settings = {"chatId": "-99", "topicId": 6, "accountId": "default", "tokenFile": "/private"}
        path = self.root / "private.json"
        save(path, self.settings)
        self.options = {"supervisorRoot": str(self.root), "report": self.name, "openclaw": "cli",
                        "legacyJobId": "old", "deliveryConfig": str(path)}
        save(self.worker.store.config_path, {"version": 1, "jobs": [
            {"id": self.name, "kind": "scheduled-report", "options": self.options, "timeoutSeconds": 30}]})
        self.supervisor = Supervisor(self.root, launcher=lambda r: self.supervisor.execute(r["requestId"]),
                                     remote=self.remote)
        self.calls = []
        self.render = self.enterContext(patch.object(reports, "render", return_value="private output"))
        self.owner = self.enterContext(patch.object(reports, "validate_owner"))
        self.telegram = self.enterContext(patch.object(reports, "telegram", side_effect=self.send))

    def remote(self, host, verb, identifier=None, request_id=None, **kwargs):
        if verb == "inventory":
            return []
        if verb == "status":
            return self.worker.status(request_id)
        return self.worker.run(identifier, request_id)

    def send(self, options, settings, text, preview):
        if preview:
            return {"checked": True}
        self.calls.append(text)
        return {"messageId": len(self.calls)}

    def test_standalone_janitor_still_requires_supervision_and_silence(self):
        job = self.worker.store.config()
        job["jobs"][0]["options"] = dict(ownership="operations", supervisorRoot=str(self.root), report=self.name)
        save(self.worker.store.config_path, job)
        self.cfg["jobs"][0]["deliveryMuted"] = True
        save(self.root / "config.json", self.cfg)
        receipt = self.due()
        self.assertEqual(receipt["state"], "completed")
        self.render.assert_called_once()
        self.owner.assert_not_called()
        self.telegram.assert_not_called()

    def test_standalone_janitor_rejects_unmuted_dispatch(self):
        job = self.worker.store.config()
        job["jobs"][0]["options"] = dict(ownership="operations", supervisorRoot=str(self.root), report=self.name)
        save(self.worker.store.config_path, job)
        self.assertEqual(self.due()["state"], "failed")
        self.render.assert_not_called()
        self.telegram.assert_not_called()

    def install_operations_report(self, muted=False):
        self.name = "weekly-review"
        self.cfg["jobs"][0].update(id=self.name, deliveryMuted=muted)
        save(self.root / "config.json", self.cfg)
        cfg = self.worker.store.config()
        self.options = dict(ownership="operations", supervisorRoot=str(self.root), report=self.name,
                            deliveryIdentity={k: self.settings[k] for k in ("accountId", "chatId", "topicId")},
                            deliveryConfig=str(self.root / "private.json"))
        cfg["jobs"][0].update(id=self.name, options=self.options)
        save(self.worker.store.config_path, cfg)

    def test_operations_report_validates_recipient_without_legacy_cli(self):
        self.install_operations_report()
        receipt = self.supervisor.start(self.name, str(uuid.uuid4()))
        self.assertTrue(receipt["metrics"]["manualPreview"])
        self.assertEqual(self.calls, [])
        self.assertTrue(self.due()["metrics"]["delivered"])
        self.assertEqual(self.calls, ["private output"])
        self.owner.assert_not_called()

    def test_operations_report_preserves_mute_and_ownership_fence(self):
        self.install_operations_report(muted=True)
        self.assertTrue(self.due()["metrics"]["deliveryMuted"])
        self.telegram.assert_not_called()
        self.owner.assert_not_called()

    def test_operations_report_rejects_mixed_ownership(self):
        self.install_operations_report()
        self.cfg["jobs"][0]["legacyTask"] = "old"
        save(self.root / "config.json", self.cfg)
        self.assertEqual(self.due()["code"], "REPORT_POLICY_INVALID")
        self.render.assert_not_called()
        self.telegram.assert_not_called()

    def test_operations_rechecks_recipient_after_render(self):
        self.install_operations_report()
        def change(*_args):
            save(self.root / "private.json", dict(self.settings, topicId=123))
            return "report"
        self.render.side_effect = change
        self.assertEqual(self.due()["code"], "REPORT_OWNER_MISMATCH")
        self.assertEqual(self.calls, [])

    def due(self):
        self.supervisor.patch(self.name, 1, {"enabled": True})
        state = self.supervisor.store.state()
        state["jobs"][self.name]["lastDueAt"] = (datetime.now(timezone.utc) - timedelta(days=2)).isoformat()
        save(self.supervisor.store.state_path, state)
        self.supervisor.tick()
        return self.supervisor.status()["jobs"][0]["lastScheduledRun"]

    def test_preview_never_delivers_or_overwrites_the_scheduled_evidence(self):
        first = self.supervisor.start(self.name, str(uuid.uuid4()))
        self.assertTrue(first["metrics"]["manualPreview"])
        self.assertTrue(self.render.call_args.args[-1])
        self.assertEqual(self.calls, [])
        scheduled = self.due()
        self.assertTrue(scheduled["metrics"]["delivered"])
        self.assertFalse(self.render.call_args.args[-1])
        self.assertEqual(self.calls, ["private output"])
        self.supervisor.start(self.name, str(uuid.uuid4()))
        snapshot = self.supervisor.status()
        self.assertEqual(snapshot["jobs"][0]["lastScheduledRun"], scheduled)
        self.assertNotIn("private", json.dumps(snapshot))
        self.assertEqual(self.calls, ["private output"])

    def set_muted(self, value):
        cfg = self.supervisor.store.config()
        cfg["jobs"][0]["deliveryMuted"] = value
        save(self.supervisor.store.config_path, cfg)

    def test_muted_run_generates_once_and_unmuting_never_replays_it(self):
        self.set_muted(True)
        self.assertTrue(self.supervisor.status()["jobs"][0]["deliveryMuted"])
        result = self.due()
        self.assertEqual(result["state"], "completed")
        self.assertTrue(result["metrics"]["deliveryMuted"])
        for key in ("delivered", "manualPreview", "suppressed"):
            self.assertFalse(result["metrics"][key])
        self.assertFalse(self.render.call_args.args[-1])
        for invalid in [{"deliveryMuted": "false"}, {"deliveryMuted": False, "enabled": True}]:
            with self.assertRaises(JobError):
                self.supervisor.patch(self.name, 2, invalid)
        self.supervisor.patch(self.name, 2, {"deliveryMuted": False})
        self.supervisor.tick()
        self.assertEqual(self.worker.run(self.name, result["requestId"])["state"], "completed")
        self.assertEqual(self.worker.store.record(result["requestId"])["acks"], [])
        self.render.assert_called_once()
        self.telegram.assert_not_called()
        self.assertFalse(self.supervisor.status()["jobs"][0]["deliveryMuted"])

    def test_mute_during_generation_stops_the_pending_delivery(self):
        def generating(*args):
            self.set_muted(True)
            return "report"
        self.render.side_effect = generating
        self.assertTrue(self.due()["metrics"]["deliveryMuted"])
        self.assertFalse(self.calls)

    def test_mute_after_first_part_preserves_its_ack_without_replaying(self):
        self.render.return_value = "x" * 5000
        def interrupt(*args):
            if not args[-1]:
                self.set_muted(True)
            return self.send(*args)
        self.telegram.side_effect = interrupt
        result = self.due()
        self.assertEqual(result["state"], "unknown")
        self.supervisor.tick()
        self.assertEqual(self.worker.store.record(result["requestId"])["acks"], [1])
        self.assertEqual(len(self.calls), 1)

    def test_muted_failures_do_not_emit_alerts_even_when_unmuted_later(self):
        self.cfg["jobs"][0].update(deliveryMuted=True, failureAlert={"node": "node", "config": "private"})
        save(self.supervisor.store.config_path, self.cfg)
        self.render.side_effect = JobError("FAILED", "error")
        self.due()
        state = self.supervisor.store.state()
        state["jobs"][self.name]["consecutiveFailures"] = 2
        save(self.supervisor.store.state_path, state)
        with patch("host_jobs.health.subprocess.run") as send:
            self.supervisor.tick()
            self.set_muted(False)
            self.supervisor.tick()
            send.assert_not_called()

    def test_legacy_silence_requires_an_explicit_policy(self):
        cfg = self.worker.store.config()
        cfg["jobs"][0]["options"]["legacyDeliveryMode"] = "none"
        save(self.worker.store.config_path, cfg)
        self.assertEqual(self.due()["code"], "REPORT_POLICY_INVALID")
        self.render.assert_not_called()
        self.telegram.assert_not_called()

    def test_replay_and_racing_tick_with_new_uuid_cannot_repeat_the_scan(self):
        result = self.due()
        rid = result["requestId"]
        self.assertEqual(self.supervisor.start(self.name, rid), result)
        self.assertEqual(self.worker.run(self.name, rid)["state"], "completed")
        self.supervisor.tick()
        with self.assertRaisesRegex(JobError, "No new report"):
            self.supervisor.start(self.name, str(uuid.uuid4()), trigger="scheduled", due_at=result["dueAt"])
        self.render.assert_called_once()
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.worker.store.record(rid)["acks"], [1])
        self.assertEqual(self.owner.call_count, 2)

    def test_unconfirmed_part_stays_unknown_and_never_sends_again(self):
        self.render.return_value = "🚀" * 2200
        self.telegram.side_effect = [{"checked": True}, {"messageId": 77}, subprocess.TimeoutExpired("send", 22)]
        result = self.due()
        self.assertEqual(result["state"], "unknown")
        self.assertEqual(result["code"], "REPORT_DELIVERY_UNKNOWN")
        rid = result["requestId"]
        self.assertEqual(self.worker.store.record(rid)["acks"], [77])
        self.supervisor.tick()
        self.supervisor.reconcile(rid)
        self.worker.run(self.name, rid)
        with self.assertRaises(JobError):
            self.supervisor.start(self.name, str(uuid.uuid4()))
        self.assertEqual(self.telegram.call_count, 3)

    def test_first_part_refusal_is_a_proven_failure_without_a_retry(self):
        self.telegram.side_effect = [{"checked": True}, {"refused": True}]
        result = self.due()
        self.assertEqual((result["state"], result["code"]), ("failed", "REPORT_REFUSED"))
        self.supervisor.tick()
        self.assertEqual(self.telegram.call_count, 2)
        self.assertEqual(self.supervisor.status()["jobs"][0]["failureCount"], 1)

    def test_partial_delivery_stays_fenced_even_after_explicit_rejection(self):
        self.render.return_value = "x" * 6000
        self.telegram.side_effect = [{"checked": True}, {"messageId": 77}, {"refused": True}]
        result = self.due()
        self.assertEqual(result["state"], "unknown")
        self.assertEqual(self.worker.store.record(result["requestId"])["acks"], [77])

    def test_line_and_unicode_boundaries_preserve_content(self):
        body = "Rapport\n" + "• point\n" * 515 + "🌲" * 5000
        chunks = list(reports.parts(body))
        self.assertEqual("".join(chunks), body)
        self.assertTrue(all(0 < len(x.encode("utf-16-le")) <= 8192 for x in chunks))

    def test_empty_exception_notice_is_suppressed(self):
        self.render.return_value = ""
        result = self.due()
        self.assertTrue(result["metrics"]["suppressed"])
        self.assertFalse(result["metrics"]["delivered"])
        self.assertEqual(self.calls, [])

    def test_guard_runs_before_scan_and_again_before_delivery(self):
        for phase in ["initial", "final"]:
            self.owner.side_effect = ([None] if phase == "final" else []) + [JobError("ACTIVE", "old")]
            if phase == "initial":
                result = self.due()
                self.render.assert_not_called()
            else:
                self.cfg["revision"] = 1
                save(self.supervisor.store.config_path, self.cfg)
                # A failed delivery may not regenerate the same occurrence.
                result = self.due()
                self.render.assert_called_once()
            self.assertEqual(result["state"], "failed")
            self.assertFalse(self.calls)

    def test_manual_preview_failure_never_increments_automatic_failures(self):
        self.render.side_effect = JobError("FAILED", "error")
        self.due()
        self.supervisor.start(self.name, str(uuid.uuid4()))
        self.assertEqual(self.supervisor.status()["jobs"][0]["failureCount"], 1)
        self.render.side_effect = None
        self.supervisor.start(self.name, str(uuid.uuid4()))
        self.assertEqual(self.supervisor.status()["jobs"][0]["failureCount"], 1)

    def test_native_job_cannot_self_authorize_or_change_installed_schedule(self):
        direct = self.worker.run(self.name, str(uuid.uuid4()))
        self.assertEqual(direct["code"], "REPORT_DISPATCH_INVALID")
        with self.assertRaises(JobError):
            self.supervisor.patch(self.name, 1, {"schedule": {"type": "daily", "at": "01:00"}})
        self.supervisor.patch(self.name, 1, {"enabled": True})
        self.supervisor.tick()
        self.render.assert_not_called()

    def test_weekdays_and_weekly_survive_dst(self):
        for day, friday, monday in [("2026-03-08", "2026-03-06T13:00:00Z", "2026-03-09T12:00:00Z"),
                                    ("2026-11-01", "2026-10-30T12:00:00Z", "2026-11-02T13:00:00Z")]:
            cadence = dict(type="weekdays", timezone="America/Toronto", at="08:00")
            at = schedule.instant(day + "T18:00:00Z")
            self.assertEqual(schedule.window(cadence, at), (schedule.instant(friday), schedule.instant(monday)))
            self.assertEqual(schedule.window(dict(cadence, type="weekly", weekday=0), at)[1], schedule.instant(monday))
            self.assertEqual(schedule.window(cadence, schedule.instant(monday))[0], schedule.instant(monday))


class LegacyGuardTests(unittest.TestCase):
    @patch.object(reports.subprocess, "run")
    def test_wrong_recipient_or_overlapping_owner_fails_closed(self, run):
        due = datetime.now(timezone.utc)
        options = {"legacyJobId": "old", "openclaw": "cli", "report": "job"}
        settings = {"chatId": "-1", "topicId": 3, "accountId": "default"}
        current = {"id": "old", "name": "job", "enabled": False, "state": {},
                   "delivery": dict(mode="announce", channel="telegram", to="-1", threadId=3)}
        run.return_value = Mock(stdout=json.dumps(current))
        reports.validate_owner(options, settings, due)
        silent = dict(current, delivery=dict(current["delivery"], mode="none"))
        run.return_value = Mock(stdout=json.dumps(silent))
        with self.assertRaises(JobError):
            reports.validate_owner(options, settings, due)
        reports.validate_owner(dict(options, legacyDeliveryMode="none"), settings, due)
        for change in [dict(enabled=True), dict(state={"runningAtMs": 1}),
                       dict(state={"lastRunAtMs": due.timestamp()*1000}),
                       dict(delivery=dict(current["delivery"], threadId=1))]:
            run.return_value = Mock(stdout=json.dumps({**current, **change}))
            with self.assertRaises(JobError):
                reports.validate_owner(options, settings, due)
