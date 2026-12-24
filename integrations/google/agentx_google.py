"""Private connection metadata shared by the credential host's Google helpers."""
import json
import os
from pathlib import Path
import re
import stat
from zoneinfo import ZoneInfo


class InvalidGoogleConnection(ValueError):
    pass


def _legacy_settings():
    path = Path(os.environ.get("OPENCLAW_CONFIG_PATH") or Path.home() / ".openclaw/openclaw.json")
    try:
        config = json.loads(path.read_text(encoding="utf-8"))
        settings = config.get("plugins", {}).get("entries", {}).get("gmail-secretary", {}).get("config", {})
        return settings if isinstance(settings, dict) else {}
    except (OSError, ValueError, AttributeError):
        return {}


def _unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise ValueError
    return dict(pairs)


def connection_settings():
    """An installed connection is authoritative, including when it is broken."""
    path = Path.home() / ".config/agentx/google.json"
    try:
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return _legacy_settings()
        with os.fdopen(fd, encoding="utf-8") as stream:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                    or stat.S_IMODE(info.st_mode) not in (0o400, 0o600) or info.st_size > 65536):
                raise ValueError
            settings = json.load(stream, object_pairs_hook=_unique)
        paths = {"gogPath", "keyringPasswordFile", "evidenceRoot"}
        if not isinstance(settings, dict) or set(settings) != paths | {"account", "timezone"}:
            raise ValueError
        if any(not isinstance(v, str) or not v or v != v.strip() or not v.isprintable() for v in settings.values()):
            raise ValueError
        if any(not Path(settings[k]).is_absolute() for k in paths):
            raise ValueError
        account = settings["account"]
        if account != "auto" and not re.fullmatch(r"[^\s<>@]+@[^\s<>@]+", account):
            raise ValueError
        ZoneInfo(settings["timezone"])
        return settings
    except (OSError, ValueError, KeyError, RecursionError):
        raise InvalidGoogleConnection("Invalid private Google connection settings.") from None
