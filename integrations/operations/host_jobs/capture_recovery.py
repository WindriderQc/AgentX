"""Local operator proof of a refused capture, never an override of a capture outcome."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re

from .store import JobError, Store, exact_id, exact_request, load, lock, now


def require(ok):
    if not ok:
        raise JobError("CAPTURE_UNPROVEN", "The scheduled capture refusal is not proven.")


def instant(text):
    value = datetime.fromisoformat(text.replace("Z", "+00:00"))
    require(value.tzinfo is not None)
    return value.astimezone(timezone.utc)


def stopped(pid):
    require(type(pid) is int and pid > 1)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    return False


def ownership(supervisor, worker, job, request):
    central = supervisor.record(request)
    local = worker.record(request)
    identifier = job["id"]
    own = supervisor.state()["jobs"][identifier]
    cfg = supervisor.config()
    host = cfg["hosts"][job["hostId"]]
    require(central["job"] == supervisor.job(cfg, identifier) and central["host"] == host
            and host["transport"] == "local" and Path(host["stateRoot"]).resolve() == worker.root
            and job["kind"] == central["job"]["kind"] == "recovery-capture"
            and central["job"]["enabled"] is True and central["trigger"] == "scheduled"
            and central["dueAt"] == own["lastDueAt"]
            and own["lastRequest"] == own["activeRequest"] == request
            and load(worker.root / (identifier + ".active.json")) == {"requestId": request})
    for row in (local, central):
        require(row["jobId"] == identifier and row["requestId"] == request
                and row["state"] == "unknown" and row["code"] == "NATIVE_OUTCOME_UNKNOWN"
                and row["exitCode"] == 3 and row["finishedAt"] == local["finishedAt"])
    require(local["phase"] == "executing" and central["phase"] == "dispatched"
            and stopped(local["workerPid"]) and stopped(local["childPid"]))
    return local, central


def evidence(worker, root, local, previous, core):
    request = local["requestId"]
    output = load(worker.root / "private-logs" / (request + ".stdout"))
    before = root / "runs" / previous
    prior = load(before / "capture.private.json")
    # The capture handler creates its request directory BEFORE queue submission
    # and keeps it even on failure. Absence alone is never sufficient proof.
    require(previous != request and output["attemptState"] == "unknown"
            and output["attemptVerified"] is False and output["code"] == "NATIVE_OUTCOME_UNKNOWN"
            and prior["requestId"] == previous and prior["state"] == "failed"
            and instant(prior["startedAt"]) < instant(local["startedAt"]) <= instant(output["checkedAt"])
            <= instant(local["finishedAt"]) < instant(prior["finishedAt"]) <= datetime.now(timezone.utc))
    for folder in ("runs", "generations"):
        require(request not in os.listdir(root / folder))
    active = exact_request(load(root / "active.private.json")["requestId"])
    current = load(root / "runs" / active / "capture.private.json")
    latest = load(root / "latest.private.json")
    require(active != request and current["requestId"] == active and current["state"] in ("complete", "failed")
            and latest["generation"] != request and output.get("generation") != request)
    queue = load(before / "queue.private.json")
    release = before / "operator-terminal.private.json"
    terminal = load(release)
    receipt = core["releaseReceipt"]
    require(queue["key"].endswith(":" + previous) and core["key"] == queue["key"]
            and core["id"] == terminal["queueRequestId"] == queue["id"]
            and core["dispatchId"] == queue["dispatchId"] == terminal["dispatchId"] == receipt["operationId"]
            and core["state"] == receipt["state"] == terminal["state"] == "failed"
            and terminal["runtimeReleased"] is True and receipt["receiptRef"] == str(release)
            and receipt["confirmation"] == "EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED"
            and receipt["receiptSha256"] == hashlib.sha256(release.read_bytes()).hexdigest())
    return [output, prior, current, latest, receipt]


def recover(root, supervisor_root, request, previous, core_receipt, actor, confirm=None):
    """Close only the worker's refused occurrence. Supervisor reads it via reconcile."""
    try:
        require(os.name == "posix" and re.fullmatch(r"[a-zA-Z0-9_.-]{1,100}", actor))
        worker, supervisor = Store(root), Store(supervisor_root)
        identifier = exact_id(worker.record(exact_request(request))["jobId"])
        job = worker.job(worker.config(), identifier)
        options = job["options"]
        base = Path(options["stateRoot"]).resolve(strict=True)
        require(worker.root != supervisor.root and job["kind"] == "recovery-capture"
                and Path(load(Path(options["config"]))["root"]).resolve(strict=True) == base)
        with lock(worker.root / (identifier + ".worker.lock"), False), lock(base / "capture.lock", False), supervisor.locked():
            local, central = ownership(supervisor, worker, job, request)
            proof = evidence(worker, base, local, exact_request(previous), load(Path(core_receipt))["data"])
            encoded = json.dumps([actor, job, central, local, proof], sort_keys=True, separators=(",", ":")).encode()
            digest = hashlib.sha256(encoded).hexdigest()
            if confirm is not None:
                require(confirm == digest)
                updated = {**local, "state": "failed", "phase": "terminal", "code": "CAPTURE_PRECHECK_REFUSED",
                           "reconciliation": {"at": now(), "actor": actor, "sha256": digest, "original": local,
                                              "previousRequest": previous, "previousRelease": proof[-1]}}
                worker.write_record(updated)
                require(worker.record(request) == updated)
            return {"requestId": request, "sha256": digest, "applied": confirm is not None}
    except (OSError, KeyError, ValueError, TypeError, AttributeError, OverflowError) as exc:
        raise JobError("CAPTURE_UNPROVEN", "Incomplete capture refusal receipts.") from exc


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("root", "supervisor-root", "request", "previous", "core-receipt", "actor"):
        parser.add_argument("--" + key, required=True)
    parser.add_argument("--confirm")
    try:
        print(json.dumps(recover(**vars(parser.parse_args()))))
    except JobError as error:
        parser.error(error.code)
