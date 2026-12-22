import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from pipeline_review import AUTONOMY, Driver, Refresh, Stop

CAMPAIGN = "3172c94e-ce31-40b6-ba70-cb15ab7849a5"
ONE, TWO = "a" * 40, "b" * 40
PR = {"number": 20, "repository": "example/project", "branch": "agentx/coding-task-0123", "base": "main"}
END = "2099-01-01T00:00:00.000Z"


class Fixture(Driver):
    """Simulated queue, bridge and Pipeline endpoints. No Git, shell or network."""
    def __init__(self, directory):
        super().__init__(SimpleNamespace(state=Path(directory), task="0123", actor="test", session="chat",
                                         campaign=CAMPAIGN, host=["http://localhost:3000"], minutes=10))
        self.root.mkdir()
        self.task_data = {"pipelineId": "0123", "authorized": True, "queueRequestId": CAMPAIGN,
                          "codexReviews": [], "runs": []}
        self.publication(ONE)
        self.starts = []
        self.reviews = []
        self.jobs = {}
        self.apis = []
        self.released = True
        self.answer = {"verdict": "request_changes", "findings": [{"path": "x.py", "line": 1, "comment": "Test this."}]}
        self.lose_ack = False
        self.status = "completed"

    def publication(self, head):
        self.task_data.update(state="ready_for_review", taskStatus="review", pr=dict(PR, head=head),
                              delivery={"headMatches": True, "state": "open", "ci": "success", "merged": False, "head": head})
        self.task_data["runs"].append({"harness": "hermes", "head": head, "finishedAt": "done", "pendingInferenceCount": 0})

    def api(self, path, data=None):
        self.apis.append(path)
        if path == AUTONOMY:
            return {"enabled": True, "tasks": [self.task_data]}
        if path.endswith(CAMPAIGN):
            return {"state": "dispatching", "id": CAMPAIGN, "source": {"taskId": "0123", "type": "coding"},
                    "executor": {"mode": "operator"}, "reservation": {"start": "2010", "end": END}, "dispatchId": "native"}
        if "operator-release" in path:
            return {"contract": "agentx.operator-release/v1", "authority": "core.runtime-coordination",
                    "queueRequestId": path.split("/")[-2], "dispatchId": "d", "runtimeReleased": self.released}
        if path == AUTONOMY + "/tasks/0123/codex-review":
            job = self.jobs[data["requestId"]]
            assert job["state"] == "completed" and data["confirm"] is True
            assert job["releaseReceipt"]["receiptSha256"] == hashlib.sha256(data["receipt"].encode()).hexdigest()
            receipt = json.loads(data["receipt"])
            self.reviews.append(receipt)
            verdict = json.loads(receipt["evidence"]["review"])["verdict"]
            self.task_data["codexReviews"].append({"head": receipt["evidence"]["head"], "verdict": verdict,
                                                  "requestId": data["requestId"]})
            if verdict == "request_changes":
                self.task_data["state"] = "correction"
            if self.lose_ack:
                raise TimeoutError()
            return self.task_data
        return self.jobs[path.split("/")[-1]]

    def queue(self, op, *args):
        opts = dict(zip(args[::2], args[1::2]))
        if op == "submit":
            entry = json.loads(opts["--file"].read_text())
            key = entry["key"]
            return self.jobs.setdefault(key, dict(entry, state="requested", id=key, revision=0))
        job = self.jobs[opts["--id"]]
        if op == "reserve":
            job.update(state="reserved", revision=1, reservation={"start": "2010", "end": END})
        elif op == "begin-operator":
            job.update(state="dispatching", dispatchId="d", revision=2)
        elif op == "finish-operator":
            job.update(state=json.loads(opts["--file"].read_text())["state"],
                       releaseReceipt={"receiptSha256": hashlib.sha256(opts["--file"].read_bytes()).hexdigest()})
        else:
            raise AssertionError(op)
        return job

    def exchange(self, job, op):
        if op == "start":
            self.starts.append(job["id"])
            return None  # Acknowledgement lost after the turn starts.
        assert op == "status"
        manifest = json.loads(job["source"]["ref"])
        assert manifest["format"] == "pipeline-v1" and manifest["pullRequest"] == PR["number"]
        return {"requestId": job["id"], "pullRequest": 20, "state": self.status, "head": manifest["head"],
                "threadId": "chat", "turnId": "turn", "review": json.dumps(self.answer) if isinstance(self.answer, dict) else self.answer}


class DriverTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.driver = Fixture(tmp.name)

    def test_reservation_conflict_waits_only_for_the_same_job(self):
        d = self.driver
        d.args.queue, d.args.core = "operator", "http://localhost"
        original = d.queue
        with patch("subprocess.run", return_value=SimpleNamespace(
                returncode=1, stdout=json.dumps({"ok": False, "code": "HEAVY_QUEUE_CONFLICT"}))):
            d.queue = lambda op, *args: Driver.queue(d, op, *args) if op == "reserve" else original(op, *args)
            with self.assertRaises(Refresh):
                d.step()
            self.assertEqual(d.starts, [])
            job, = d.jobs.values()
            self.assertEqual(job["state"], "requested")
            with self.assertRaises(Stop):
                Driver.queue(d, "begin-operator")
        d.queue = original
        d.step()
        self.assertEqual(d.starts, [job["id"]])
        self.assertEqual(len(d.jobs), 1)

    def test_digest_only_manifest_and_terminal_evidence(self):
        d = self.driver
        digest = "e" * 64
        d.task_data.update(codexCriteriaSha256=digest, readiness={"definition": {"acceptanceCriteria": ["private"]}})
        d.step()
        job, = d.jobs.values()
        manifest = json.loads(job["source"]["ref"])
        self.assertEqual((manifest["campaign"], manifest["criteriaSha256"]), (CAMPAIGN, digest))
        self.assertNotIn("private", job["source"]["ref"])
        self.assertLessEqual(len(job["source"]["ref"]), 500)
        base = d.exchange
        d.exchange = lambda job, op: dict(base(job, op), criteriaSha256=digest)
        d.step()
        self.assertEqual(d.reviews[0]["evidence"]["criteriaSha256"], digest)

    def test_missing_confirmation_releases_but_does_not_forward_a_result(self):
        d = self.driver
        d.task_data["codexCriteriaSha256"] = "e"*64
        d.step()
        with self.assertRaisesRegex(Stop, "attest"):
            d.step()
        self.assertEqual(next(iter(d.jobs.values()))["state"], "completed")
        self.assertEqual(d.reviews, [])

    def test_two_reviews_same_pr_after_lost_start_and_lost_core_ack(self):
        d = self.driver
        d.step()
        d.status = "inProgress"
        d.step()
        d.status, d.released = "completed", False
        d.step()
        self.assertEqual(d.reviews, [])
        d.released, d.lose_ack = True, True
        with self.assertRaises(TimeoutError):
            d.step()
        d.lose_ack = False
        d.step()
        self.assertEqual(len(d.starts), 1)
        d.task_data.update(state="model_generation")
        d.task_data["runs"].append({"harness": "hermes"})
        d.step()
        d.task_data.update(state="waiting_ci")
        d.step()
        self.assertEqual(len(d.starts), 1)
        d.publication(TWO)
        d.answer = {"verdict": "approve", "findings": []}
        d.step()
        self.assertEqual(d.step()["verdict"], "approve")
        self.assertEqual(d.step()["verdict"], "approve")
        self.assertEqual(len(set(d.starts)), 2)
        self.assertEqual([r["evidence"]["head"] for r in d.reviews], [ONE, TWO])
        self.assertFalse(any("merge" in p for p in d.apis))

    def test_ambiguous_output_settles_without_posting_feedback(self):
        d = self.driver
        d.step()
        d.answer = '{"verdict":"approve","verdict":"request_changes","findings":[]}'
        with self.assertRaises(Stop):
            d.step()
        self.assertEqual(next(iter(d.jobs.values()))["state"], "completed")
        self.assertFalse(d.reviews)

    def test_refuse_changed_head_campaign_harness_or_pending_ci(self):
        d = self.driver
        for target, key, value in [(d.task_data, "queueRequestId", "other"),
                                   (d.task_data["delivery"], "head", TWO),
                                   (d.task_data["delivery"], "ci", "pending"),
                                   (d.task_data["runs"][0], "harness", "different")]:
            old, target[key] = target[key], value
            with self.assertRaises(Stop):
                d.step()
            target[key] = old
        self.assertFalse(d.starts)

    def test_reconcile_even_after_authorization_withdrawal(self):
        d = self.driver
        d.step()
        d.task_data["authorized"] = False
        with self.assertRaises(Stop):
            d.step()
        self.assertEqual(next(iter(d.jobs.values()))["state"], "completed")
        self.assertFalse(d.reviews)

    def test_interrupted_review_is_released_and_never_replaced(self):
        d = self.driver
        d.step()
        d.status = "interrupted"
        for _ in range(2):
            with self.assertRaises(Stop):
                d.step()
        self.assertEqual(next(iter(d.jobs.values()))["state"], "failed")
        self.assertEqual(len(d.starts), 1)
        self.assertFalse(d.reviews)

    def test_needs_human_does_not_loop(self):
        d = self.driver
        d.answer = {"verdict": "needs_human", "findings": []}
        d.step()
        for _ in range(2):
            self.assertEqual(d.step()["verdict"], "needs_human")
        self.assertEqual(len(d.starts), 1)
