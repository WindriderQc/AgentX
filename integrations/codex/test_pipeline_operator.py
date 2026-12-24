"""Exercise one-shot and restarted operators entirely with native protocol doubles."""
import fcntl
import hashlib
import json
from io import BytesIO
from urllib.error import HTTPError
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import uuid4

from pipeline_operator import AUTONOMY, BRIEFS, EXHAUSTED, NATIVE, QUEUE, Operator, Refresh, Stop, read

EARLY = "2001-01-01T00:00:00.000Z"
END = "2099-01-01T00:00:00.000Z"
TASK = "0123"
APPROVAL = "f2ea6680-bce8-4334-9170-a4ea72fdf871"
EXECUTOR = "test-runner"
FIRST, LAST = "a" * 40, "b" * 40
CRITERIA = "3" * 64


class Simulated:
    def __init__(self, base):
        self.base = base
        self.brief = {"approvalId": APPROVAL, "pipelineId": TASK, "executorId": EXECUTOR, "minutes": 65,
                      "queueRequestId": None, "notBefore": EARLY, "expiresAt": END}
        self.jobs = [self.brief]
        self.queue = {}
        self.operations = []
        self.accepted = True
        self.lost = None
        self.started, self.reviewed = [], []
        self.conflict = self.busy = self.claim = False
        self.active = None
        self.release = True
        self.task = {"pipelineId": TASK, "taskStatus": "review", "authorized": True,
                     "runs": [], "codexReviews": [], "codexCriteriaSha256": CRITERIA}
        self.publication(FIRST)
        self.terminal = False

    def publication(self, head):
        self.task.update(state="ready_for_review",
                         pr={"number": 22, "repository": "org/repo", "head": head},
                         delivery={"ci": "success", "head": head, "headMatches": True,
                                   "state": "open", "merged": False})
        self.task["runs"].append({"executorId": EXECUTOR, "harness": "hermes", "requestId": str(uuid4()),
                                  "head": head, "finishedAt": "done", "pendingInferenceCount": 0})

    def lose(self, op):
        if self.lost == op:
            self.lost = None
            raise TimeoutError(op)

    def cli(self, op, *args):
        opts = dict(zip(args[::2], args[1::2]))
        if op == "submit":
            request = read(opts["--file"])
            prior = next((job for job in self.queue.values() if job["key"] == request["key"]), None)
            if prior:
                assert all(prior[k] == v for k, v in request.items())
                return prior
            job = dict(request, revision=0, id=str(uuid4()), state="requested", intentHash="2" * 64)
            self.queue[job["id"]] = job
        else:
            job = self.queue[opts["--id"]]
            assert opts["--revision"] == job["revision"]
            if op == "reserve":
                assert job["state"] == "requested"
                if self.conflict:
                    raise Refresh
                job.update(state="reserved", reservation={"start": EARLY, "end": END})
            elif op == "begin-operator":
                assert job["state"] == "reserved"
                job.update(state="dispatching", dispatchId=str(uuid4()))
            elif op == "cancel":
                assert job["state"] in ("requested", "reserved")
                job.update(state="cancelled")
            elif op == "finish-operator":
                assert job["state"] == "dispatching"
                raw = opts["--file"].read_bytes()
                rec = json.loads(raw)
                assert rec["dispatchId"] == job["dispatchId"] and rec["release"]["runtimeReleased"] is True
                job.update(state=rec["state"], releaseReceipt={"authority": "operator-attestation",
                           "receiptSha256": hashlib.sha256(raw).hexdigest()})
            else:
                raise AssertionError(op)
            job["revision"] += 1
        if job["kind"] == "other":
            self.operations.append(op)
            self.lose(op)
        return job

    def bridge(self, job, op):
        ref = json.loads(job["source"]["ref"])
        assert ref["campaign"] == self.brief["queueRequestId"] and ref["criteriaSha256"] == CRITERIA
        assert ref["pullRequest"] == 22 and ref["chat"] == APPROVAL
        if op == "start":
            self.started.append(job["id"])
            self.lose("review-start")
            return
        assert op == "status"
        verdict = "request_changes" if ref["head"] == FIRST else "approve"
        return {"requestId": job["id"], "head": ref["head"], "pullRequest": 22,
                "state": "completed", "threadId": "chat", "turnId": "turn",
                "criteriaSha256": CRITERIA, "review": json.dumps({"verdict": verdict})}

    def api(self, path, data=None):
        if path == BRIEFS:
            return {"jobs": self.jobs}
        if path == BRIEFS + "/" + TASK + "/authorize":
            job = self.queue[data["queueRequestId"]]
            assert job["state"] == "dispatching"
            assert data == {"approvalId": APPROVAL, "queueRequestId": job["id"], "dispatchId": job["dispatchId"]}
            if not self.brief["queueRequestId"]:
                self.operations.append("authorize")
                self.brief["queueRequestId"] = self.task["queueRequestId"] = job["id"]
            self.lose("authorize")
            return {"pipelineId": TASK, "queueRequestId": job["id"],
                    "authorized": self.accepted, "reason": None if self.accepted else "changed"}
        if path == BRIEFS + "/" + TASK + "/finish":
            assert data == {"approvalId": APPROVAL, "queueRequestId": self.brief["queueRequestId"]}
            assert self.queue[data["queueRequestId"]]["state"] in ("completed", "failed")
            if not self.terminal:
                self.terminal = True
                self.jobs.clear()
                self.operations.append("finish")
            self.lose("finish")
            return {"pipelineId": TASK, "completed": True}
        if path.startswith(QUEUE):
            job = self.queue[path[len(QUEUE):].split("/")[0]]
            if "operator-release" in path:
                assert job["state"] == "dispatching" and path.endswith("=" + job["dispatchId"])
                return {"contract": "agentx.operator-release/v1", "authority": "core.runtime-coordination",
                        "queueRequestId": job["id"], "dispatchId": job["dispatchId"], "runtimeReleased": self.release}
            return job
        if path == AUTONOMY:
            return {"enabled": True, "active": self.active, "tasks": [self.task]}
        if path == AUTONOMY + "/tasks/" + TASK + "/codex-review":
            job = self.queue[data["requestId"]]
            assert job["state"] == "completed"
            assert job["releaseReceipt"]["receiptSha256"] == hashlib.sha256(data["receipt"].encode()).hexdigest()
            rec = json.loads(data["receipt"])["evidence"]
            verdict = json.loads(rec["review"])["verdict"]
            self.reviewed.append(job["id"])
            self.task["codexReviews"].append({"head": rec["head"], "verdict": verdict, "pullRequest": 22,
                                             "criteriaSha256": CRITERIA, "requestId": job["id"],
                                             "codingRequestId": self.task["runs"][-1]["requestId"]})
            if verdict == "request_changes":
                self.publication(LAST)
            self.lose("review-ack")
            return self.task
        if path == "/api/pipeline/tasks/" + TASK:
            return {"task": {"pipelineId": TASK, "codingCapacity": self.claim}}
        if path.startswith(NATIVE):
            run = self.task["runs"][-1]
            assert "requestId=" + run["requestId"] in path and "executorId=" + EXECUTOR in path
            return {"busy": self.busy, "run": dict(run, phase="finished")}
        raise AssertionError(path)

    def runner(self):
        d = Operator(SimpleNamespace(core="http://localhost:1234", state=self.base, actor="operator",
                                     executor=EXECUTOR, minutes=12, timeout=10, session=None, socket=self.base / "bridge",
                                     host=["http://localhost:1235"], coding_host=["http://localhost:1236"]))
        d.api, d.queue, d.exchange = self.api, self.cli, self.bridge
        return d


class OperatorTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        bridge = patch.object(Path, "is_socket", return_value=True)
        self.socket = bridge.start()
        self.addCleanup(bridge.stop)
        self.d = Simulated(self.root)
        self.journal = self.root / APPROVAL

    def run_timer(self, d=None, count=12):
        with patch("pipeline_operator.time.sleep", side_effect=[None] * count + [RuntimeError("test timeout")]):
            (d or self.d).runner().run()

    def test_core_card_and_native_dispatch_envelopes_with_or_without_compatibility(self):
        d = self.d.runner()
        del d.api  # Exercise the actual GET readers, replacing only the transport.
        card = {"task": {"pipelineId": TASK, "automationLease": {"assignee": "worker"},
                         "codingCapacity": {"host": "http://localhost:1236"}}, "editToken": "token"}
        with patch("pipeline_review.urlopen", return_value=BytesIO(json.dumps(
                {"status": "success", "ok": True, "data": card}).encode())) as get:
            self.assertEqual(d.api("/api/pipeline/tasks/" + TASK), card)
            self.assertEqual(get.call_args.args[0].get_method(), "GET")
        native = NATIVE + "executorId=" + EXECUTOR + "&requestId=" + self.d.task["runs"][0]["requestId"]
        payload = self.d.api(native)
        for shape in ({}, {"ok": True}):
            response = {"status": "success", "data": payload, **shape}
            with patch("pipeline_operator.urlopen", return_value=BytesIO(json.dumps(response).encode())) as get:
                self.assertEqual(d.api(native), payload)
                self.assertEqual(get.call_args.args[0].get_method(), "GET")
        for shape in ({"status": "error"}, {"status": "success", "ok": False}):
            with patch("pipeline_operator.urlopen", return_value=BytesIO(json.dumps(
                    {**shape, "data": payload}).encode())), self.assertRaises(Stop):
                d.api(native)

    def test_approved_job_two_heads_one_pr_independent_reviews_and_exact_terminal(self):
        self.run_timer()
        self.run_timer()
        self.assertEqual(self.d.operations,
                         ["submit", "reserve", "begin-operator", "authorize", "finish-operator", "finish"])
        self.assertEqual(len(self.d.queue), 3)
        self.assertEqual(len(self.d.started), 2)
        self.assertEqual(self.d.reviewed, self.d.started)
        manifest = read(self.journal / "request.json")
        self.assertEqual(manifest["source"], {"type": "coding", "taskId": TASK, "ref": "codex:" + APPROVAL})
        self.assertEqual((manifest["notBefore"], manifest["startBefore"], manifest["estimatedMinutes"]),
                         (EARLY, END, 65))
        self.assertEqual(manifest["key"], "brief-" + APPROVAL)
        receipt = read(self.journal / "receipt.json")
        self.assertEqual(receipt["state"], "completed")
        self.assertEqual(receipt["evidence"]["pr"]["head"], LAST)
        self.assertEqual(receipt["evidence"]["native"]["phase"], "finished")

    def test_every_lost_reply_resumes_original_campaign(self):
        for op in ["submit", "reserve", "begin-operator", "authorize", "review-start", "review-ack",
                   "finish-operator", "finish"]:
            with self.subTest(op=op):
                d = Simulated(self.root / op)
                d.lost = op
                with self.assertRaises(TimeoutError):
                    self.run_timer(d)
                self.run_timer(d)
                self.assertEqual(d.operations, ["submit", "reserve", "begin-operator", "authorize",
                                                "finish-operator", "finish"])
                self.assertEqual(len(d.started), 2)
                self.assertEqual(len(d.queue), 3)
                self.assertTrue((d.base / APPROVAL / "closed.json").exists())

    def test_contention_preserves_request_and_timer_does_not_dispatch_without_new_read(self):
        self.d.conflict = True
        self.run_timer()
        self.assertEqual(self.d.operations, ["submit"])
        self.d.conflict = False
        self.run_timer()
        self.assertEqual(self.d.operations.count("submit"), 1)
        self.assertEqual(len(self.d.started), 2)

    def test_withdrawn_before_dispatch_cancels_pending_request_only(self):
        self.d.conflict = True
        self.run_timer()
        self.d.jobs.clear()
        self.run_timer()
        self.assertEqual(self.d.operations, ["submit", "cancel"])

    def test_refusal_after_lost_begin_closes_original_fence(self):
        self.d.lost = "begin-operator"
        with self.assertRaises(TimeoutError):
            self.run_timer()
        self.d.jobs.clear()
        self.d.accepted = False
        self.run_timer()
        self.assertEqual(self.d.started, [])
        self.assertEqual(read(self.journal / "receipt.json")["state"], "failed")

    def test_unresolved_native_worker_or_unreleased_capacity_keeps_dispatch_open(self):
        self.d.task.update(state="blocked", reason="scope_changed")
        for name, value in (("active", {"requestId": "unresolved"}), ("claim", True),
                            ("busy", True), ("release", False)):
            with self.subTest(gate=name):
                setattr(self.d, name, value)
                with self.assertRaisesRegex(RuntimeError, "test timeout"):
                    self.run_timer(count=0)
                self.assertFalse((self.journal / "receipt.json").exists())
                setattr(self.d, name, not value)
        self.run_timer()
        self.assertEqual(read(self.journal / "receipt.json")["state"], "failed")
        self.assertEqual(self.d.operations.count("begin-operator"), 1)

    def test_expired_window_closes_only_idle_native_campaign(self):
        self.d.lost = "authorize"
        with self.assertRaises(TimeoutError):
            self.run_timer()
        self.d.queue[self.d.brief["queueRequestId"]]["reservation"]["end"] = EARLY
        self.d.task.update(state="queued", runs=[])
        self.run_timer()
        self.assertEqual(self.d.started, [])
        rec = read(self.journal / "receipt.json")
        self.assertEqual((rec["state"], rec["evidence"]["reason"]), ("failed", "campaign_window_closed"))

    def test_final_change_request_exhausted_requires_exact_core_refusal(self):
        def timer(message):
            d = self.d.runner()
            d.api = lambda path, data=None: (Operator.api(d, path, data) if path.endswith("/codex-review")
                                             else self.d.api(path, data))
            error = HTTPError("http://localhost", 409, "conflict", {}, BytesIO(json.dumps({
                "ok": False, "code": "CODING_AUTONOMY_CONFLICT", "message": message}).encode()))
            with patch("pipeline_operator.urlopen", side_effect=error), patch(
                    "pipeline_operator.time.sleep", side_effect=[None] * 4 + [RuntimeError("timeout")]):
                d.run()

        with self.assertRaises(Stop):
            timer("Cannot verify the current PR for this Codex verdict")
        self.assertFalse((self.journal / "receipt.json").exists())
        timer(EXHAUSTED)
        self.assertEqual(len(self.d.started), 1)
        receipt = read(self.journal / "receipt.json")
        self.assertEqual(receipt["state"], "failed")
        self.assertEqual(receipt["evidence"]["reviewRefusal"]["requestId"], self.d.started[0])

    def test_no_candidates_wrong_executor_and_busy_operator_do_not_submit(self):
        with (self.root / "operator.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.run_timer()
        self.d.brief["executorId"] = "other"
        self.run_timer()
        self.d.jobs.clear()
        self.run_timer()
        self.assertEqual(self.d.operations, [])

    def test_missing_review_bridge_waits_for_socket_before_starting_a_turn(self):
        self.socket.return_value = False
        with self.assertRaisesRegex(RuntimeError, "test timeout"):
            self.run_timer(count=0)
        self.assertEqual(len(self.d.queue), 1)
        self.assertEqual(self.d.started, [])
        self.socket.return_value = True
        self.run_timer()
        self.assertEqual(len(self.d.started), 2)

    def test_changed_queue_intent_is_never_authorized(self):
        self.d.lost = "begin-operator"
        with self.assertRaises(TimeoutError):
            self.run_timer()
        next(iter(self.d.queue.values()))["intentHash"] = "9" * 64
        with self.assertRaisesRegex(Stop, "intent changed"):
            self.run_timer()
        self.assertNotIn("authorize", self.d.operations)

    def test_different_queue_id_cannot_replace_bound_campaign(self):
        self.d.lost = "authorize"
        with self.assertRaises(TimeoutError):
            self.run_timer()
        self.d.brief["queueRequestId"] = str(uuid4())
        with self.assertRaisesRegex(Stop, "different queue"):
            self.run_timer()
        self.assertNotIn("finish-operator", self.d.operations)

    def test_untrusted_ids_and_different_native_harness_stop_before_review(self):
        self.d.brief["approvalId"] = "../other"
        with self.assertRaises(Stop):
            self.run_timer()
        self.assertFalse(self.d.operations)
        self.d.brief["approvalId"] = APPROVAL
        self.d.task["runs"][0]["harness"] = "different"
        with self.assertRaisesRegex(Stop, "executor"):
            self.run_timer()
        self.assertFalse(self.d.started)


if __name__ == "__main__":
    unittest.main()
