"""Monitor Gmail through the existing bounded checks, with Operations as scheduler."""
from datetime import datetime, timezone
import argparse
import os
from pathlib import Path
import sys

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from host_jobs import schedule
from host_jobs.store import JobError, Store, exact_request, save


def command(options):
    return [options["python"], "-IB", str(Path(__file__).resolve()),
            "--operations-root", options["operationsRoot"], "--triage-job-id", options["triageJobId"],
            "--product-root", options["productRoot"], "--account", options["account"],
            "--gog", options["gog"], "--keyring-password-file", options["keyringPasswordFile"],
            "--audit-log", options["auditLog"], "--evidence-status", options["evidenceStatus"]]


def set_cadence(store, identifier, minutes, at):
    """Only change the interval of the installed triage. Never resume paused work."""
    with store.locked():
        config = store.config()
        job = store.job(config, identifier)
        cadence = job["schedule"]
        if (job["kind"] != "gmail-triage" or cadence["type"] != "interval"
                or minutes not in (5, 60) or cadence["minutes"] not in (5, 60)):
            raise JobError("INVALID_TRIAGE", "Unrecognized triage configuration.")
        if not job["enabled"]:
            return
        state = store.state()
        own = state["jobs"].get(identifier, {})
        if own.get("activeRequest"):
            task = store.record(own["activeRequest"])
            if not task or task.get("state") in {"unknown", "failed"}:
                raise JobError("TRIAGE_UNVERIFIED", "Inspect the last triage receipt.")
            if task["state"] not in {"completed", "cancelled"}:
                return  # Keep the accepted window intact until the next health check.
        if cadence["minutes"] == minutes:
            return
        # Changing the interval must never replay a previously due window.
        next_schedule = dict(cadence, minutes=minutes, anchorAt=at.isoformat())
        schedule.validate(next_schedule)
        state["jobs"].setdefault(identifier, {})["lastDueAt"] = at.isoformat()
        save(store.state_path, state)
        job["schedule"] = next_schedule
        config["revision"] += 1
        save(store.config_path, config)


def check(args, probe):
    count = probe.run_probe(args)
    records = probe.read_audit_records(Path(args.audit_log))
    probe.check_audit_records_health(records)
    pending = probe.check_evidence_health(records, args.evidence_status)
    pending = pending and not probe.catchup_running(Path(args.evidence_status).parent)
    latest = next((r for r in reversed(records) if r.get("tool") == "gmail_secretary_backlog_next"), {})
    journal = latest.get("journalPending")
    return 5 if count or pending or (type(journal) is int and journal > 0) else 60


def main():
    parser = argparse.ArgumentParser()
    for key in ("account", "gog", "audit-log", "keyring-password-file", "evidence-status",
                "triage-job-id", "operations-root", "product-root"):
        parser.add_argument("--" + key, required=True)
    args = parser.parse_args()
    args.timeout_seconds = 20
    try:
        request = exact_request(os.environ.get("AGENTX_OPERATION_REQUEST_ID"))
        sys.path.insert(0, str(Path(args.product_root) / "integrations/secretary"))
        import openclaw_gmail_secretary_watchdog as probe
        minutes = check(args, probe)
        set_cadence(Store(args.operations_root), args.triage_job_id, minutes, datetime.now(timezone.utc))
    except Exception:
        print("GMAIL_SECRETARY_HEALTH_FAILED", file=sys.stderr)
        return 1
    print("GMAIL_SECRETARY_HEALTH_OK " + request)
    return 0


if __name__ == "__main__":
    sys.exit(main())
