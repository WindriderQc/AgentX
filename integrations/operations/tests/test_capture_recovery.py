"""No live worker, Docker, storage, queue or model required."""
import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from host_jobs.capture_recovery import recover
from host_jobs.store import JobError, load, lock, save
from host_jobs.supervisor import Supervisor
from host_jobs.worker import Worker


class RefusalTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.worker = Worker(base / "worker")
        self.root = self.worker.store.root
        self.ops = Supervisor(base / "central", remote=lambda host, action, request_id: self.worker.status(request_id))
        self.data = base / "target"
        self.id, self.prior, latest = (str(uuid.uuid4()) for _ in range(3))
        self.job = "daily-backup"
        job = dict(id=self.job, hostId="local", kind="recovery-capture", enabled=True)
        host = dict(transport="local", stateRoot=str(self.root))
        save(self.ops.store.config_path, dict(version=1, hosts={"local": host}, jobs=[job]))
        save(base / "config.json", {"root": str(self.data)})
        opts = dict(config=str(base / "config.json"), stateRoot=str(self.data))
        save(self.worker.store.config_path, dict(version=1, jobs=[dict(job, options=opts)]))
        save(self.root / (self.job + ".active.json"), {"requestId": self.id})
        at = lambda n: f"2025-01-01T00:00:0{n}Z"
        state = dict(activeRequest=self.id, lastRequest=self.id, lastDueAt=at(1))
        save(self.ops.store.state_path, {"jobs": {self.job: state}})
        row = dict(jobId=self.job, requestId=self.id, state="unknown", code="NATIVE_OUTCOME_UNKNOWN",
                   startedAt=at(2), finishedAt=at(4), exitCode=3)
        self.local = dict(row, phase="executing", workerPid=444, childPid=555)
        self.worker.store.write_record(self.local)
        self.ops.store.write_record(dict(row, phase="dispatched", job=job, host=host, trigger="scheduled", dueAt=at(1)))
        self.output = self.root / "private-logs" / (self.id + ".stdout")
        save(self.output, dict(attemptState="unknown", attemptVerified=False, checkedAt=at(3), code=row["code"]))
        (self.data / "generations").mkdir(parents=True)
        save(self.data / "active.private.json", {"requestId": latest})
        save(self.data / "latest.private.json", {"generation": latest})
        save(self.data / "runs" / latest / "capture.private.json", dict(requestId=latest, state="complete"))
        work = self.data / "runs" / self.prior
        self.before = work / "capture.private.json"
        save(self.before, dict(requestId=self.prior, state="failed", startedAt=at(0), finishedAt=at(5)))
        self.terminal = work / "operator-terminal.private.json"
        save(self.terminal, dict(queueRequestId="queue", dispatchId="dispatch", state="failed", runtimeReleased=True))
        queue = dict(id="queue", key="capture:" + self.prior, dispatchId="dispatch")
        save(work / "queue.private.json", queue)
        release = dict(receiptRef=str(self.terminal), receiptSha256=hashlib.sha256(self.terminal.read_bytes()).hexdigest(),
                       confirmation="EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED", state="failed", operationId="dispatch")
        self.core = base / "core.json"
        save(self.core, {"data": dict(queue, state="failed", releaseReceipt=release)})
        self.args = (self.root, self.ops.store.root, self.id, self.prior, self.core, "operator")
        check = patch("host_jobs.capture_recovery.stopped", return_value=True)
        self.exited = check.start()
        self.addCleanup(check.stop)

    def test_preview_and_confirmation_only_settle_original_failed_tick(self):
        preview = recover(*self.args)
        self.assertFalse(preview["applied"])
        self.assertEqual(self.worker.store.record(self.id), self.local)
        self.assertTrue(recover(*self.args, preview["sha256"])["applied"])
        final = self.worker.store.record(self.id)
        self.assertEqual(final["reconciliation"]["original"], self.local)
        self.assertEqual(self.ops.store.record(self.id)["state"], "unknown")
        result = self.ops.reconcile(self.id)
        self.assertEqual((result["state"], result["code"]), ("failed", "CAPTURE_PRECHECK_REFUSED"))
        self.assertFalse((self.data / "runs" / self.id).exists())
        self.assertRaises(JobError, recover, *self.args, preview["sha256"])

    def test_reject_changed_evidence_or_still_running_worker(self):
        proof = recover(*self.args)["sha256"]
        self.exited.return_value = False
        self.assertRaises(JobError, recover, *self.args, proof)
        self.exited.return_value = True
        save(self.output, dict(load(self.output), checkedAt="2025-01-01T00:00:03.500Z"))
        self.assertRaises(JobError, recover, *self.args, proof)
        self.assertEqual(self.worker.store.record(self.id), self.local)

    def test_refuse_different_owner_unreleased_prior_and_nonoverlap(self):
        for path, change in [(self.before, {"state": "unknown"}), (self.before, {"finishedAt": "2025-01-01T00:00:01Z"}),
                             (self.output, {"attemptVerified": True}), (self.terminal, {"runtimeReleased": False}),
                             (self.root / (self.job + ".active.json"), {"requestId": self.prior}),
                             (self.core, {"data": dict(load(self.core)["data"], dispatchId="other")})]:
            original = load(path)
            save(path, dict(original, **change))
            with self.subTest(path=path, change=change), self.assertRaises(JobError):
                recover(*self.args)
            save(path, original)

    def test_refuse_active_lock_or_any_work_directory(self):
        with lock(self.data / "capture.lock"):
            self.assertRaises(JobError, recover, *self.args)
        for folder in ("generations", "runs"):
            path = self.data / folder / self.id
            path.mkdir()
            self.assertRaises(JobError, recover, *self.args)
            path.rmdir()
