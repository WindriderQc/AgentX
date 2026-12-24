"""Health checks remain scheduled through acknowledged dependency failures."""
from datetime import timedelta
from pathlib import Path
import subprocess

from .schedule import instant
from .store import save


def held(job, own, last=None):
    if job["kind"] == "local-wrapper" and last and last.get("code") == "LOCAL_DEFERRED":
        return False
    # Only a confirmed pre-effect refusal may opt out of the failure limit.
    # The supervisor still fences every non-terminal request before this check.
    if (job["kind"] == "local-wrapper" and job.get("continueOnFailure") is True and last
            and last.get("state") == "failed" and last.get("exitCode") == 2):
        return False
    return job["kind"] not in {"secretary-health", "scheduled-report"} and own.get("consecutiveFailures", 0) >= 3


def notify_if_due(store, job, at):
    """Claim a single reminder before dispatch. Never retry an ambiguous delivery."""
    with store.locked():
        current = store.job(store.config(), job["id"])
        alert = current.get("failureAlert")
        report = current["kind"] == "scheduled-report"
        if report and current.get("deliveryMuted", False) is not False:
            return
        if not (report or current["kind"] == "secretary-health") or not current.get("enabled") or not alert:
            return
        state = store.state()
        own = state["jobs"].get(job["id"], {})
        if own.get("consecutiveFailures", 0) < 2:
            return
        last = store.record(own["lastScheduledRequest" if report else "lastRequest"])
        if report and last["job"].get("deliveryMuted"):
            return
        if last["trigger"] != "scheduled" or last["state"] != "failed":
            return
        previous = own.get("failureNotice")
        if previous and (previous["requestId"] == last["requestId"]
                         or at - instant(previous["at"]) < timedelta(hours=6)):
            return
        claim = {"requestId": last["requestId"], "at": at.isoformat(), "delivery": "unknown"}
        own["failureNotice"] = claim
        save(store.state_path, state)
    try:
        script = Path(__file__).with_name("secretary-alert.js")
        args = [alert["node"], str(script), alert["config"]]
        if report:
            args.append(current["id"])
        result = subprocess.run(args, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
    except (KeyError, OSError, subprocess.TimeoutExpired):
        return
    if result.returncode == 0:
        with store.locked():
            state = store.state()
            notice = state["jobs"][job["id"]].get("failureNotice")
            if notice == claim:
                notice["delivery"] = "sent"
                save(store.state_path, state)
