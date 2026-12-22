"""Follow one authorized Hermes campaign through CI and independent Codex reviews.

All model work, edits, publication, budgets and PR identity checks stay with
the native owners. This operator process has no Git or merge capability.
"""
import argparse
from datetime import datetime, timezone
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
from urllib.request import Request, urlopen

import review_mcp

AUTONOMY = "/api/pipeline/coding-autonomy"
QUEUE = "/api/cluster/schedule/work-queue/"
ACTIVE = ("dispatching", "running")
TERMINAL = ("completed", "failed", "interrupted")


class Stop(RuntimeError):
    pass


class Refresh(Exception):
    """Read the same campaign again after a definite conflict with no side effect."""


def require(condition, reason):
    if not condition:
        raise Stop(reason)


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def unique(items):
    result = {}
    for key, value in items:
        require(key not in result, "Duplicate review field")
        result[key] = value
    return result


def save(path, data):
    """Publish once, before the effect. Never silently replace a receipt."""
    with path.open("x", encoding="utf-8") as file:
        json.dump(data, file, ensure_ascii=False, allow_nan=False)
        file.flush()
        os.fsync(file.fileno())
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def ready(task):
    runs, pr, delivery = task["runs"], task["pr"], task["delivery"]
    require(task["taskStatus"] == "review" and runs and pr and delivery
            and runs[-1].get("harness") == "hermes" and runs[-1].get("finishedAt")
            and not runs[-1]["pendingInferenceCount"] and runs[-1]["head"] == pr["head"]
            and re.fullmatch("[a-f0-9]{40}", pr["head"])
            and delivery["head"] == pr["head"] and delivery["headMatches"] is True
            and delivery["state"] == "open" and not delivery["merged"] and delivery["ci"] == "success",
            "Current publication is not verified")


class Driver:
    def __init__(self, args):
        self.args = args
        self.root = args.state.resolve() / args.campaign

    def api(self, path, data=None):
        body = None if data is None else json.dumps(data).encode()
        req = Request(self.args.core.rstrip("/") + path, data=body, headers={
            "Content-Type": "application/json", "X-Service-Caller": self.args.actor, "X-AgentX-Caller": "operator"})
        try:
            with urlopen(req, timeout=45) as response:
                result = json.load(response)
        except HTTPError as error:
            if error.code == 409 and path.endswith("/codex-review"):
                reply = json.load(error)
                if reply.get("message") == "Autonomy state changed; refresh the same request":
                    raise Refresh from error
            raise Stop(f"Core HTTP {error.code}. Reconcile this campaign.") from error
        require(result["ok"] is True, "Core refused the request")
        return result["data"]

    def queue(self, op, *args):
        command = [str(self.args.queue), op, "--actor", self.args.actor, "--core", self.args.core, *map(str, args)]
        reply = subprocess.run(command, capture_output=True, timeout=55, check=False)
        if op == "reserve" and reply.returncode == 1:
            # Only a definite resource conflict permits waiting for the same
            # slot. Do not interpret transport errors as permission to restart.
            refusal = json.loads(reply.stdout or "{}")
            if refusal.get("ok") is False and refusal.get("code") == "HEAVY_QUEUE_CONFLICT":
                raise Refresh
        require(reply.returncode == 0, f"Check queue {op} under the saved identity")
        return json.loads(reply.stdout)["data"]

    def task(self):
        status = self.api(AUTONOMY)
        matches = [row for row in status["tasks"] if row["pipelineId"] == self.args.task]
        require(len(matches) == 1, "Unknown task")
        task = matches[0]
        require(status["enabled"] and task["authorized"] and task["queueRequestId"] == self.args.campaign
                and "codexReviews" in task, "Stopped, changed or unsupported campaign")
        return task

    def window(self):
        job = self.api(QUEUE + self.args.campaign)
        require(job["id"] == self.args.campaign and job["source"]["taskId"] == self.args.task
                and job["source"]["type"] == "coding" and job["executor"]["mode"] == "operator"
                and job["state"] in ACTIVE and job["dispatchId"] and job["reservation"]["start"] <= stamp()
                < job["reservation"]["end"], "Original coding campaign is not active")
        return job["reservation"]["end"]

    def begin(self, pr, folder, digest=None):
        request = folder / "request.json"
        if not request.exists():
            manifest = {"schema": "agentx.codex-review/v1", "format": "pipeline-v1",
                        "repository": pr["repository"], "pullRequest": pr["number"],
                        "head": pr["head"], "chat": self.args.session}
            if digest is not None:
                require(isinstance(digest, str) and re.fullmatch("[a-f0-9]{64}", digest), "Invalid criteria digest")
                manifest.update(criteriaSha256=digest, campaign=self.args.campaign)
            end = self.window()
            save(request, {
                "key": f"codex-{self.args.campaign}-{pr['head']}",
                "title": f"Codex review of Pipeline {self.args.task} PR #{pr['number']}",
                "kind": "diagnostic", "hosts": self.args.host, "estimatedMinutes": self.args.minutes,
                "notBefore": stamp(), "startBefore": end,
                "source": {"type": "coding", "taskId": self.args.task,
                           "ref": json.dumps(manifest, separators=(",", ":"))},
                "executor": {"mode": "operator", "receiptRef": str(folder / "receipt.json")}})
        saved = json.loads(request.read_bytes())
        binding = json.loads(saved["source"]["ref"])
        require(binding.get("criteriaSha256") == digest and (not digest or binding.get("campaign") == self.args.campaign),
                "Saved review differs from the approved criteria")
        # Core returns the original request on a repeated key and identical bytes.
        job = self.queue("submit", "--file", request)
        require(job["key"] == f"codex-{self.args.campaign}-{pr['head']}"
                and job["executor"]["receiptRef"] == str(folder / "receipt.json"),
                "Review request identity changed")
        if job["state"] == "requested":
            job = self.queue("reserve", "--id", job["id"], "--revision", job["revision"], "--start", stamp())
        if job["state"] == "reserved":
            job = self.queue("begin-operator", "--id", job["id"], "--revision", job["revision"])
        require(job["state"] == "dispatching" and job["dispatchId"]
                and job["reservation"]["start"] <= stamp() < job["reservation"]["end"],
                "Inspect the saved review dispatch")
        return job

    def exchange(self, job, operation):
        answer = review_mcp.call(self.args.socket, {"operation": operation, "requestId": job["id"]})
        return answer.get("structuredContent")

    def settle(self, folder):
        # This journal is also checked before reading the current task. A changed
        # task, paused switch or closed window must not orphan an existing turn.
        job = json.loads((folder / "dispatch.json").read_bytes())
        manifest = json.loads(job["source"]["ref"])
        receipt_path = folder / "receipt.json"
        if not receipt_path.exists():
            answer = self.exchange(job, "status")
            if answer and answer.get("state") == "checking":
                return False
            require(answer and answer["requestId"] == job["id"] and answer["head"] == manifest["head"]
                    and answer["pullRequest"] == manifest["pullRequest"],
                    "Unconfirmed Codex start. Inspect status with the original UUID.")
            if answer["state"] not in TERMINAL:
                return False
            require(answer.get("threadId") and answer.get("turnId"), "Missing native identity")
            release = self.api(QUEUE + job["id"] + "/operator-release?dispatchId=" + job["dispatchId"])
            require(release["contract"] == "agentx.operator-release/v1"
                    and release["authority"] == "core.runtime-coordination"
                    and release["queueRequestId"] == job["id"] and release["dispatchId"] == job["dispatchId"],
                    "Mismatched release receipt")
            if release["runtimeReleased"] is not True:
                return False
            evidence = {k: answer.get(k) for k in ("requestId", "head", "pullRequest", "threadId", "turnId", "state", "review")}
            if "criteriaSha256" in answer:
                evidence["criteriaSha256"] = answer["criteriaSha256"]
            save(receipt_path, {
                "contract": "agentx.operator-heavy-work/v1", "queueRequestId": job["id"],
                "dispatchId": job["dispatchId"], "actor": self.args.actor, "receiptRef": str(receipt_path),
                "state": "completed" if answer["state"] == "completed" else "failed",
                "runtimeReleased": True, "release": release, "evidence": evidence})
        current = self.api(QUEUE + job["id"])
        if current["state"] in ACTIVE:
            require(current["dispatchId"] == job["dispatchId"], "Review dispatch changed")
            current = self.queue("finish-operator", "--id", job["id"], "--revision", current["revision"],
                                 "--file", receipt_path)
        digest = hashlib.sha256(receipt_path.read_bytes()).hexdigest()
        require(current["state"] == "completed" and current["releaseReceipt"]["receiptSha256"] == digest,
                "Review failed or terminal receipt is unverified")
        recorded = json.loads(receipt_path.read_bytes())["evidence"]
        require(recorded.get("criteriaSha256") == manifest.get("criteriaSha256"),
                "The completed review did not attest to the approved criteria")
        save(folder / "released.json", {"requestId": job["id"], "sha256": digest})
        return True

    def step(self):
        for dispatch in self.root.glob("*/dispatch.json"):
            if not (dispatch.parent / "released.json").exists() and not self.settle(dispatch.parent):
                return
        task = self.task()
        if task["state"] != "ready_for_review":
            self.window()
            # The active runner projects its native stage (tool, model_wait, etc.).
            working = task["runs"] and not task["runs"][-1].get("finishedAt")
            require(task["state"] in ("queued", "waiting_ci", "correction")
                    or (working and task["state"] not in ("blocked", "closed", "stop_requested", "stopping", "stopped")),
                    "Task is not reviewable. Check its native receipt.")
            return
        ready(task)
        pr = task["pr"]
        prior = next((r for r in task["codexReviews"] if r["head"] == pr["head"]), None)
        if prior:
            require(prior["verdict"] in ("approve", "needs_human"), "No new commit after review")
            return prior
        self.window()
        folder = self.root / pr["head"]
        folder.mkdir(exist_ok=True)
        if not (folder / "dispatch.json").exists():
            job = self.begin(pr, folder, task.get("codexCriteriaSha256"))
            save(folder / "dispatch.json", job)
            print(f"Codex {job['id']} PR #{pr['number']} {pr['head']}", flush=True)
            # The persisted intent always converts subsequent starts to status,
            # including after a transport failure or a process restart.
            self.exchange(job, "start")
            return
        raw = (folder / "receipt.json").read_text(encoding="utf-8")
        receipt = json.loads(raw)
        review = receipt["evidence"].get("review")
        require(isinstance(review, str), "Missing review")
        json.loads(review, object_pairs_hook=unique)
        result = self.api(f"{AUTONOMY}/tasks/{self.args.task}/codex-review",
                          {"confirm": True, "requestId": receipt["queueRequestId"], "receipt": raw})
        decision, = [r for r in result["codexReviews"] if r["requestId"] == receipt["queueRequestId"]]
        print(f"Core {decision['verdict']} {pr['head']}", flush=True)
        if decision["verdict"] != "request_changes":
            return decision

    def run(self):
        self.root.mkdir(parents=True, exist_ok=True)
        deadline = time.monotonic() + self.args.timeout * 60
        with (self.root / "lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            while time.monotonic() < deadline:
                try:
                    decision = self.step()
                except Refresh:
                    decision = None
                if decision:
                    return decision
                time.sleep(10)
        raise Stop("Observation timed out. Resume with the same campaign and journal.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("core", "socket", "actor", "session", "task", "campaign"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--queue", type=Path, required=True)
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--host", action="append", required=True)
    parser.add_argument("--minutes", type=int, required=True, help="Estimated minutes per Codex review")
    parser.add_argument("--timeout", type=int, required=True, help="Overall observation limit in minutes")
    args = parser.parse_args()
    if (not re.fullmatch(r"[a-zA-Z0-9._-]{1,100}", args.actor) or not args.session.strip()
            or not review_mcp.UUID.fullmatch(args.campaign) or not re.fullmatch("[0-9]+", args.task)
            or min(args.minutes, args.timeout) < 1):
        parser.error("Check actor, session, campaign UUID, numeric task and duration estimates")
    os.umask(0o077)
    try:
        result = Driver(args).run()
        print(json.dumps(result))
        return 0 if result["verdict"] == "approve" else 2
    except Stop as error:
        print(str(error), file=sys.stderr)
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        print(f"Check {type(error).__name__} and resume with the same campaign journal.", file=sys.stderr)
    return 3


if __name__ == "__main__":
    sys.exit(main())
