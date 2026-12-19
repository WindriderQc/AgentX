import io
import json
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


PRODUCT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(PRODUCT / "integrations/operations"))
sys.path.insert(0, str(PRODUCT / "integrations/openclaw/jobs"))

from host_jobs.report_commands import build
from host_jobs.store import JobError
from janitor import openclaw_shared_drive_janitor as janitor
from janitor.rendering import notification_summary
from subscriptions import openclaw_subscription_audit as audit


def options(report, **settings):
    return dict(productRoot=str(PRODUCT), python=sys.executable, report=report, **settings)


class ReportCommandTests(unittest.TestCase):
    def test_storage_preview_uses_the_saved_notification_without_even_publishing_a_strategy(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = options("shared-drive-janitor-assessment", reportDir=tmp, baseUrl="https://data.invalid",
                          dashboardUrl="https://dashboard.invalid/reports", hashMaxFiles="16", hashMaxBytes=64,
                          pollSeconds=11, maxWaitSeconds=60)
            report = {"mode": "read-only-assessment", "strategy": {"status": "ready"}}
            latest = Path(tmp) / "latest.json"
            latest.write_text(json.dumps(report), encoding="utf-8")
            before = latest.stat().st_mtime_ns
            live, _, _ = build(cfg)
            self.assertEqual(live[2:], [
                "--base-url", cfg["baseUrl"], "--dashboard-url", cfg["dashboardUrl"], "--report-dir", tmp,
                "--refresh", "--hash-max-files", "16", "--hash-max-bytes", "64",
                "--poll-seconds", "11", "--max-wait-seconds", "60"])
            preview, _, _ = build(cfg, preview=True)
            self.assertEqual(Path(preview[1]), Path(janitor.__file__))
            self.assertNotIn("--refresh", preview)
            out = io.StringIO()
            with patch.object(janitor, "enqueue_refresh") as scan, patch.object(janitor, "build_report") as assemble, \
                    patch.object(janitor, "save_report") as publish, redirect_stdout(out):
                self.assertEqual(janitor.main(preview[2:]), 0)
                scan.assert_not_called()
                assemble.assert_not_called()
                publish.assert_not_called()
            self.assertEqual(out.getvalue(), notification_summary(report, cfg["dashboardUrl"]) + "\n")
            self.assertEqual(latest.stat().st_mtime_ns, before)
            self.assertEqual(list(Path(tmp).iterdir()), [latest])

    def test_unusable_saved_report_never_falls_back_to_a_refresh(self):
        with tempfile.TemporaryDirectory() as tmp, redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()), \
                patch.object(janitor, "build_report", side_effect=AssertionError("unexpected request")):
            argv = ["--preview-latest", "--report-dir", tmp]
            with self.assertRaises(SystemExit):
                janitor.main([*argv, "--refresh"])
            for data in (None, "broken", "{}", '{"mode": "read-only-assessment", "strategy": {}}'):
                if data:
                    (Path(tmp) / "latest.json").write_text(data, encoding="utf-8")
                self.assertEqual(janitor.main(argv), 1)

    def test_personal_brief_keeps_isolation_and_only_records_a_real_render(self):
        cfg = options("nestor-personal-morning", renderReceipt="private/render.json")
        live, _, _ = build(cfg)
        preview, _, _ = build(cfg, preview=True)
        self.assertEqual(live, [*preview, "--render-receipt", cfg["renderReceipt"]])
        self.assertEqual(preview[:2], [sys.executable, "-IB"])
        self.assertEqual(Path(preview[2]).name, "openclaw_personal_briefing.py")

    def test_fixed_report_modes_and_arguments(self):
        for cfg, script, args in [
            (options("morning-briefing"), "openclaw_morning_briefing.py", ["--exception-only"]),
            (options("weekly-review"), "agentx_planning_ops.py", ["weekly-review"]),
            (options("leantime-idea-inbox", url="https://ideas.invalid/rpc", userId=2),
             "openclaw_leantime_idea_inbox.py", ["--url", "https://ideas.invalid/rpc", "--user-id", "2"]),
            (options("dark-squad-supervision", hostLabel="Host A"), "openclaw_dark_squad_report.py", ["--host-label", "Host A"]),
        ]:
            with self.subTest(script=script):
                argv, cwd, env = build(cfg)
                self.assertEqual(build(cfg, preview=True), (argv, cwd, env))
                self.assertTrue(Path(argv[1]).is_file())
                self.assertEqual(Path(argv[1]).name, script)
                self.assertEqual(argv[2:], args)
                self.assertEqual(cwd, str(Path(argv[1]).parent) if cfg["report"] == "morning-briefing" else None)

    def test_subscription_preview_keeps_the_input_and_state_outside_the_live_workspace(self):
        with tempfile.TemporaryDirectory() as live, tempfile.TemporaryDirectory() as scratch:
            cfg = options("subscription-audit", workspace=live, previewRoot=scratch, account="test@example.invalid",
                          gog="gog", keyringPasswordFile="private/key", timezone="UTC")
            argv, cwd, _ = build(cfg)
            self.assertEqual(cwd, live)
            self.assertEqual(argv[2:], ["--workspace", live, "--account", cfg["account"], "--gog", "gog",
                                        "--keyring-password-file", cfg["keyringPasswordFile"], "--timezone", "UTC"])
            preview, cwd, _ = build(cfg, preview=True)
            self.assertEqual(cwd, scratch)
            self.assertEqual(Path(preview[1]), Path(audit.__file__))
            self.assertEqual(preview[4:], argv[4:])
            with patch.object(audit, "run_gmail_search", return_value=[]), redirect_stdout(io.StringIO()), \
                    patch.object(audit, "run_node_audit", return_value={}) as node, patch.object(audit.os, "umask"):
                self.assertEqual(audit.main(preview[2:]), 0)
            expected = (Path(scratch) / "subscription-audit").resolve()
            self.assertEqual(node.call_args.args[1], expected)
            self.assertTrue(node.call_args.args[3].is_relative_to(expected))
            self.assertEqual(list(Path(live).iterdir()), [])
            for root in (scratch, live, ""):
                with self.assertRaises(JobError):
                    build({**cfg, "previewRoot": root}, preview=True)

    def test_unknown_or_invalid_settings_are_not_interpreted_as_commands(self):
        for cfg in [options("../other"), options("dark-squad-supervision", hostLabel="--base-url"),
                    options("leantime-idea-inbox", url="https://ideas.invalid", userId=-1),
                    options("shared-drive-janitor-assessment", baseUrl="http://data.invalid",
                            dashboardUrl="https://dashboard.invalid", hashMaxFiles="0")]:
            with self.assertRaises(JobError):
                build(cfg)


if __name__ == "__main__":
    unittest.main()
