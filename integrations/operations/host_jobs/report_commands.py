"""Named report producers. The supervisor owns recurrence and delivery."""
from pathlib import Path

from .store import JobError


REPORTS = {
    "shared-drive-janitor-assessment": "janitor/openclaw_shared_drive_janitor.py",
    "dark-squad-supervision": "reports/openclaw_dark_squad_report.py",
    "leantime-idea-inbox": "reports/openclaw_leantime_idea_inbox.py",
    "nestor-personal-morning": "reports/openclaw_personal_briefing.py",
    "morning-briefing": "reports/openclaw_morning_briefing.py",
    "weekly-review": "reports/agentx_planning_ops.py",
    "subscription-audit": "subscriptions/openclaw_subscription_audit.py",
}


def build(options, preview=False):
    """Return argv, working directory and environment additions, never a shell.

    For subscription previews the caller supplies and cleans a private temporary
    previewRoot. The audit writes local artifacts even in its fixture mode.
    """
    def value(key):
        item = options.get(key)
        if not isinstance(item, str) or not item.strip() or item.startswith("-") or "\x00" in item:
            raise JobError("INVALID_REPORT_CONFIGURATION", f"Invalid report setting: {key}.", 400)
        return item

    def number(key):
        item = str(options.get(key))
        if not item.isascii() or not item.isdecimal() or not item.strip("0"):
            raise JobError("INVALID_REPORT_CONFIGURATION", f"Invalid report setting: {key}.", 400)
        return item

    name = value("report")
    if name not in REPORTS or type(preview) is not bool:
        raise JobError("INVALID_REPORT_CONFIGURATION", "Invalid report or preview mode.", 400)
    script = Path(value("productRoot")) / "integrations/openclaw/jobs" / REPORTS[name]
    if not script.is_absolute():
        raise JobError("INVALID_REPORT_CONFIGURATION", "An absolute product root is required.", 400)
    argv = [value("python"), str(script)]
    cwd = None
    if name == "shared-drive-janitor-assessment":
        argv += ["--base-url", value("baseUrl"), "--dashboard-url", value("dashboardUrl")]
        if options.get("reportDir"):
            argv += ["--report-dir", value("reportDir")]
        if preview:
            argv += ["--preview-latest"]
        else:
            argv += ["--refresh", "--hash-max-files", number("hashMaxFiles"),
                     "--hash-max-bytes", number("hashMaxBytes"), "--poll-seconds", number("pollSeconds"),
                     "--max-wait-seconds", number("maxWaitSeconds")]
    elif name == "dark-squad-supervision":
        argv += ["--host-label", value("hostLabel")]
    elif name == "leantime-idea-inbox":
        argv += ["--url", value("url"), "--user-id", number("userId")]
        if options.get("apiKeyFile"):
            argv += ["--api-key-file", value("apiKeyFile")]
    elif name == "nestor-personal-morning":
        argv.insert(1, "-IB")
        if not preview:
            argv += ["--render-receipt", value("renderReceipt")]
    elif name == "morning-briefing":
        cwd = str(script.parent)
        argv += ["--exception-only"]
    elif name == "weekly-review":
        argv += ["weekly-review"]
    elif name == "subscription-audit":
        workspace = Path(value("workspace"))
        if not workspace.is_absolute():
            raise JobError("INVALID_REPORT_CONFIGURATION", "An absolute workspace is required.", 400)
        cwd = str(workspace)
        if preview:
            scratch = Path(value("previewRoot")) / name
            if (not scratch.is_absolute() or not scratch.parent.is_dir() or scratch.is_symlink()
                    or scratch.exists() or scratch.resolve().is_relative_to(workspace.resolve())):
                raise JobError("INVALID_REPORT_CONFIGURATION", "A fresh isolated preview directory is required.", 400)
            workspace = scratch
            cwd = str(scratch.parent)
        argv += ["--workspace", str(workspace), "--account", value("account"), "--gog", value("gog"),
                 "--keyring-password-file", value("keyringPasswordFile"), "--timezone", value("timezone")]
    return argv, cwd, {"PYTHONDONTWRITEBYTECODE": "1"}
