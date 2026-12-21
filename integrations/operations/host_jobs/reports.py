"""Local scheduled reports. The worker lock spans generation and acknowledgement."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile

from . import report_commands, schedule
from .store import JobError, load, now, save


def parts(text):
    """Keep every character, prefer whole lines and bound UTF-16 length."""
    while len(text.encode("utf-16-le")) > 8192:
        prefix = text.encode("utf-16-le")[:8192].decode("utf-16-le", errors="ignore")
        cut = prefix.rfind("\n") + 1
        if not cut or not prefix[:cut].strip():
            cut = len(prefix)
        yield text[:cut]
        text = text[cut:]
    if text:
        yield text


def telegram(options, settings, text, preview):
    payload = json.dumps(dict(settings=settings, text=text, preview=preview), ensure_ascii=False)
    process = subprocess.run([options["node"], str(Path(__file__).with_name("report-telegram.js"))],
                             input=payload.encode(), capture_output=True, timeout=22, check=True)
    return json.loads(process.stdout)


def validate_owner(options, settings, due):
    """Check the actual native owner and destination, including forum vs DM."""
    job_id = options["legacyJobId"]
    response = subprocess.run([options["openclaw"], "cron", "get", job_id], timeout=20,
                              check=True, capture_output=True)
    job = json.loads(response.stdout)
    target = job["delivery"]
    prior_mode = options.get("legacyDeliveryMode", "announce")
    if (job.get("id") != job_id or job.get("name") != options["report"]
            or prior_mode not in ("announce", "none") or target.get("mode") != prior_mode
            or target.get("channel") != "telegram"
            or str(target.get("to")) != str(settings["chatId"])
            or str(target.get("threadId")) != str(settings.get("topicId"))
            or (target.get("accountId") or "default") != settings["accountId"]):
        raise JobError("REPORT_OWNER_MISMATCH", "The native report or recipient changed.")
    if due is not None:
        state = job["state"]
        if (job.get("enabled") is not False or state.get("runningAtMs") or job.get("runningAtMs")
                or (state.get("lastRunAtMs") or 0) >= due.timestamp() * 1000):
            raise JobError("REPORT_LEGACY_ACTIVE", "The previous report is not confirmed idle for this occurrence.")


def dispatch(store, job, record):
    """Only the local supervisor's dispatched scheduled receipt authorizes effects."""
    options = job["options"]
    identifier = job["id"]
    authority = Path(options["supervisorRoot"])
    request = record["requestId"]
    accepted = load(authority / "runs" / (request + ".json"))
    if (not accepted or accepted.get("requestId") != request or accepted.get("jobId") != identifier
            or accepted.get("phase") != "dispatched" or accepted.get("state") != "running"
            or options["report"] != identifier or accepted["job"]["kind"] != "scheduled-report"
            or accepted["host"].get("transport") != "local"
            or Path(accepted["host"]["stateRoot"]).resolve() != store.root):
        raise JobError("REPORT_DISPATCH_INVALID", "Report dispatch was not confirmed by the local supervisor.")
    if options.get("ownership") == "operations" and (
            accepted["job"].get("legacyTask") or type(accepted["job"].get("deliveryMuted")) is not bool):
        raise JobError("REPORT_POLICY_INVALID", "Detach the old schedule and set a delivery policy.")
    # A previously silenced owner requires an explicit delivery decision.
    muted = accepted["job"].get("deliveryMuted", None if options.get("legacyDeliveryMode") == "none" else False)
    if type(muted) is not bool:
        raise JobError("REPORT_POLICY_INVALID", "Missing or invalid report delivery policy.")
    if accepted["trigger"] == "manual" and not accepted.get("dueAt"):
        return None, muted
    if accepted["trigger"] != "scheduled" or not accepted["job"].get("enabled") or not accepted.get("dueAt"):
        raise JobError("REPORT_WINDOW_INVALID", "A scheduled report needs an accepted occurrence.")
    due = schedule.instant(accepted["dueAt"])
    if schedule.window(accepted["job"]["schedule"], schedule.instant(accepted["createdAt"]))[0] != due:
        raise JobError("REPORT_WINDOW_INVALID", "Unexpected report occurrence.")
    return due, muted


def operations_settings(options, muted):
    """Use the installed destination binding only after explicit scheduler transfer."""
    report = options["report"]
    if report not in report_commands.REPORTS or any(k in options for k in ("legacyJobId", "openclaw")):
        raise JobError("REPORT_POLICY_INVALID", "Invalid standalone report ownership.")
    if report == "shared-drive-janitor-assessment":
        if not muted or any(k in options for k in ("deliveryConfig", "deliveryIdentity")):
            raise JobError("REPORT_POLICY_INVALID", "Standalone Janitor must be local and silent.")
        return None
    settings = load(Path(options["deliveryConfig"]))
    identity = {k: settings[k] for k in ("accountId", "chatId", "topicId") if k in settings}
    if not identity.get("accountId") or not identity.get("chatId") or identity != options.get("deliveryIdentity"):
        raise JobError("REPORT_OWNER_MISMATCH", "The installed report recipient changed.")
    return settings


def muted_now(options):
    """A later mute or pause must also stop a slow scan before its first send."""
    config = load(Path(options["supervisorRoot"]) / "config.json")
    job = next(j for j in config["jobs"] if j["id"] == options["report"])
    if options.get("ownership") == "operations":
        return bool(job.get("legacyTask")) or job.get("enabled") is not True or job.get("deliveryMuted") is not False
    default = options.get("legacyDeliveryMode") == "none"
    return job.get("enabled") is not True or job.get("deliveryMuted", default) is not False


def render(store, job, record, preview):
    request = record["requestId"]
    logs = store.root / "private-logs"
    logs.mkdir(mode=0o700, exist_ok=True)
    output = logs / (request + ".stdout")
    with tempfile.TemporaryDirectory(dir=store.root) as scratch:
        command, cwd, additions = report_commands.build({**job["options"], "previewRoot": scratch}, preview)
        env = {**os.environ, **additions, "AGENTX_OPERATION_REQUEST_ID": request}
        with output.open("xb") as out, (logs / (request + ".stderr")).open("xb") as err:
            result = subprocess.run(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                    stdout=out, stderr=err, timeout=job["timeoutSeconds"])
    if result.returncode:
        raise JobError("REPORT_GENERATION_FAILED", "The report producer failed.")
    if output.stat().st_size > 32768:
        raise JobError("REPORT_TOO_LARGE", "The report exceeds the bounded delivery size.")
    body = output.read_text(encoding="utf-8").strip()
    if not body and job["id"] != "morning-briefing":
        raise JobError("REPORT_EMPTY", "A required report was empty.")
    return body


def run_report(store, job, request_id, active_path):
    """Caller holds the native per-job lock. Never repeat a part on lost acknowledgement."""
    record = dict(requestId=request_id, jobId=job["id"], state="running", phase="checking",
                  createdAt=now(), startedAt=now(), workerPid=os.getpid(), metrics={})
    store.write_record(record)
    save(active_path, {"requestId": request_id})
    try:
        due, muted = dispatch(store, job, record)
        preview = due is None
        record["metrics"]["manualPreview"] = preview
        options = job["options"]
        standalone = options.get("ownership") == "operations"
        if standalone:
            settings = operations_settings(options, muted)
        else:
            settings = load(Path(options["deliveryConfig"]))
            validate_owner(options, settings, due)
        if not muted and telegram(options, settings, "check", True) != {"checked": True}:
            raise JobError("REPORT_CHANNEL_INVALID", "Missing Telegram settings.")
        if not preview:
            # One generation per job/window even if a different UUID arrives.
            # Never remove an ambiguous claim or reconstruct it from stdout.
            slot = store.root / "occurrences" / job["id"] / (str(int(due.timestamp())) + ".json")
            slot.parent.mkdir(parents=True, exist_ok=True)
            if slot.exists():
                raise JobError("REPORT_ALREADY_CLAIMED", "This occurrence already has a request.")
            record["dueAt"] = due.isoformat()
            save(slot, {"requestId": request_id, "dueAt": record["dueAt"]})
        record["phase"] = "generating"
        store.write_record(record)
        body = render(store, job, record, preview)
        record["digest"] = hashlib.sha256(body.encode()).hexdigest()
        record["phase"] = "rendered"
        record["acks"] = []
        store.write_record(record)
        if not preview:
            muted = muted or muted_now(options)
            record["metrics"]["deliveryMuted"] = muted
        if body and not preview and not muted:
            # A scan can run for hours. Check for rollback before delivery.
            if not standalone:
                validate_owner(options, settings, due)
            for index, part in enumerate(parts(body)):
                if muted_now(options):
                    if record["acks"]:
                        raise JobError("REPORT_INTERRUPTED", "Partial report delivery.")
                    record["metrics"]["deliveryMuted"] = True
                    break
                if standalone:
                    current = store.job(store.config(), job["id"])
                    if current != job or operations_settings(options, False) != settings:
                        raise JobError("REPORT_OWNER_MISMATCH", "The report changed during generation.")
                record.update(phase="sending", part=index)
                store.write_record(record)
                confirmation = telegram(options, settings, part, False)
                if confirmation.get("refused") is True and not record["acks"]:
                    record["phase"] = "refused"
                    raise JobError("REPORT_REFUSED", "Telegram refused the report before any part was delivered.")
                if type(confirmation.get("messageId")) is not int or confirmation["messageId"] <= 0:
                    raise ValueError("Unconfirmed delivery")
                record["acks"].append(confirmation["messageId"])
                store.write_record(record)
        record["metrics"].update(verified=True, delivered=bool(record["acks"]), suppressed=not body)
        record.update(state="completed", phase="terminal", finishedAt=now(), exitCode=0)
    except Exception as error:
        if record["phase"] == "sending":
            record.update(state="unknown", code="REPORT_DELIVERY_UNKNOWN")
        elif record["phase"] == "generating" and isinstance(error, subprocess.TimeoutExpired) and not preview:
            record.update(state="unknown", code="REPORT_GENERATION_UNKNOWN")
        else:
            code = error.code if isinstance(error, JobError) else "REPORT_CHECK_FAILED"
            record.update(state="failed", phase="terminal", finishedAt=now(), exitCode=1, code=code)
    store.write_record(record)
    return record
