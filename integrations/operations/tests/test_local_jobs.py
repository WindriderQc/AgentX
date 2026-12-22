"""Exercise the local supervisor and worker with synthetic effects only."""
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from host_jobs import handlers
from host_jobs.local_jobs import confirmed_triage_failure
from host_jobs.store import JobError, LOCAL_WRAPPERS, save
from host_jobs.supervisor import Supervisor
from host_jobs.worker import Worker


def identity():
    return str(uuid.uuid4())


TRIAGE_FAILURE = {"kind": "gmail-triage", "verified": False, "state": "failed",
                  "phase": "review-validation", "pendingWrite": False, "pendingModel": False}


def failure_output(exit_code=3, **fields):
    receipt = {**TRIAGE_FAILURE, **fields}
    return f"print(json.dumps(dict({receipt!r}, requestId=request)))\nsys.exit({exit_code})"


class LocalJobTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.executable = self.root / "private wrapper"
        self.calls = self.root / "calls"
        self.worker = Worker(self.root / "worker")
        self.host = {"label": "Local", "transport": "local", "root": str(Path(__file__).resolve().parents[1]),
                     "python": sys.executable, "stateRoot": str(self.worker.store.root)}
        self.supervisor = Supervisor(self.root, launcher=lambda row: self.supervisor.execute(row["requestId"]))

    def install(self, kind="gmail-triage", body=None, endpoint=None):
        self.job = {"id": kind, "name": "Test job", "kind": kind, "hostId": "local", "enabled": True,
                    "schedule": {"type": "daily", "at": "06:00", "timezone": "UTC"}, "timeoutSeconds": 12}
        self.config = {"version": 1, "revision": 1, "hosts": {"local": self.host}, "jobs": [self.job]}
        save(self.root / "config.json", self.config)
        options = {"supervisorRoot": str(self.root)}
        if kind in LOCAL_WRAPPERS:
            options["executable"] = str(self.executable)
            self.executable.write_text(
                f"#!{sys.executable}\nimport json, os, sys\n"
                "assert len(sys.argv) == 1\n"
                "request = os.environ['AGENTX_OPERATION_REQUEST_ID']\n"
                f"with open({str(self.calls)!r}, 'a') as out: print(request, file=out)\n"
                "print('private diagnostic', file=sys.stderr)\n"
                + (body or f"print(json.dumps(dict(requestId=request, kind={kind!r}, verified=True)))") + "\n")
            self.executable.chmod(0o700)
        else:
            options["endpoint"] = endpoint
        self.worker_job = {"id": kind, "kind": kind, "options": options, "timeoutSeconds": 10}
        save(self.worker.store.config_path, {"version": 1, "jobs": [self.worker_job]})

    def due(self):
        state = self.supervisor.store.state()
        own = state["jobs"].setdefault(self.job["id"], {})
        own["lastDueAt"] = (datetime.now(timezone.utc) - timedelta(days=2)).isoformat()
        save(self.supervisor.store.state_path, state)
        self.supervisor.tick()
        return self.supervisor.status()["jobs"][0]["lastScheduledRun"]

    def tick_at(self, at):
        with patch("host_jobs.supervisor.datetime") as clock, patch("host_jobs.supervisor.now", return_value=at.isoformat()):
            clock.now.return_value = at
            self.supervisor.tick()

    def finance(self, status=200, body=None):
        calls = []

        class Core(BaseHTTPRequestHandler):
            def do_GET(self):
                calls.append((self.command, self.path))
                self.send_response(status)
                if status == 302:
                    self.send_header("Location", "/api/finance/alerts/report")
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.end_headers()
                self.wfile.write(json.dumps(body).encode("utf-8"))

            do_POST = do_GET

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Core)
        thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.install("finance-alert-refresh", endpoint=f"http://127.0.0.1:{server.server_port}")
        return calls

    def test_refresh_only_gets_pending_and_active_alerts_without_report_or_data_in_logs(self):
        calls = self.finance(body={"status": "success", "data": {
            "alerts": [{"title": "private data", "acknowledgedAt": None}], "total": 1, "truncated": False}})
        result = self.due()
        self.assertEqual(result["state"], "completed")
        self.assertEqual(result["metrics"], {"verified": True, "noModelCall": True})
        self.supervisor.start(self.job["id"], result["requestId"])
        self.worker.run(self.job["id"], result["requestId"])
        self.assertEqual(calls, [("GET", "/api/finance/alerts")])
        self.assertNotIn("private", json.dumps(self.supervisor.status()))
        for path in (self.worker.store.root / "private-logs").iterdir():
            self.assertNotIn("private", path.read_text())

    def test_redirect_does_not_reach_report_and_uncertain_refresh_is_never_retried(self):
        calls = self.finance(status=302, body={"message": "private"})
        result = self.supervisor.start(self.job["id"], identity(), revision=1)
        self.assertEqual(result["state"], "unknown")
        self.supervisor.reconcile(result["requestId"])
        self.supervisor.tick()
        with self.assertRaises(JobError):
            self.supervisor.start(self.job["id"], identity())
        self.assertEqual(calls, [("GET", "/api/finance/alerts")])

    def test_bad_core_receipt_does_not_claim_success(self):
        calls = self.finance(body={"status": "success", "data": {"alerts": [], "total": 1, "truncated": False}})
        self.assertEqual(self.due()["state"], "unknown")
        self.assertEqual(calls, [("GET", "/api/finance/alerts")])

    def test_wrapper_dispatches_once_per_occurrence_with_only_verified_public(self):
        for kind in sorted(LOCAL_WRAPPERS):
            with self.subTest(kind=kind):
                self.install(kind)
                self.supervisor.tick()
                self.assertFalse(self.calls.exists())
                result = self.due()
                self.assertEqual(result["state"], "completed")
                self.assertEqual(result["metrics"], {"verified": True})
                request_id = result["requestId"]
                self.assertEqual(self.worker.run(kind, request_id)["state"], "completed")
                self.assertEqual(self.supervisor.start(kind, request_id), result)
                self.supervisor.tick()
                with self.assertRaisesRegex(JobError, "No new"):
                    self.supervisor.start(kind, identity(), trigger="scheduled", due_at=result["dueAt"])
                self.assertEqual(self.calls.read_text().splitlines(), [request_id])
                self.assertNotIn("private", json.dumps(self.supervisor.status()))
                self.calls.unlink()

    def test_direct_dispatch_manual_launch_and_cadence_overrides_are_refused(self):
        for kind in LOCAL_WRAPPERS:
            self.install(kind)
            with self.assertRaisesRegex(JobError, "did not authorize"):
                self.worker.run(kind, identity())
            with self.assertRaisesRegex(JobError, "only accepts"):
                self.supervisor.start(kind, identity())
            with self.assertRaisesRegex(JobError, "installed schedule"):
                self.supervisor.patch(kind, 1, {"schedule": {"type": "interval", "minutes": 5}})
            self.supervisor.patch(kind, 1, {"enabled": False})
            with self.assertRaisesRegex(JobError, "paused"):
                self.supervisor.start(kind, identity(), trigger="scheduled")
            self.supervisor.patch(kind, 2, {"enabled": True})
            self.supervisor.tick()
            self.assertFalse(self.calls.exists())

    def test_local_wrapper_reports_only_the_quarantine_count(self):
        self.install("local-wrapper", 'print(json.dumps(dict(kind="local-wrapper", requestId=request, '
                                      'verified=True, telegramQuarantined=3)))')
        result = self.due()
        self.assertEqual(result["state"], "completed")
        self.assertEqual(result["metrics"], {"verified": True, "telegramQuarantined": 3})
        self.assertEqual(self.supervisor.status()["history"][0]["metrics"], result["metrics"])
        self.assertNotIn("private", json.dumps(self.supervisor.status()))

    def test_quarantine_count_is_bounded_and_requires_a_strict_wrapper_receipt(self):
        request = identity()
        job = {"kind": "local-wrapper"}
        valid = {**job, "requestId": request, "verified": True, "telegramQuarantined": 0}
        for count in (0, 1_000_000):
            raw = json.dumps({**valid, "telegramQuarantined": count})
            self.assertEqual(handlers.metrics(job, None, raw, request), {"verified": True, "telegramQuarantined": count})
        for extra in [{"telegramQuarantined": value} for value in (True, False, -1, 1_000_001, 1.0, "1", None, [])] + [
                {"requestId": identity()}, {"verified": 1}, {"verified": False}, {"chatId": 42}, {"kind": "other"}]:
            with self.subTest(extra=extra), self.assertRaises(JobError):
                handlers.metrics(job, None, json.dumps({**valid, **extra}), request)
        with self.assertRaises(JobError):
            handlers.metrics(job, None, json.dumps(valid)[:-1] + ', "telegramQuarantined": 2}', request)
        for kind in ("gmail-triage", "memory-review-synthesis", "finance-alert-refresh"):
            with self.subTest(kind=kind), self.assertRaises(JobError):
                handlers.metrics({"kind": kind}, None, json.dumps({**valid, "kind": kind}), request)

    def test_refuses_same_id_with_another_kind_or_a_paused_dispatch(self):
        self.install()
        self.supervisor.launcher = lambda _record: None
        request = self.due()["requestId"]
        with self.assertRaisesRegex(JobError, "did not authorize"):
            self.worker.run(self.job["id"], request)
        record = self.supervisor.store.record(request)
        record.update(phase="dispatched", state="running")
        self.supervisor.store.write_record(record)
        self.worker_job["kind"] = "memory-review-synthesis"
        save(self.worker.store.config_path, {"version": 1, "jobs": [self.worker_job]})
        with self.assertRaisesRegex(JobError, "did not authorize"):
            self.worker.run(self.job["id"], request)
        self.worker_job["kind"] = self.job["kind"]
        save(self.worker.store.config_path, {"version": 1, "jobs": [self.worker_job]})
        self.supervisor.patch(self.job["id"], 1, {"enabled": False})
        with self.assertRaisesRegex(JobError, "did not authorize"):
            self.worker.run(self.job["id"], request)
        self.assertFalse(self.calls.exists())

    def test_config_cannot_supply_arguments_remote_targets_or_untrusted_commands(self):
        self.install()
        self.host["transport"] = "ssh"
        save(self.root / "config.json", self.config)
        with self.assertRaisesRegex(JobError, "local worker"):
            self.supervisor.start(self.job["id"], identity(), trigger="scheduled")
        self.executable.chmod(0o777)
        for options in [{"executable": "relative"}, {"executable": str(self.executable)},
                        {"executable": str(self.executable), "args": ["unexpected"]}]:
            self.worker_job["options"] = {"supervisorRoot": str(self.root), **options}
            with self.assertRaises(JobError):
                handlers.prepare(self.worker_job, identity())
        for endpoint in ["http://other.invalid:3180", "http://127.0.0.1:3180/api/finance/alerts/report",
                         "http://127.0.0.1:3180?all=true", "http://127.0.0.1:65536"]:
            self.install("finance-alert-refresh", endpoint=endpoint)
            with self.assertRaises(JobError):
                handlers.prepare(self.worker_job, identity())
        self.assertFalse(self.calls.exists())

    def test_invalid_proof_or_uncertain_exit_keeps_the_original_fence(self):
        for kind, body in [("memory-review-synthesis", "sys.exit(3)"), ("gmail-triage", "print('unverified')")]:
            self.install(kind, body)
            result = self.due()
            self.assertEqual(result["state"], "unknown")
            request_id = result["requestId"]
            self.supervisor.execute(request_id)
            self.supervisor.tick()
            self.worker.run(kind, request_id)
            with self.assertRaises(JobError):
                self.supervisor.start(kind, identity(), trigger="scheduled", due_at=result["dueAt"])
            self.assertEqual(self.calls.read_text().splitlines(), [request_id])
            self.calls.unlink()

    def test_known_pre_effect_refusal_is_a_failure_without_same_occurrence_retry(self):
        self.install(body="sys.exit(2)")
        result = self.due()
        self.assertEqual(result["state"], "failed")
        self.assertEqual(result["exitCode"], 2)
        self.supervisor.tick()
        self.assertEqual(self.calls.read_text().splitlines(), [result["requestId"]])
        self.assertEqual(self.supervisor.status()["jobs"][0]["failureCount"], 1)

    def test_installed_minutely_wrapper_runs_once_and_skips_paused_occurrences(self):
        self.install("local-wrapper")
        self.job.update(schedule=dict(type="interval", minutes=1))
        save(self.root / "config.json", self.config)
        at = datetime(2026, 2, 1, 12, 0, 15, tzinfo=timezone.utc)
        self.tick_at(at)
        self.assertFalse(self.calls.exists())
        self.tick_at(at + timedelta(minutes=1))
        self.tick_at(at + timedelta(minutes=1, seconds=20))
        self.assertEqual(len(self.calls.read_text().splitlines()), 1)
        self.assertEqual(self.supervisor.status()["jobs"][0]["lastScheduledRun"]["state"], "completed")
        self.supervisor.patch(self.job["id"], 1, {"enabled": False})
        self.supervisor.patch(self.job["id"], 2, {"enabled": True})
        with self.assertRaises(JobError):
            self.supervisor.patch(self.job["id"], 3, {"continueOnFailure": True})

    def test_verified_deferral_allows_next_occurrence_but_lost_proof_stays_fenced(self):
        self.install("local-wrapper", 'print(json.dumps(dict(kind="local-wrapper", requestId=request, state="deferred")))\nsys.exit(3)')
        at = datetime(2026, 2, 1, 12, tzinfo=timezone.utc)
        for day in range(5):
            self.tick_at(at + timedelta(days=day))
            self.tick_at(at + timedelta(days=day))
        row = self.supervisor.status()["jobs"][0]
        self.assertEqual((row["state"], row["lastRun"]["code"]), ("failed", "LOCAL_DEFERRED"))
        self.assertTrue(row["nextRunAt"])
        self.assertIsNone(row["lastSuccessAt"])
        self.assertEqual(len(self.calls.read_text().splitlines()), 4)
        self.executable.write_text(self.executable.read_text().replace("requestId=request", 'requestId="stale"'))
        self.tick_at(at + timedelta(days=5))
        self.tick_at(at + timedelta(days=6))
        self.assertEqual(self.supervisor.status()["jobs"][0]["state"], "unknown")
        self.assertEqual(len(self.calls.read_text().splitlines()), 5)

    def test_daytime_wrapper_skips_missed_night_and_rejects_late_worker(self):
        self.install("local-wrapper")
        self.job.update(schedule=dict(type="interval", minutes=30, activeHours=[4, 24],
                                      anchorAt="2020-01-01T00:01:00Z", timezone="UTC"))
        save(self.root / "config.json", self.config)
        self.supervisor.launcher = lambda _record: None
        midnight = datetime(2026, 2, 1, tzinfo=timezone.utc)
        self.tick_at(midnight - timedelta(hours=2))
        self.tick_at(midnight)
        self.tick_at(midnight + timedelta(hours=4))
        self.assertEqual(self.supervisor.status()["historyTotal"], 0)
        self.tick_at(midnight + timedelta(hours=4, minutes=1))
        receipt = self.supervisor.status()["jobs"][0]["lastScheduledRun"]
        self.assertEqual(receipt["state"], "accepted")
        request = receipt["requestId"]
        record = self.supervisor.store.record(request)
        record.update(state="running", phase="dispatched")
        self.supervisor.store.write_record(record)
        with patch("host_jobs.local_jobs.now", return_value=(midnight + timedelta(days=1)).isoformat()):
            with self.assertRaisesRegex(JobError, "did not authorize"):
                self.worker.run(self.job["id"], request)
        self.assertFalse(self.calls.exists())

    def test_installed_retry_policy_waits_for_next_occurrence_and_never_replaces_uncertainty(self):
        self.install("local-wrapper", "sys.exit(2)")
        self.job.update(continueOnFailure=True)
        save(self.root / "config.json", self.config)
        at = datetime(2026, 2, 1, 12, tzinfo=timezone.utc)
        for day in range(4):
            self.tick_at(at + timedelta(days=day))
            self.tick_at(at + timedelta(days=day))
        row = self.supervisor.status()["jobs"][0]
        self.assertEqual((row["state"], row["failureCount"]), ("failed", 3))
        self.assertTrue(row["nextRunAt"])
        self.assertNotIn("continueOnFailure", row)
        self.assertEqual(len(self.calls.read_text().splitlines()), 3)
        self.executable.write_text(self.executable.read_text().replace("sys.exit(2)", "sys.exit(3)"))
        self.tick_at(at + timedelta(days=4))
        self.tick_at(at + timedelta(days=5))
        row = self.supervisor.status()["jobs"][0]
        self.assertEqual(row["state"], "unknown")
        self.assertIsNone(row["nextRunAt"])
        self.assertEqual(len(self.calls.read_text().splitlines()), 4)
        self.assertEqual(self.calls.read_text().splitlines()[-1], row["lastScheduledRun"]["requestId"])

    def test_failure_limit_still_applies_to_other_wrappers(self):
        at = datetime(2026, 2, 1, 12, tzinfo=timezone.utc)
        for kind in ("local-wrapper", "gmail-triage"):
            self.install(kind, "sys.exit(2)")
            if kind == "gmail-triage":
                self.job.update(continueOnFailure=True)
                save(self.root / "config.json", self.config)
            for day in range(5):
                self.tick_at(at + timedelta(days=day))
            self.assertEqual(self.supervisor.status()["jobs"][0]["state"], "attention")
            self.assertEqual(len(self.calls.read_text().splitlines()), 3)
            self.calls.unlink()

    def test_lost_triage_failure_reply_is_reconciled_once_without_replaying(self):
        self.install(body=failure_output())
        original = self.supervisor.remote
        calls = []

        def lose_reply(host, verb, *args, **kwargs):
            if verb != "inventory":
                calls.append(verb)
            result = original(host, verb, *args, **kwargs)
            if verb == "run":
                raise JobError("NATIVE_OUTCOME_UNKNOWN", "Lost reply")
            return result

        self.supervisor.remote = lose_reply
        initial = self.due()
        self.assertEqual(initial["state"], "unknown")
        request = initial["requestId"]
        settled = self.supervisor.reconcile(request)
        self.assertEqual((settled["state"], settled["exitCode"], settled["code"], settled["metrics"]),
                         ("failed", 3, "TRIAGE_CONFIRMED_FAILURE", {}))
        self.assertEqual(self.supervisor.store.record(request)["phase"], "terminal")
        self.assertEqual(self.worker.store.record(request)["phase"], "terminal")
        self.assertEqual(self.worker.run(self.job["id"], request)["state"], "failed")
        self.assertEqual(self.supervisor.reconcile(request), settled)
        self.supervisor.tick()
        job = self.supervisor.status()["jobs"][0]
        self.assertEqual(job["failureCount"], 1)
        self.assertIsNone(job["lastSuccessAt"])
        self.assertIsNotNone(job["nextRunAt"])
        self.assertEqual(calls, ["run", "status"])
        self.assertEqual(self.calls.read_text().splitlines(), [request])

    def test_only_triage_exit_three_can_confirm_a_failure(self):
        for kind, code in [("gmail-triage", 1), ("memory-review-synthesis", 3)]:
            self.install(kind, body=failure_output(code))
            self.assertEqual(self.due()["state"], "unknown")

    def test_uncertain_triage_failure_stays_fenced(self):
        self.install(body=failure_output(pendingWrite=True))
        initial = self.due()
        self.assertEqual(initial["state"], "unknown")
        self.supervisor.tick()
        self.assertEqual(self.worker.status(initial["requestId"])["state"], "unknown")
        self.assertEqual(self.calls.read_text().splitlines(), [initial["requestId"]])

    def test_failure_receipt_must_be_exact_bounded_and_uniquely_keyed(self):
        request = identity()
        output = self.root / "stdout"
        valid = {**TRIAGE_FAILURE, "requestId": request}
        for phase in ("rules-check", "classification-validation", "review-validation"):
            output.write_bytes(json.dumps({**valid, "phase": phase}).encode().ljust(1024))
            self.assertTrue(confirmed_triage_failure(output, request))
        raw = json.dumps(valid).encode()
        for data in [b"", b"null", raw.ljust(1025), raw + raw, raw + b"\xff",
                     raw[:-1] + b', "pendingWrite":false}', raw[:-1], b"\xef\xbb\xbf" + raw,
                     *[json.dumps({k: v for k, v in valid.items() if k != field}).encode() for field in valid],
                     *[json.dumps({**valid, **bad}).encode() for bad in [
                         {"requestId": identity()}, {"kind": "other"}, {"state": "completed"}, {"phase": "record"},
                         {"verified": True}, {"verified": 0}, {"pendingWrite": True}, {"pendingWrite": 0},
                         {"pendingModel": True}, {"pendingModel": 0}, {"private": "extra"}]]]:
            with self.subTest(data=data):
                output.write_bytes(data)
                self.assertFalse(confirmed_triage_failure(output, request))

    def test_success_requires_one_exact_non_private_native_receipt(self):
        self.install()
        request = identity()
        valid = {"kind": "gmail-triage", "requestId": request, "verified": True}
        for raw in ["", "ok", json.dumps(valid) * 2, json.dumps(valid)[:-1] + ', "verified":true}',
                    *[json.dumps({**valid, **bad}) for bad in [
                        {"kind": "other"}, {"requestId": identity()}, {"verified": 1}, {"private": "extra"}]]]:
            with self.assertRaises(JobError):
                handlers.metrics(self.job, None, raw, request)


if __name__ == "__main__":
    unittest.main()
