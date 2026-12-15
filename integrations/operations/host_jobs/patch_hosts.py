"""Project package receipts onto the configured POSIX operations inventory."""

PATCH_KINDS = {"apt-patch-observation": "observation", "apt-maintenance-plan": "plan"}


def configured_hosts(config):
    rows = {}
    for key, host in config["hosts"].items():
        if host.get("platform") == "posix":
            rows[key] = {"id": key, "label": host["label"],
                         "maxAgeHours": host.get("patchMaxAgeHours", 24)}
    return rows


def add_receipt(rows, host, job, record):
    field = PATCH_KINDS.get(job["kind"])
    row = rows.get(job["hostId"])
    if row is not None and job["kind"] == "apt-patch-observation" and job.get("enabled"):
        row["monitored"] = True
    if row is None or not record:
        return
    # A job may have been reassigned or reconfigured since the last run.
    if (record.get("host") != host or record.get("job", {}).get("hostId") != job["hostId"]
            or record["job"].get("kind") != job["kind"] or record.get("jobId") != job["id"]):
        return
    if record.get("code") == "HOST_UNAVAILABLE":
        row["unavailableAt"] = max(row.get("unavailableAt", ""), record.get("finishedAt") or record.get("createdAt", ""))
    if not field:
        return
    candidate = {key: record[key] for key in ("requestId", "state", "createdAt", "finishedAt", "metrics") if key in record}
    if candidate.get("createdAt", "") > row.get(field, {}).get("createdAt", ""):
        row[field] = candidate
