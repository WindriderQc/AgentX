"""Operator-only proof of a stopped Secretary pass.

Never run the handler, mark it successful, acknowledge a delivery or move a
cursor. Only the worker receipt changes. The supervisor observes it through
its existing status/reconcile protocol.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re

from .schedule import window
from .store import JobError, Store, exact_id, exact_request, load, lock, now


def require(ok):
    if not ok:
        raise JobError("TRIAGE_UNPROVEN", "Cannot verify a stopped triage pass.")


def timestamp(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(parsed.tzinfo is not None)
    return parsed.astimezone(timezone.utc)


def exited(pid):
    require(type(pid) is int and pid > 1)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    return False


def ownership(worker, supervisor, identifier, request_id):
    local = worker.record(request_id)
    central = supervisor.record(request_id)
    job, host = central["job"], central["host"]
    config = supervisor.config()
    current = supervisor.state()["jobs"][identifier]
    require(job == supervisor.job(config, identifier) and job["kind"] == "gmail-triage"
            and job["enabled"] is True and config["hosts"][job["hostId"]] == host
            and host["transport"] == "local" and Path(host["stateRoot"]).resolve() == worker.root
            and central["trigger"] == "scheduled" and central["dueAt"]
            and timestamp(central["dueAt"]) == window(job["schedule"], timestamp(central["createdAt"]))[0]
            and timestamp(central["createdAt"]) <= timestamp(central["startedAt"]) <= timestamp(local["startedAt"])
            and central["dueAt"] == current["lastDueAt"]
            and current["lastScheduledRequest"] == current["lastRequest"] == current["activeRequest"] == request_id
            and load(worker.root / (identifier + ".active.json"))["requestId"] == request_id)
    for row in (central, local):
        require(row["jobId"] == identifier and row["requestId"] == request_id
                and row["state"] == "unknown" and row["code"] == "NATIVE_OUTCOME_UNKNOWN"
                and type(row["exitCode"]) is int and row["exitCode"] == 1
                and row["finishedAt"] == local["finishedAt"])
    require(central["phase"] == "dispatched" and local["phase"] == "executing"
            and exited(local["workerPid"]) and exited(local["childPid"]))
    return local, central


def audit_window(path, start, end):
    events = []
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            if start <= timestamp(row["at"]) <= end:
                events.append(row)
                require(len(events) <= 5)
    require(events)
    return events


def rules_refusal(event, started, turns, outbox, begin):
    # loadRules fails before selection or rule application. The tool first
    # calls flushJournal, which writes cursor.json before any retry. Require
    # the empty directory to predate this run, even after possible removals.
    require(event == {"at": event["at"], "tool": "gmail_secretary_backlog_next",
                      "action": "oldest_unprocessed", "status": "error",
                      "error": "Scheduled Gmail triage requires a verified set of Core rules"})
    require(set(started) == {"kind", "requestId", "verified", "startedAt"}
            and turns.name not in os.listdir(turns.parent))
    stat = outbox.lstat()
    require(not outbox.is_symlink() and max(stat.st_mtime, stat.st_ctime) < begin.timestamp())
    identity = [stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns]
    return "TRIAGE_PREFLIGHT_FAILURE", "UNVERIFIED_CORE_RULES", [event, started, identity]


def validate_partial(events):
    require(len(events) == 5 and all(row["status"] == "ok" for row in events))
    first, applied, page, saved, pending = events
    require(first["tool"] == "gmail_secretary_backlog_next" and first["action"] == "oldest_unprocessed"
            and first["mode"] == "recent" and first["outcome"] == "ready"
            and all(type(first[k]) is int and first[k] == 0 for k in ("ruleTriaged", "journalPending")))
    # Only these classifications exclude add_email_action before apply_triage.
    require(applied["tool"] == "gmail_secretary_apply_triage" and applied["action"] == "apply_triage"
            and applied["category"] in ("Receipts", "Newsletters", "FYI", "Review")
            and applied["archived"] is False and applied["journal"]["recorded"] is True
            and not applied["journal"].get("queued")
            and all(re.fullmatch(r"[a-zA-Z0-9_-]{8,64}", applied[k]) for k in ("threadId", "messageId"))
            and re.fullmatch("[a-f0-9]{64}", applied["sourceHash"]))
    require(all(row["tool"] == "gmail_secretary_evidence" for row in (page, saved, pending))
            and saved["action"] == "record" and saved["saved"] is True and saved["pageId"] == page["pageId"]
            and all(p["action"] == "next" and p["outcome"] == "ready"
                    and re.fullmatch("[a-f0-9]{64}", p["pageId"]) for p in (page, pending))
            and page["pageId"] != pending["pageId"])


def evidence(config, local):
    root = Path(config["evidenceRoot"])
    audit = Path(config["auditLog"])
    require(root.is_absolute() and audit.is_absolute())
    request_id = local["requestId"]
    state = root / "transport-state"
    folder = state / "gmail-triage"
    outbox = state / "gmail-journal-outbox"
    require(outbox.is_dir() and not any(outbox.iterdir()))
    started = load(folder / (request_id + ".json"))
    require(started["requestId"] == request_id and started["kind"] == "gmail-triage"
            and started["verified"] is False and "finishedAt" not in started and "stats" not in started)
    begin, end = timestamp(local["startedAt"]), timestamp(local["finishedAt"])
    require(begin <= timestamp(started["startedAt"]) < end <= datetime.now(timezone.utc))
    events = audit_window(audit, begin, end)
    times = [timestamp(e["at"]) for e in events] + [end]
    require(timestamp(started["startedAt"]) <= times[0] and all(a < b for a, b in zip(times, times[1:])))
    turns = folder / request_id
    if len(events) == 1:
        return rules_refusal(events[0], started, turns, outbox, begin)
    validate_partial(events)
    issued = load(root / "native-worker.json")["issued"]
    reviews = root / "page-reviews"
    first = load(reviews / (events[2]["pageId"] + ".json"))
    # review.py forbids proposals from attachments. The previous review
    # contains no actions. Neither page could have created a personal task.
    require(first["pageId"] == events[2]["pageId"] and first["actions"] == []
            and issued["pageId"] == events[4]["pageId"] and issued["kind"] == "attachment"
            and not (reviews / (issued["pageId"] + ".json")).exists())
    require(sorted(p.name for p in turns.iterdir()) == ["1.json", "2.json", "3.json"])
    rows = [load(turns / f"{i}.json") for i in range(1, 4)]
    for i, turn in enumerate(rows):
        require(turn["engine"] == "hermes" and turn["profile"] == "secretary"
                and turn["requestId"] == request_id
                and times[2*i] <= timestamp(turn["startedAt"]) < timestamp(turn["finishedAt"]) <= times[2*i+1])
    require(len({exact_request(turn["turnId"]) for turn in rows}) == 3)
    # The evidence writer stores UTC to whole seconds.
    require(timestamp(rows[1]["finishedAt"]).replace(microsecond=0) <= timestamp(first["at"]) <= times[3])
    return "TRIAGE_PARTIAL_FAILURE", "UNFINISHED_ATTACHMENT_REVIEW", [events, started, rows, first, issued]


def recover(root, config, request_id, actor, confirmation=None):
    """Use from the local operator CLI only. No scheduled or remote entry point."""
    try:
        require(os.name == "posix" and re.fullmatch("[a-zA-Z0-9_.-]{1,100}", actor))
        worker = Store(root)
        identifier = exact_id(worker.record(exact_request(request_id))["jobId"])
        job = worker.job(worker.config(), identifier)
        require(job["kind"] == "gmail-triage")
        supervisor = Store(job["options"]["supervisorRoot"])
        require(supervisor.root != worker.root)
        with lock(worker.root / (identifier + ".worker.lock"), blocking=False), supervisor.locked():
            local, central = ownership(worker, supervisor, identifier, request_id)
            code, reason, proof = evidence(load(Path(config)), local)
            encoded = json.dumps([local, central, proof, actor], sort_keys=True, separators=(",", ":")).encode()
            digest = hashlib.sha256(encoded).hexdigest()
            receipt = {"requestId": request_id, "sha256": digest, "applied": False}
            if confirmation is None:
                return receipt
            require(confirmation == digest)
            updated = {**local, "state": "failed", "phase": "terminal", "code": code,
                       "reconciliation": {"at": now(), "actor": actor, "sha256": digest,
                                          "original": local, "reason": reason}}
            worker.write_record(updated)
            require(worker.record(request_id) == updated)
            return {**receipt, "applied": True}
    except (OSError, KeyError, TypeError, AttributeError, ValueError, OverflowError) as error:
        raise JobError("TRIAGE_UNPROVEN", "Incomplete local triage receipts.") from error


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "config", "request", "actor"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--confirm")
    args = parser.parse_args()
    try:
        print(json.dumps(recover(args.root, args.config, args.request, args.actor, args.confirm)))
    except JobError as failure:
        parser.error(failure.code)
