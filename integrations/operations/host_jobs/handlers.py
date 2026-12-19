"""Named operational handlers. Configuration contains paths, never shell commands."""
import json
import os
from pathlib import Path
import sys

from .store import JobError, LOCAL_JOBS, load


def prepare(job, request_id, source_at=None):
    options = job.get("options", {})
    # Win32 OpenSSH exports its own descriptor table to the remote shell.
    # It no longer describes a handler's redirected handles; inheriting it into
    # another ssh/scp process can indefinitely block its standard streams.
    environment = {key: value for key, value in os.environ.items() if not key.endswith("_POSIX_FD_STATE")}
    environment["AGENTX_OPERATION_REQUEST_ID"] = request_id
    kind = job["kind"]
    cwd, receipt = None, None
    if kind == "secretary-health":
        if options.get("operationsRoot"):
            from . import triage_health
            command = triage_health.command(options)
        else:
            script = Path(options["productRoot"]) / "integrations/secretary/openclaw_gmail_secretary_watchdog.py"
            command = [options["python"], str(script), "--account", options["account"],
                       "--gog", options["gog"], "--openclaw", options["openclaw"],
                       "--triage-job-id", options["triageJobId"], "--operations-legacy-id", options["legacyWatchdogId"]]
    elif kind in LOCAL_JOBS:
        from . import local_jobs
        command = local_jobs.command(job)
    elif kind == "apt-maintenance-plan":
        receipt = Path(options["stateRoot"]) / "plans" / (request_id + ".json")
        command = [options["python"], str(Path(__file__).resolve().parents[1] / "apt-maintenance-plan.py"),
                   "--policy", options["policy"], "--receipt", str(receipt), "--request", request_id, "--enforce-window"]
    elif kind == "apt-patch-observation":
        receipt = Path(options["stateRoot"]) / "observations" / (request_id + ".json")
        command = [options["python"], str(Path(__file__).resolve().parents[1] / "apt_patch_observation.py"),
                   "--receipt", str(receipt), "--request", request_id]
    elif kind == "codex-usage":
        command = [options["node"], options["script"], "--endpoint", options["endpoint"], "--lookback-days", str(options.get("lookbackDays", 7))]
    elif kind == "memory-review-submit":
        if options.get("environmentFile"):
            for line in Path(options["environmentFile"]).read_text(encoding="utf-8-sig").splitlines():
                key, separator, value = line.partition("=")
                if separator and key.strip() in {"SSL_CERT_FILE", "AGENTX_OPERATOR_TOKEN"}:
                    environment[key.strip()] = value.strip()
        cwd = options["productRoot"]
        command = [options["python"], "-m", "memory_review", "run", "--runtime", "claude-code", "--runtime", "codex",
                   "--mode", "shadow", "--submit-only", "--agentx-url", options["endpoint"], "--state-dir", options["stateRoot"]]
        for value in options.get("claudeProjects", []):
            command += ["--claude-project", value]
        for value in options.get("codexCwds", []):
            command += ["--codex-cwd", value]
    elif kind == "offhost-backup":
        command = [options["powershell"], "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", options["script"],
                   "-SourceHost", options["sourceHost"], "-SourceRoot", options["sourceRoot"], "-DestinationRoot", options["destination"]]
        if source_at:
            command += ["-CompletedBefore", source_at]
        if options.get("applyRetention", False):
            command += ["-ApplyRetention"]
        receipt = Path(options["destination"]) / "latest-run.json"
    elif kind == "archive-mirror":
        command = [options["python"], options["script"], "--source-host", options["sourceHost"], "--source-root", options["sourceRoot"],
                   "--destination", options["destination"], "--latest-zfs-snapshot"]
        if options.get("remoteReceipt"):
            command += ["--remote-receipt", options["remoteReceipt"]]
        receipt = Path(options["destination"]) / "latest-run.json"
    elif kind == "session-archive":
        command = [options["python"], options["script"], "send", "--host-label", options["hostLabel"],
                   "--destination-host", options["destinationHost"], "--destination-root", options["destinationRoot"],
                   "--state-dir", options["stateRoot"]]
        for source in options["sources"]:
            command += ["--source", f"{source['label']}={source['path']}"]
        receipt = Path(options["stateRoot"]) / "latest-run.json"
    elif kind == "bundle-delivery":
        command = [options["python"], options["script"], "--source-host", options["sourceHost"], "--source-root", options["sourceRoot"],
                   "--staging", options["staging"], "--destination", options["destination"]]
        receipt = Path(options["staging"]) / "delivery-receipt.json"
    elif kind in {"recovery-capture", "recovery-replica"}:
        action = "capture" if kind == "recovery-capture" else "replicate"
        command = [options["python"], options["script"], action, "--config", options["config"]]
        receipt = Path(options["stateRoot"]) / (action + "-latest.private.json")
    else:
        raise JobError("UNSUPPORTED_HANDLER", "This operational handler is not supported.", 400)
    return command, cwd, environment, receipt


def metrics(job, receipt, stdout, request_id=None):
    value = load(receipt, {}) if receipt else {}
    result = {}
    if job["kind"] in LOCAL_JOBS:
        from . import local_jobs
        return local_jobs.metrics(job, stdout, request_id)
    if job["kind"] == "secretary-health":
        if not request_id or stdout.strip() != "GMAIL_SECRETARY_HEALTH_OK " + request_id:
            raise JobError("INVALID_HEALTH_RESULT", "The health probe did not confirm this request.")
        result = {"verified": True, "noModelCall": True}
    elif job["kind"] == "apt-maintenance-plan":
        # Never project package names, local paths or the private manifest.
        if value.get("state") == "completed" and value.get("mode") == "simulate":
            result = {key: value.get("metrics", {}).get(key) for key in
                      ("simulationOnly", "pendingPackages", "selectedPackages", "excludedPackages", "indexesFresh", "withinWindow", "verified")}
            if type(value.get("indexValidUntilSeconds")) is int:
                result["indexValidUntilSeconds"] = value["indexValidUntilSeconds"]
    elif job["kind"] == "apt-patch-observation":
        if value.get("contract") != "agentx.apt-observation/v1" or value.get("requestId") != receipt.stem:
            raise JobError("INVALID_PATCH_OBSERVATION", "The package observation does not match this request.")
        result = {"pendingPackages": len(value["pending"]), "heldPackages": len(value["held"])}
        if "installedUpgrades" in value:
            result["confirmedUpgrades"] = len(value["installedUpgrades"])
        result.update({key: value[key] for key in ("indexUpdatedAtSeconds", "rebootMarker", "logTailOnly") if key in value})
    elif job["kind"] == "offhost-backup":
        result = {"files": value.get("files", 0), "bytes": sum(a.get("bytes", 0) for a in value.get("artifacts", [])),
                  "verified": value.get("hashesVerified", False)}
    elif job["kind"] == "archive-mirror":
        result = {"files": value.get("copied", 0), "bytes": value.get("bytesCopied", 0), "unchanged": value.get("unchanged", 0),
                  "verified": value.get("status") == "verified", "sourceFiles": value.get("sourceFiles", 0)}
    elif job["kind"] == "session-archive":
        result = {"files": sum(value.get(key, 0) for key in ("new", "grown", "versioned")), "bytes": value.get("bytesSent", 0),
                  "unchanged": value.get("unchanged", 0), "sourceFiles": value.get("sourceFiles", 0),
                  "missingAtSource": value.get("missingAtSource", 0), "verified": value.get("status") == "verified"}
    elif job["kind"] == "bundle-delivery":
        result = {key: value.get(key, 0) for key in ("files", "bytes", "unchanged")}
        result["verified"] = value.get("status") == "delivered"
    elif job["kind"] == "codex-usage":
        for candidate in [stdout, *reversed(stdout.splitlines())]:
            try:
                body = json.loads(candidate)
                if not isinstance(body, dict):
                    continue
                summary = body.get("summary", body)
                result = {key: summary[key] for key in ("sessions", "filesScanned", "accepted") if isinstance(summary.get(key), (int, bool))}
                if body.get("ok") is True and not body.get("dryRun"):
                    result["accepted"] = True
                break
            except (ValueError, TypeError):
                continue
    elif job["kind"] == "memory-review-submit":
        import re
        result["accepted"] = sum(int(n) for n in re.findall(r"accepted=(\d+)", stdout))
        result["noModelCall"] = True
    elif job["kind"] in {"recovery-capture", "recovery-replica"}:
        result = {key: value[key] for key in ("files", "bytes", "fresh", "verified", "attemptVerified",
                  "attemptState", "captureAgeSeconds", "offhostCaptureAgeSeconds") if key in value}
    return result
