"""Run one owner-approved Pipeline brief through the native campaign and review gates.

Run periodically with the same private --state. Only Core decides which
briefs have approval. A repeated invocation reconciles the original queue
request, native workers and review dispatches. There is no merge action.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from pipeline_review import ACTIVE, AUTONOMY, QUEUE, Driver, Refresh, Stop, ready, require, save, stamp, unique
from pipeline_operator_telegram import notify_owner
from review_mcp import UUID

BRIEFS = AUTONOMY + "/briefs/operator"
NATIVE = "/api/runtime-bridges/coding-dispatch/status?"
FINISHED = ("blocked", "stopped", "closed")
EXHAUSTED = "The original coding budget cannot admit another correction"
INSTANT = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z")


def read(path):
    return json.loads(path.read_bytes(), object_pairs_hook=unique)


def record(path, data):
    if not path.exists():
        save(path, data)
    else:
        require(read(path) == data, "Campaign identity changed; reconcile the original journal")


def binding(row):
    value = {k: row[k] for k in ("approvalId", "pipelineId", "executorId", "notBefore", "expiresAt", "minutes")}
    require(UUID.fullmatch(value["approvalId"]) and re.fullmatch(r"[0-9]+", value["pipelineId"])
            and INSTANT.fullmatch(value["notBefore"]) and INSTANT.fullmatch(value["expiresAt"])
            and value["notBefore"] < value["expiresAt"] and type(value["minutes"]) is int
            and 1 <= value["minutes"] <= 10080, "Invalid approved campaign")
    return value


class Operator(Driver):
    """The inherited driver owns the independently queued Codex reviews."""

    def __init__(self, args):
        self.args = args
        self.base = args.state.resolve()
        self.session = args.session

    def api(self, path, data=None):
        native_status = path.startswith(NATIVE)
        if not native_status and not path.endswith("/codex-review"):
            return super().api(path, data)
        # The interactive driver hands every refused review back to its
        # operator. This unattended caller may conclude only the specific
        # verified refusal to spend an exhausted correction budget.
        require(not native_status or data is None, "Worker status must be read-only")
        req = Request(self.args.core.rstrip("/") + path, data=None if native_status else json.dumps(data).encode(), headers={
            "Content-Type": "application/json", "X-Service-Caller": self.args.actor, "X-AgentX-Caller": "operator"})
        try:
            with urlopen(req, timeout=45) as response:
                result = json.load(response)
        except HTTPError as error:
            if not native_status and error.code == 409:
                reply = json.load(error)
                if reply.get("message") == "Autonomy state changed; refresh the same request":
                    raise Refresh from error
                if (reply.get("ok") is False and reply.get("code") == "CODING_AUTONOMY_CONFLICT"
                        and reply.get("message") == EXHAUSTED):
                    self.refused_review(data)
                    raise Refresh from error
            raise Stop(f"Core HTTP {error.code}. Reconcile this campaign.") from error
        if native_status:
            # The dispatch bridge returns status/data. Core's compatibility
            # middleware also sets ok; a contradictory result must never pass.
            require(result.get("status") == "success" and result.get("ok", True) is True,
                    "Worker status unavailable")
        else:
            require(result["ok"] is True, "Core refused the Codex review")
        return result["data"]

    def refused_review(self, data):
        raw = data["receipt"].encode()
        receipt = json.loads(raw, object_pairs_hook=unique)
        evidence = receipt["evidence"]
        head = evidence["head"]
        require(re.fullmatch("[a-f0-9]{40}", head) and UUID.fullmatch(data["requestId"])
                and receipt["state"] == "completed" and receipt["runtimeReleased"] is True
                and receipt["queueRequestId"] == evidence["requestId"] == data["requestId"]
                and json.loads(evidence["review"], object_pairs_hook=unique)["verdict"] == "request_changes",
                "Unconfirmed refused review")
        folder = self.root / head
        digest = hashlib.sha256(raw).hexdigest()
        proof = read(folder / "released.json")
        job = self.api(QUEUE + data["requestId"])
        require(proof == {"requestId": job["id"], "sha256": digest}
                and job["id"] == data["requestId"] and job["state"] == "completed"
                and job["dispatchId"] == receipt["dispatchId"]
                and job["releaseReceipt"]["receiptSha256"] == digest,
                "Unverified review release")
        record(folder / "refusal.json", {**proof, "reason": EXHAUSTED, "head": head,
                                        "pullRequest": evidence["pullRequest"]})

    def begin(self, pr, folder, digest=None):
        # Never spend a dispatch if the local bridge is already known to
        # be absent. After a send, Driver may only poll the original UUID.
        if not Path(self.args.socket).is_socket():
            raise Refresh
        return super().begin(pr, folder, digest)

    def discover(self):
        rows = self.api(BRIEFS)["jobs"]
        jobs = {}
        for row in rows:
            if row["executorId"] == self.args.executor:
                brief = binding(row)
                require(brief["approvalId"] not in jobs, "Duplicate campaign identity")
                jobs[brief["approvalId"]] = row

        # The queue may already have committed begin-operator on a lost
        # response, even if the brief has since left the start window.
        for path in sorted(self.base.glob("*/approval.json")):
            if (path.parent / "closed.json").exists():
                continue
            brief = binding(read(path))
            if brief["executorId"] != self.args.executor:
                continue
            approval = brief["approvalId"]
            require(path.parent.name == approval, "Moved campaign journal")
            if approval not in jobs:
                if (path.parent / "queue.json").exists() or (path.parent / "submitting.json").exists():
                    return brief, False
            else:
                return jobs[approval], True
        for row in sorted(jobs.values(), key=lambda r: not r.get("queueRequestId")):
            if (self.base / row["approvalId"] / "closed.json").exists():
                continue
            if row.get("queueRequestId") or row["notBefore"] <= stamp() < row["expiresAt"]:
                return row, True
        return None, False

    def bind(self, row):
        self.brief = binding(row)
        self.approval = row["approvalId"]
        self.args.task = row["pipelineId"]
        self.args.session = self.session or self.approval
        self.folder = self.base / self.approval
        self.receipt = self.folder / "receipt.json"
        self.folder.mkdir(mode=0o700, exist_ok=True)
        record(self.folder / "approval.json", self.brief)
        record(self.folder / "operator.json", {
            "actor": self.args.actor, "core": self.args.core, "session": self.args.session,
            "codingHosts": self.args.coding_host, "reviewHosts": self.args.host,
            "reviewMinutes": self.args.minutes})
        self.request = {
            "key": "brief-" + self.approval, "title": "Pipeline coding and review " + self.args.task,
            "kind": "other", "hosts": self.args.coding_host, "estimatedMinutes": row["minutes"],
            "notBefore": row["notBefore"], "startBefore": row["expiresAt"],
            "source": {"type": "coding", "ref": "codex:" + self.args.session, "taskId": self.args.task},
            "executor": {"mode": "operator", "receiptRef": str(self.receipt)}}

    def check_job(self, job):
        require(UUID.fullmatch(job["id"]) and re.fullmatch("[a-f0-9]{64}", job["intentHash"])
                and all(job.get(k) == self.request[k] for k in (
            "key", "source", "executor", "kind", "estimatedMinutes", "notBefore", "startBefore")),
            "Queue campaign differs from the approved brief")
        if hasattr(self.args, "campaign"):
            require(job["id"] == self.args.campaign, "Queue request changed")
        saved = self.folder / "queue.json"
        if saved.is_file():
            require(job["intentHash"] == read(saved)["intentHash"], "Approved queue intent changed")
        return job

    def transition(self, op, job, *args):
        return self.check_job(self.queue(op, "--id", job["id"], "--revision", job["revision"], *args))

    def dispatch(self, row, listed):
        manifest = self.folder / "request.json"
        record(manifest, self.request)
        saved = self.folder / "queue.json"
        linked = row.get("queueRequestId")
        if saved.exists() or linked:
            self.args.campaign = read(saved)["queueRequestId"] if saved.exists() else linked
            require(UUID.fullmatch(self.args.campaign) and (not linked or self.args.campaign == linked),
                    "Approval belongs to a different queue request")
            job = self.check_job(self.api(QUEUE + self.args.campaign))
        else:
            # Only an identical manifest may be resubmitted on lost transport.
            record(self.folder / "submitting.json", {"key": self.request["key"]})
            job = self.check_job(self.queue("submit", "--file", manifest))
            self.args.campaign = job["id"]
        self.identity = {"approvalId": self.approval, "queueRequestId": self.args.campaign}
        record(saved, {**self.identity, "intentHash": job["intentHash"]})
        self.root = self.folder / "reviews" / self.args.campaign
        if job["state"] in ("requested", "reserved", "cancelled"):
            require(not linked and not (self.folder / "dispatch.json").exists(),
                    "A linked campaign lost its dispatch")
            if not listed or stamp() >= self.brief["expiresAt"] or job["state"] == "cancelled":
                if job["state"] != "cancelled":
                    job = self.transition("cancel", job)
                require(job["state"] == "cancelled", "Cancellation is unconfirmed")
                record(self.folder / "closed.json", {**self.identity, "state": "cancelled"})
                return None
            if job["state"] == "requested" or job["reservation"]["end"] <= stamp():
                job = self.transition("reserve", job, "--start", stamp())
            if job["state"] == "reserved":
                if not (job["reservation"]["start"] <= stamp() < job["reservation"]["end"]):
                    return None
                job = self.transition("begin-operator", job)
        require(job["state"] in (*ACTIVE, "completed", "failed") and UUID.fullmatch(job["dispatchId"]),
                "Unresolved campaign dispatch")
        self.dispatch_id = job["dispatchId"]
        self.end = job["reservation"]["end"]
        record(self.folder / "dispatch.json", {**self.identity, "dispatchId": self.dispatch_id})
        return job

    def authorize(self):
        path = self.folder / "authorization.json"
        if not path.exists():
            # Core CAS binds the immutable approval and dispatch, and returns
            # any prior outcome for the same tuple, including definite refusal.
            result = self.api(f"{BRIEFS}/{self.args.task}/authorize", read(self.folder / "dispatch.json"))
        else:
            result = read(path)
        require(result["pipelineId"] == self.args.task and result["queueRequestId"] == self.args.campaign
                and type(result["authorized"]) is bool, "Unconfirmed authorization")
        record(path, result)
        return result

    def observation(self):
        state = self.api(AUTONOMY)
        matches = [t for t in state["tasks"] if t["pipelineId"] == self.args.task]
        require(len(matches) == 1 and matches[0]["queueRequestId"] == self.args.campaign,
                "Autonomy no longer identifies this dispatch")
        task = matches[0]
        require(all(r["executorId"] == self.args.executor and r["harness"] == "hermes" for r in task["runs"]),
                "Unexpected native executor")
        return state, task

    def terminal(self):
        state, task = self.observation()
        refusal = None
        expired = self.end <= stamp()
        if task["state"] == "ready_for_review":
            ready(task)
            decisions = [r for r in task["codexReviews"] if r["head"] == task["pr"]["head"]]
            reason = self.root / task["pr"]["head"] / "refusal.json"
            if decisions:
                decision, = decisions
                require(decision["codingRequestId"] == task["runs"][-1]["requestId"]
                        and decision["pullRequest"] == task["pr"]["number"]
                        and decision.get("criteriaSha256") == task.get("codexCriteriaSha256")
                        and decision["verdict"] in ("approve", "needs_human"), "Mismatched final Codex decision")
                result = "completed" if decision["verdict"] == "approve" else "failed"
            elif reason.exists():
                refusal = read(reason)
                require(refusal["head"] == task["pr"]["head"] and refusal["pullRequest"] == task["pr"]["number"],
                        "Refusal no longer identifies the reviewed change")
                result = "failed"
            elif expired:
                result = "failed"
            else:
                return None
        elif task["state"] in FINISHED or (expired and task["state"] in ("queued", "correction", "waiting_ci")):
            result = "failed"
        else:
            return None
        if state["active"] or any(not r.get("finishedAt") or r["pendingInferenceCount"] for r in task["runs"]):
            raise Refresh
        card = self.api("/api/pipeline/tasks/" + self.args.task)["task"]
        require(card["pipelineId"] == self.args.task, "Pipeline card mismatch")
        if card.get("codingCapacity") or card.get("automationLease"):
            raise Refresh
        evidence = {k: task.get(k) for k in ("pipelineId", "pr", "delivery", "codexReviews", "runs", "state", "reason")}
        if refusal:
            evidence.update(reason="review_budget_exhausted", reviewRefusal=refusal)
        elif expired and task["state"] not in FINISHED and result == "failed":
            job = self.check_job(self.api(QUEUE + self.args.campaign))
            require(job["dispatchId"] == self.dispatch_id and job["reservation"]["end"] == self.end,
                    "Expired campaign identity changed")
            evidence.update(reason="campaign_window_closed")
        if task["runs"]:
            req = task["runs"][-1]["requestId"]
            native = self.api(NATIVE + urlencode({"executorId": self.args.executor, "requestId": req}))
            run = native.get("run") or {}
            if native["busy"] or run.get("phase") != "finished":
                raise Refresh
            require(run["requestId"] == req and run["executorId"] == self.args.executor
                    and run["harness"] == "hermes", "Wrong native release identity")
            evidence["native"] = {"requestId": req, "phase": run["phase"], "executorId": run["executorId"]}
        return result, evidence

    def checkpoint(self, state, evidence):
        # A review may still be waiting for a free slot as the campaign
        # expires. Cancel only an undispatched request with this exact key.
        for path in self.root.glob("*/request.json"):
            if not (path.parent / "released.json").exists():
                key = "codex-" + self.args.campaign + "-" + path.parent.name
                require(read(path)["key"] == key, "Review identity mismatch")
                job = self.queue("submit", "--file", path)
                require(job["key"] == key and job["state"] in ("requested", "reserved", "cancelled"),
                        "Reconcile outstanding review before closing its campaign")
                if job["state"] != "cancelled":
                    cancelled = self.queue("cancel", "--id", job["id"], "--revision", job["revision"])
                    require(cancelled["id"] == job["id"] and cancelled["state"] == "cancelled",
                            "Pending review release not confirmed")
        release = self.api(QUEUE + self.args.campaign + "/operator-release?dispatchId=" + self.dispatch_id)
        require(release["contract"] == "agentx.operator-release/v1"
                and release["authority"] == "core.runtime-coordination"
                and release["queueRequestId"] == self.args.campaign and release["dispatchId"] == self.dispatch_id,
                "Wrong native release proof")
        if release["runtimeReleased"] is not True:
            raise Refresh
        save(self.receipt, {
            "contract": "agentx.operator-heavy-work/v1", "queueRequestId": self.args.campaign,
            "dispatchId": self.dispatch_id, "actor": self.args.actor, "receiptRef": str(self.receipt),
            "state": state, "runtimeReleased": True, "release": release, "evidence": evidence})

    def complete(self):
        job = self.check_job(self.api(QUEUE + self.args.campaign))
        require(job["dispatchId"] == self.dispatch_id, "Campaign dispatch changed")
        receipt = read(self.receipt)
        require(receipt["queueRequestId"] == self.args.campaign and receipt["dispatchId"] == self.dispatch_id
                and receipt["actor"] == self.args.actor and receipt["evidence"]["pipelineId"] == self.args.task,
                "Wrong private receipt")
        if job["state"] in ACTIVE:
            job = self.transition("finish-operator", job, "--file", self.receipt)
        digest = hashlib.sha256(self.receipt.read_bytes()).hexdigest()
        require(job["state"] == receipt["state"] and job["releaseReceipt"]["receiptSha256"] == digest
                and job["releaseReceipt"]["authority"] == "operator-attestation",
                "Campaign closure not verified")
        finished = self.api(f"{BRIEFS}/{self.args.task}/finish", self.identity)
        require(finished["completed"] is True and finished["pipelineId"] == self.args.task,
                "Brief completion not recorded")
        notify_owner(self.folder, getattr(self.args, "owner_env", None), finished.get("ownerMessage"))
        record(self.folder / "closed.json", {**self.identity, "state": job["state"], "sha256": digest})
        print(f"Pipeline {self.args.task} {job['state']} {job['id']}", flush=True)

    def observe(self, authorization):
        if authorization["authorized"] is False:
            self.checkpoint("failed", {"pipelineId": self.args.task, "state": "refused",
                                       "reason": authorization["reason"], "runs": []})
            return
        # Settle a previously admitted review even if the task was stopped.
        for path in self.root.glob("*/dispatch.json"):
            if not (path.parent / "released.json").exists() and not self.settle(path.parent):
                return
        terminal = self.terminal()
        if terminal:
            self.checkpoint(*terminal)
        else:
            self.step()

    def run_one(self):
        row, listed = self.discover()
        if row is None:
            return
        self.bind(row)
        try:
            job = self.dispatch(row, listed)
        except Refresh:
            return  # Resource contention. The timer will use this same request.
        if not job:
            return
        if self.receipt.exists():
            self.complete()
            return
        require(job["state"] in ACTIVE, "Terminal campaign is missing its private receipt")
        authorization = self.authorize()
        self.root.mkdir(parents=True, exist_ok=True)
        deadline = time.monotonic() + self.args.timeout * 60
        with (self.root / "lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            while time.monotonic() < deadline:
                try:
                    self.observe(authorization)
                except Refresh:
                    pass
                if self.receipt.exists():
                    self.complete()
                    return
                time.sleep(10)
        raise Stop("Observation timed out. Reconcile the original campaign on the next invocation.")

    def run(self):
        self.base.mkdir(parents=True, exist_ok=True, mode=0o700)
        with (self.base / "operator.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return
            self.run_one()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("actor", "core", "executor", "socket"):
        parser.add_argument("--" + key, required=True)
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--queue", type=Path, required=True)
    parser.add_argument("--session")
    parser.add_argument("--owner-env", type=Path, help="Optional private owner Telegram environment file")
    parser.add_argument("--coding-host", action="append", required=True)
    parser.add_argument("--host", action="append", required=True, help="Review endpoint, repeat for each")
    parser.add_argument("--minutes", type=int, default=12, help="Estimated minutes per review")
    parser.add_argument("--timeout", type=int, default=75, help="Observation limit, never extends the campaign")
    args = parser.parse_args()
    if (not re.fullmatch(r"[a-zA-Z0-9._-]{1,100}", args.actor)
            or not args.state.is_absolute() or not args.queue.is_absolute() or not Path(args.socket).is_absolute()
            or (args.owner_env is not None and not args.owner_env.is_absolute())
            or (args.session is not None and not UUID.fullmatch(args.session)) or min(args.minutes, args.timeout) < 1):
        parser.error("Check actor, absolute paths, optional session UUID and duration estimates")
    os.umask(0o077)
    try:
        Operator(args).run()
        return 0
    except Stop as error:
        print(error, file=sys.stderr)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        print(f"Check {type(error).__name__} and reconcile with the same private journal.", file=sys.stderr)
    return 3


if __name__ == "__main__":
    sys.exit(main())
