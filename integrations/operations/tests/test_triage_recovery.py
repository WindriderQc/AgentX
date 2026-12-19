"""Reconcile only proven Gmail failures without starting the worker."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from host_jobs.store import JobError, load, lock
from host_jobs.supervisor import Supervisor
from host_jobs.triage_recovery import recover
from host_jobs.worker import Worker


def identity():
    return str(uuid.uuid4())


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")
    path.chmod(0o600)


class TriageRecoveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.worker = Worker(base / "worker")
        self.root = self.worker.store.root
        self.ops = base / "operations"
        self.evidence = base / "evidence"
        self.audit = base / "audit.jsonl"
        self.config = base / "connection.json"
        write(self.config, dict(evidenceRoot=str(self.evidence), auditLog=str(self.audit)))
        self.request = identity()
        self.job = "mail-triage"
        self.actor = "test-operator"
        self.start = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(minutes=4)
        self.install_receipts()
        self.install_evidence()
        no_launch = patch("subprocess.Popen", side_effect=AssertionError("unexpected dispatch"))
        no_launch.start()
        self.addCleanup(no_launch.stop)

    def at(self, seconds):
        return (self.start + timedelta(seconds=seconds)).isoformat()

    def install_receipts(self):
        job = dict(id=self.job, kind="gmail-triage", enabled=True, hostId="local",
                   schedule=dict(type="interval", minutes=60, timezone="UTC", anchorAt=self.at(0)))
        host = dict(transport="local", stateRoot=str(self.root))
        worker_job = dict(id=self.job, kind=job["kind"], options={"supervisorRoot": str(self.ops)})
        write(self.root / "config.json", dict(version=1, jobs=[worker_job]))
        write(self.ops / "config.json", dict(version=1, jobs=[job], hosts={"local": host}))
        self.active = self.root / (self.job + ".active.json")
        write(self.active, dict(requestId=self.request))
        self.current = dict(activeRequest=self.request, lastRequest=self.request, lastScheduledRequest=self.request,
                            lastDueAt=self.at(0))
        write(self.ops / "state.json", {"jobs": {self.job: self.current}})
        self.worker_run = self.root / "runs" / (self.request + ".json")
        self.supervisor_run = self.ops / "runs" / (self.request + ".json")
        common = dict(requestId=self.request, jobId=self.job, state="unknown", code="NATIVE_OUTCOME_UNKNOWN",
                      exitCode=1, finishedAt=self.at(120), metrics={})
        write(self.worker_run, dict(common, phase="executing", createdAt=self.at(3), startedAt=self.at(3),
                                    workerPid=9000001, childPid=9000002))
        write(self.supervisor_run, dict(common, phase="dispatched", trigger="scheduled", createdAt=self.at(1),
                                        startedAt=self.at(2), dueAt=self.at(0), job=job, host=host))

    def install_evidence(self):
        transport = self.evidence / "transport-state"
        self.outbox = transport / "gmail-journal-outbox"
        self.outbox.mkdir(parents=True)
        self.turns = transport / "gmail-triage" / self.request
        self.receipt = self.turns.with_suffix(".json")
        write(self.receipt, dict(kind="gmail-triage", requestId=self.request, verified=False, startedAt=self.at(4)))
        for index, start in enumerate((20, 60, 100), 1):
            write(self.turns / f"{index}.json", dict(engine="hermes", profile="secretary", requestId=self.request,
                  turnId=identity(), startedAt=self.at(start), finishedAt=self.at(start + 5)))
        first, second = "a" * 64, "b" * 64
        self.review = self.evidence / "page-reviews" / (first + ".json")
        self.issued = self.evidence / "native-worker.json"
        write(self.review, dict(pageId=first, at=self.at(70), actions=[]))
        write(self.issued, dict(issued=dict(pageId=second, kind="attachment")))
        self.rows = [
            dict(tool="gmail_secretary_backlog_next", action="oldest_unprocessed", mode="recent", outcome="ready",
                 journalPending=0, ruleTriaged=0),
            dict(tool="gmail_secretary_apply_triage", action="apply_triage", category="Receipts", archived=False,
                 journal={"recorded": True}, threadId="aabbccdd11223344", messageId="aabbccdd11223355", sourceHash="c" * 64),
            dict(tool="gmail_secretary_evidence", action="next", pageId=first, outcome="ready"),
            dict(tool="gmail_secretary_evidence", action="record", pageId=first, saved=True),
            dict(tool="gmail_secretary_evidence", action="next", pageId=second, outcome="ready"),
        ]
        for row, seconds in zip(self.rows, (10, 35, 50, 75, 90)):
            row.update(at=self.at(seconds), status="ok")
        self.write_audit(self.rows)

    def write_audit(self, rows):
        self.audit.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        self.audit.chmod(0o600)

    def recover(self, confirmation=None):
        return recover(self.root, self.config, self.request, self.actor, confirmation=confirmation)

    def assert_refused(self, confirmation=None):
        before = (self.worker_run.read_bytes(), self.supervisor_run.read_bytes())
        with self.assertRaises(JobError):
            self.recover(confirmation)
        self.assertEqual(before, (self.worker_run.read_bytes(), self.supervisor_run.read_bytes()))

    def rules_refusal(self, *, historical=False):
        for path in self.turns.iterdir():
            path.unlink()
        self.turns.rmdir()
        if not historical:
            # Put the synthetic run after the real directory's creation.
            self.start = datetime.now(timezone.utc)
            clock = patch("host_jobs.triage_recovery.datetime", wraps=datetime)
            clock.start().now.return_value = self.start + timedelta(minutes=3)
            self.addCleanup(clock.stop)
            self.install_receipts()
            write(self.receipt, dict(kind="gmail-triage", requestId=self.request, verified=False, startedAt=self.at(4)))
        self.failure = dict(at=self.at(5), tool="gmail_secretary_backlog_next", action="oldest_unprocessed",
                            status="error", error="Scheduled Gmail triage requires a verified set of Core rules")
        self.write_audit([self.failure])

    def test_scheduled_rules_refusal_closes_as_preflight_failure_only_once(self):
        self.rules_refusal()
        original = load(self.worker_run)
        proof = {path: path.read_bytes() for path in (self.audit, self.receipt, self.supervisor_run)}
        preview = self.recover()
        self.assertFalse(preview["applied"])
        self.assertEqual(load(self.worker_run), original)
        self.assert_refused("0" * 64)
        self.assertTrue(self.recover(preview["sha256"])["applied"])
        terminal = load(self.worker_run)
        self.assertEqual((terminal["state"], terminal["code"], terminal["exitCode"]),
                         ("failed", "TRIAGE_PREFLIGHT_FAILURE", 1))
        self.assertEqual(terminal["reconciliation"]["reason"], "UNVERIFIED_CORE_RULES")
        self.assertEqual(terminal["reconciliation"]["original"], original)
        self.assert_refused(preview["sha256"])
        self.assertEqual(proof, {path: path.read_bytes() for path in proof})
        self.assertFalse(self.turns.exists())
        self.assertEqual(list(self.outbox.iterdir()), [])

    def test_only_one_exact_rules_refusal_can_close_preflight(self):
        self.rules_refusal()
        for change in (dict(tool="gmail_secretary_apply_triage"), dict(action="continue_reading"),
                       dict(error="Core unavailable"), dict(status="ok"), dict(ruleTriaged=1),
                       dict(at=self.at(3)), dict(at=self.at(120))):
            with self.subTest(change=change):
                self.write_audit([dict(self.failure, **change)])
                self.assert_refused()
        for rows in ([], [self.failure, dict(self.failure, at=self.at(6))],
                     [self.failure, dict(self.rows[1], at=self.at(7))]):
            self.write_audit(rows)
            self.assert_refused()

    def test_any_turn_or_additional_transport_state_blocks_preflight(self):
        self.rules_refusal()
        self.turns.mkdir()
        self.assert_refused()
        self.turns.rmdir()
        self.turns.symlink_to("missing")
        self.assert_refused()
        self.turns.unlink()
        write(self.receipt, dict(load(self.receipt), extra=True))
        self.assert_refused()

    def test_outbox_must_remain_empty_and_unchanged_since_before_preflight(self):
        self.rules_refusal()
        digest = self.recover()["sha256"]
        write(self.outbox / "cursor.json", {"after": "queued"})
        self.assert_refused(digest)
        (self.outbox / "cursor.json").unlink()
        later = self.start.timestamp() + 8
        os.utime(self.outbox, (later, later))
        self.assert_refused()

    def test_backdating_an_empty_outbox_does_not_prove_no_journal_retry(self):
        self.rules_refusal(historical=True)
        earlier = self.start.timestamp() - 30
        os.utime(self.outbox, (earlier, earlier))
        self.assert_refused()

    def test_approval_closes_as_failure_once_without_replaying_any_effect(self):
        def status(host, verb, request_id):
            self.assertEqual((verb, request_id), ("status", self.request))
            return self.worker.status(request_id)

        supervisor = Supervisor(self.ops, remote=status, launcher=lambda row: self.fail("unexpected launch"))
        original = {p: p.read_bytes() for p in [self.audit, self.review, self.issued, self.receipt, *self.turns.iterdir()]}
        original_worker = load(self.worker_run)
        preview = self.recover()
        self.assertFalse(preview["applied"])
        self.assertEqual(preview["requestId"], self.request)
        self.assertRegex(preview["sha256"], r"^[a-f0-9]{64}$")
        self.assertEqual(self.worker.status(self.request)["state"], "unknown")
        self.assert_refused("0" * 64)
        result = self.recover(preview["sha256"])
        self.assertTrue(result["applied"])
        self.assertEqual(result["sha256"], preview["sha256"])
        terminal = load(self.worker_run)
        self.assertEqual((terminal["state"], terminal["code"], terminal["exitCode"]),
                         ("failed", "TRIAGE_PARTIAL_FAILURE", 1))
        self.assertEqual(terminal["reconciliation"]["original"], original_worker)
        self.assertEqual(terminal["reconciliation"]["actor"], self.actor)
        self.assertEqual(terminal["reconciliation"]["sha256"], preview["sha256"])
        self.assertNotIn(self.rows[1]["messageId"], json.dumps(result))
        self.assert_refused(preview["sha256"])
        for _ in range(2):
            self.assertEqual(supervisor.reconcile(self.request)["state"], "failed")
        current = supervisor.store.state()["jobs"][self.job]
        self.assertEqual(current["consecutiveFailures"], 1)
        self.assertEqual(current["lastDueAt"], self.current["lastDueAt"])
        self.assertNotIn("lastSuccessAt", current)
        self.assertEqual(original, {p: p.read_bytes() for p in original})

    def test_proof_change_after_preview_invalidates_confirmation(self):
        digest = self.recover()["sha256"]
        with self.assertRaises(JobError):
            recover(self.root, self.config, self.request, "different-operator", confirmation=digest)
        self.rows[1]["category"] = "FYI"
        self.write_audit(self.rows)
        self.assertNotEqual(self.recover()["sha256"], digest)
        self.assert_refused(digest)

    def test_active_workers_or_a_different_scheduled_occurrence_keep_the_fence(self):
        with lock(self.root / (self.job + ".worker.lock"), blocking=False):
            self.assert_refused()
        for field in self.current:
            with self.subTest(field=field):
                value = self.at(-3600) if field == "lastDueAt" else identity()
                write(self.ops / "state.json", {"jobs": {self.job: {**self.current, field: value}}})
                self.assert_refused()

    def test_inconsistent_receipts_or_incomplete_turns_cannot_be_settled(self):
        for path, changes in [
            (self.active, {"requestId": identity()}),
            (self.worker_run, {"workerPid": os.getpid(), "childPid": os.getpid(), "exitCode": 0,
                               "code": "CHILD_DEADLINE_UNRESOLVED", "phase": "terminal", "finishedAt": None}),
            (self.supervisor_run, {"trigger": "manual", "state": "running", "requestId": identity()}),
            (self.receipt, {"verified": True, "requestId": identity()}),
            (self.turns / "2.json", {"engine": "other", "profile": "other", "requestId": identity(),
                                    "turnId": load(self.turns / "1.json")["turnId"], "finishedAt": None,
                                    "startedAt": self.at(40)}),
            (self.review, {"pageId": "d" * 64, "at": self.at(45), "actions": [{"propose": True}]}),
            (self.issued, {"issued": {"pageId": "b" * 64, "kind": "body"}}),
        ]:
            original = load(path)
            for key, value in changes.items():
                with self.subTest(path=path.name, key=key):
                    write(path, {**original, key: value})
                    self.assert_refused()
                    write(path, original)

    def test_extra_turn_missing_turn_and_pending_journal_are_ambiguous(self):
        second = self.review.parent / (self.rows[4]["pageId"] + ".json")
        write(second, {"actions": []})
        self.assert_refused()
        second.unlink()
        write(self.turns / "4.json", load(self.turns / "3.json"))
        self.assert_refused()
        (self.turns / "4.json").unlink()
        item = self.outbox / ("f" * 64 + ".json")
        write(item, {"pending": True})
        self.assert_refused()
        item.unlink()
        (self.turns / "3.json").unlink()
        self.assert_refused()

    def test_audit_must_prove_exact_non_action_sequence_and_journal_delivery(self):
        for index, key, value in [
            (0, "ruleTriaged", 1), (0, "journalPending", 1), (0, "mode", "oldest"),
            (1, "archived", True), (1, "category", "Urgent"), (1, "category", "Needs Reply"),
            (1, "category", "Waiting"), (1, "category", "Other"), (1, "journal", {"queued": True}),
            (1, "sourceHash", "short"), (1, "threadId", ""), (1, "messageId", None),
            (2, "outcome", "empty"), (3, "saved", False), (3, "pageId", "d" * 64),
            (4, "status", "error"), (4, "pageId", "a" * 64), (4, "at", self.at(75)),
        ]:
            with self.subTest(index=index, key=key, value=value):
                rows = deepcopy(self.rows)
                rows[index][key] = value
                self.write_audit(rows)
                self.assert_refused()
        self.write_audit(self.rows[:-1])
        self.assert_refused()
        missing = deepcopy(self.rows)
        del missing[3]["pageId"]
        self.write_audit(missing)
        self.assert_refused()
        self.write_audit([*self.rows, dict(at=self.at(110), status="ok", tool="gmail_secretary_send")])
        self.assert_refused()
