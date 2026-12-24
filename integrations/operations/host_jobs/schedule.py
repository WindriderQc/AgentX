"""Bounded recurrence and read-only source gates; no executor effects here."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
from urllib.request import urlopen
from zoneinfo import ZoneInfo

from .store import JobError


def instant(value):
    return datetime.fromisoformat(str(value).replace("Z", "+00:00")).astimezone(timezone.utc)


def validate(schedule, *, kind=None):
    if not isinstance(schedule, dict) or schedule.get("type") not in {"interval", "daily", "weekdays", "weekly"}:
        raise JobError("INVALID_SCHEDULE", "Choose an interval, daily, weekdays or weekly schedule.", 400)
    try:
        zone = ZoneInfo(schedule.get("timezone", "UTC"))
    except (KeyError, ValueError, TypeError):
        raise JobError("INVALID_TIMEZONE", "The schedule time zone is invalid.", 400)
    if "activeHours" in schedule:
        hours = schedule["activeHours"]
        if (kind != "local-wrapper" or schedule["type"] != "interval"
                or not isinstance(hours, list) or len(hours) != 2 or any(type(h) is not int for h in hours)
                or not 0 <= hours[0] < hours[1] <= 24):
            raise JobError("INVALID_SCHEDULE", "Choose a daytime interval in the installed local schedule.", 400)
    if schedule["type"] == "interval":
        minutes = schedule.get("minutes")
        if type(minutes) is not int or not (5 <= minutes <= 1440 or (kind == "local-wrapper" and minutes == 1)):
            raise JobError("INVALID_INTERVAL", "The interval must be between 5 and 1440 minutes.", 400)
        if "activeHours" in schedule:
            if 60 % minutes:
                raise JobError("INVALID_INTERVAL", "A daytime interval must divide one hour evenly.", 400)
            try:
                anchor = datetime.fromisoformat(schedule.get("anchorAt", "2020-01-01T00:00:00Z").replace("Z", "+00:00"))
                if anchor.utcoffset() != timedelta(0) or anchor.second or anchor.microsecond:
                    raise ValueError()
            except (ValueError, AttributeError, TypeError):
                raise JobError("INVALID_ANCHOR", "A daytime interval must start on an exact UTC minute.", 400)
            _check_offset(zone, anchor, timedelta(minutes=minutes))
        if schedule.get("anchorAt"):
            try:
                instant(schedule["anchorAt"])
            except (ValueError, TypeError):
                raise JobError("INVALID_ANCHOR", "The interval anchor is invalid.", 400)
    else:
        if schedule["type"] == "weekly" and (type(schedule.get("weekday")) is not int or not 0 <= schedule["weekday"] <= 6):
            raise JobError("INVALID_WEEKDAY", "Choose a weekday from Monday (0) to Sunday (6).", 400)
        at = schedule.get("at", "")
        try:
            if len(at) != 5 or at[2] != ":":
                raise ValueError()
            hour, minute = map(int, at.split(":"))
            if not 0 <= hour <= 23 or not 0 <= minute <= 59:
                raise ValueError()
        except (ValueError, TypeError):
            raise JobError("INVALID_TIME", "Choose a valid daily time.", 400)
    return dict(schedule)


def _check_offset(zone, at, step):
    if at.astimezone(zone).utcoffset() % step:
        raise JobError("INVALID_TIMEZONE", "The local clock must align with the interval.", 400)


def _active_hour(schedule, at):
    start, end = schedule["activeHours"]
    return start <= at.astimezone(ZoneInfo(schedule.get("timezone", "UTC"))).hour < end


def dispatch_allowed(schedule, due, at):
    # Do not catch up last night's final slot before today's first one, or
    # execute a delayed worker after the configured local window has closed.
    return "activeHours" not in schedule or (
        _active_hour(schedule, at) and due <= at < due + timedelta(minutes=schedule["minutes"]))


def window(schedule, at=None, *, kind=None):
    validate(schedule, kind=kind)
    at = at or datetime.now(timezone.utc)
    if schedule["type"] == "interval":
        seconds = schedule["minutes"] * 60
        anchor = instant(schedule.get("anchorAt", "2020-01-01T00:00:00Z"))
        steps = int((at - anchor).total_seconds() // seconds)
        previous = anchor + timedelta(seconds=steps * seconds)
        step = timedelta(seconds=seconds)
        following = previous + step
        if "activeHours" in schedule:
            # Walk actual UTC occurrences so DST cannot create a missing hour.
            while not _active_hour(schedule, previous):
                previous -= step
            while not _active_hour(schedule, following):
                following += step
            zone = ZoneInfo(schedule.get("timezone", "UTC"))
            _check_offset(zone, previous, step)
            _check_offset(zone, following, step)
        return previous, following
    zone = ZoneInfo(schedule.get("timezone", "UTC"))
    local = at.astimezone(zone)
    hour, minute = map(int, schedule["at"].split(":"))
    due = local.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if schedule["type"] == "weekly":
        due -= timedelta(days=(local.weekday() - schedule["weekday"]) % 7)
        if due > local:
            due -= timedelta(days=7)
        return due.astimezone(timezone.utc), (due + timedelta(days=7)).astimezone(timezone.utc)
    if due > local:
        previous, following = due - timedelta(days=1), due
    else:
        previous, following = due, due + timedelta(days=1)
    if schedule["type"] == "weekdays":
        while previous.weekday() > 4:
            previous -= timedelta(days=1)
        while following.weekday() > 4:
            following += timedelta(days=1)
    return previous.astimezone(timezone.utc), following.astimezone(timezone.utc)


def fingerprint(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def valid_backup_completion(value):
    if not isinstance(value, str):
        return False
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return stamp.tzinfo is not None and stamp.timestamp() > 0
    except (ValueError, OverflowError, OSError):
        return False


def source_marker(job, previous=None):
    gate = job.get("gate")
    if not gate:
        return {"ready": True, "marker": None, "label": ""}
    try:
        if gate["type"] == "core-backup":
            # Cache acknowledged complete cycles so the native supervisor retains
            # an available recovery source while the application is unavailable.
            try:
                with urlopen(gate["url"], timeout=8) as response:
                    body = json.load(response)
                schedule = body["config"]["policyEvidence"]["schedule"]
                stamp = schedule.get("lastSuccessAt")
                if not valid_backup_completion(stamp):
                    return {"ready": False, "code": "WAITING_BACKUP", "label": "Waiting for a completed backup"}
                marker = fingerprint(stamp)
                return {"ready": True, "marker": marker, "sourceAt": stamp, "label": "After a completed Core backup"}
            except Exception:
                if (previous and previous.get("ready") and previous.get("marker")
                        and valid_backup_completion(previous.get("sourceAt"))):
                    return {**previous, "cached": True}
                raise
        if gate["type"] == "snapshot":
            root = Path(gate["path"])
            names = sorted(p.name for p in root.iterdir() if p.is_dir())
            if not names:
                return {"ready": False, "code": "WAITING_SNAPSHOT", "label": "Waiting for an archive snapshot"}
            return {"ready": True, "marker": fingerprint(names[-1]), "label": "After an archive snapshot"}
        if gate["type"] == "file":
            path = Path(gate["path"])
            raw = path.read_bytes()
            source_at = None
            if gate.get("dateField"):
                source_at = json.loads(raw).get(gate["dateField"])
            return {"ready": True, "marker": hashlib.sha256(raw).hexdigest(), "sourceAt": source_at,
                    "label": "After a new publication"}
    except Exception:
        return {"ready": False, "code": "SOURCE_UNAVAILABLE", "label": "The source is unavailable"}
    raise JobError("INVALID_GATE", "The job source is invalid.", 503)
