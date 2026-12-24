"""Local recurring jobs require a matching dispatch from their installed supervisor."""
import json
import os
from pathlib import Path
import stat
import sys

from . import finance_refresh, schedule
from .store import JobError, LOCAL_WRAPPERS, load, now


def authorize(store, job, request_id, source_at):
    refused = JobError("LOCAL_DISPATCH_INVALID", "The local supervisor did not authorize this request.")
    root = Path(job["options"]["supervisorRoot"])
    if source_at or not root.is_absolute() or root.resolve() == store.root:
        raise refused
    identifier = job["id"]
    record = load(root / "runs" / (request_id + ".json"), {})
    accepted = record.get("job", {})
    host = record.get("host", {})
    current = load(root / "state.json", {}).get("jobs", {}).get(identifier, {})
    # Do not start a stale dispatch after a pause, reassignment or schedule change.
    installed = load(root / "config.json", {})
    live = next((row for row in installed.get("jobs", []) if row.get("id") == identifier), None)
    if (record.get("requestId") != request_id or record.get("jobId") != identifier
            or record.get("phase") != "dispatched" or record.get("state") != "running"
            or accepted.get("kind") != job["kind"] or accepted.get("id") != identifier
            or live != accepted or installed.get("hosts", {}).get(accepted["hostId"]) != host
            or host.get("transport") != "local" or not host.get("stateRoot")
            or Path(host["stateRoot"]).resolve() != store.root or current.get("activeRequest") != request_id):
        raise refused
    if record.get("trigger") == "manual" and job["kind"] == "finance-alert-refresh" and not record.get("dueAt"):
        return
    if (record.get("trigger") != "scheduled" or accepted.get("enabled") is not True or not record.get("dueAt")
            or current.get("lastScheduledRequest") != request_id or current.get("lastDueAt") != record["dueAt"]):
        raise refused
    due, _ = schedule.window(accepted["schedule"], schedule.instant(record["createdAt"]), kind=job["kind"])
    if due != schedule.instant(record["dueAt"]) or not schedule.dispatch_allowed(accepted["schedule"], due, schedule.instant(now())):
        raise refused


def command(job):
    options = job["options"]
    invalid = JobError("INVALID_CONFIGURATION", "Configure one installed local handler.", 503)
    if job["kind"] in LOCAL_WRAPPERS:
        if os.name != "posix" or set(options) != {"supervisorRoot", "executable"}:
            raise invalid
        executable = Path(options["executable"])
        if not executable.is_absolute() or not executable.is_file() or not os.access(executable, os.X_OK):
            raise invalid
        metadata = executable.stat()
        if metadata.st_uid not in {0, os.geteuid()} or metadata.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
            raise invalid
        return [str(executable)]
    if job["kind"] != "finance-alert-refresh" or set(options) != {"supervisorRoot", "endpoint"}:
        raise invalid
    try:
        finance_refresh.core_port(options["endpoint"])
    except (TypeError, ValueError):
        raise invalid
    return [sys.executable, "-I", str(Path(finance_refresh.__file__).resolve()), options["endpoint"]]


def _receipt(stdout):
    # Retain logs only on the worker. A stale, ambiguous, or partial answer
    # cannot certify this execution, even after a successful process exit.
    invalid = JobError("INVALID_LOCAL_RECEIPT", "No matching local completion receipt.")

    def unique(pairs):
        if len(dict(pairs)) != len(pairs):
            raise invalid
        return dict(pairs)

    try:
        return json.loads(stdout, object_pairs_hook=unique)
    except ValueError:
        raise invalid


def _failure_receipt(output):
    with output.open("rb") as stream:
        raw = stream.read(1025)
    if len(raw) <= 1024:
        try:
            return _receipt(raw.decode("utf-8"))
        except (UnicodeError, JobError):
            return None
    return None


def confirmed_deferral(output, request_id):
    return _failure_receipt(output) == {"kind": "local-wrapper", "requestId": request_id, "state": "deferred"}


def confirmed_triage_failure(output, request_id):
    receipt = _failure_receipt(output)
    return (isinstance(receipt, dict)
            and set(receipt) == {"kind", "requestId", "verified", "state", "phase", "pendingWrite", "pendingModel"}
            and receipt["kind"] == "gmail-triage" and receipt["requestId"] == request_id
            and receipt["state"] == "failed" and receipt["verified"] is False
            and receipt["phase"] in ("rules-check", "classification-validation", "review-validation")
            and receipt["pendingWrite"] is False and receipt["pendingModel"] is False)


def metrics(job, stdout, request_id):
    receipt = _receipt(stdout)
    invalid = JobError("INVALID_LOCAL_RECEIPT", "No matching local completion receipt.")
    if (not request_id or not isinstance(receipt, dict) or receipt.get("kind") != job["kind"]
            or receipt.get("requestId") != request_id or receipt.get("verified") is not True):
        raise invalid
    extra = receipt.keys() - {"kind", "requestId", "verified"}
    if job["kind"] == "local-wrapper" and extra == {"telegramQuarantined"}:
        count = receipt["telegramQuarantined"]
        if type(count) is int and 0 <= count <= 1_000_000:
            return {"verified": True, "telegramQuarantined": count}
    if extra:
        raise invalid
    return {"verified": True, **({"noModelCall": True} if job["kind"] == "finance-alert-refresh" else {})}
