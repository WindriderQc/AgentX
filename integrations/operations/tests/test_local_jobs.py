"""Exercise the local supervisor and worker with synthetic effects only."""
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from host_jobs import handlers
from host_jobs.store import JobError, LOCAL_WRAPPERS, save
from host_jobs.supervisor import Supervisor
from host_jobs.worker import Worker


def identity():
    return str(uuid.uuid4())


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
