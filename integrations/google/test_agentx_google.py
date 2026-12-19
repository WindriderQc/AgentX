import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from agentx_google import InvalidGoogleConnection, connection_settings
from calendar_provider import CalendarError, gog_call


class GoogleConnectionTest(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.path = Path(home.name) / ".config/agentx/google.json"
        self.path.parent.mkdir(parents=True)
        self.key = Path(home.name) / "key"
        self.key.write_text("synthetic")
        self.settings = dict(account="auto", gogPath="/fixture/gog", keyringPasswordFile=str(self.key),
                             timezone="UTC", evidenceRoot="/fixture/archive")
        legacy = Path(home.name) / "legacy.json"
        legacy.write_text(json.dumps({"plugins": {"entries": {"gmail-secretary": {
            "config": {**self.settings, "account": "legacy@example.com"}
        }}}}))
        env = patch.dict(os.environ, {"HOME": home.name, "OPENCLAW_CONFIG_PATH": str(legacy)}, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def install(self, settings):
        self.path.write_text(json.dumps(settings))
        self.path.chmod(0o600)

    def test_absent_file_uses_legacy_and_installed_connection_keeps_explicit_selection(self):
        self.assertEqual(connection_settings()["account"], "legacy@example.com")
        self.install(self.settings)
        self.assertEqual(connection_settings(), self.settings)
        self.path.chmod(0o400)
        with patch("calendar_provider.subprocess.run", return_value=subprocess.CompletedProcess([], 0, "{}")) as run:
            gog_call("calendarList.list", {})
            self.assertIn("--account=auto", run.call_args.args[0])
            self.assertEqual(run.call_args.args[0][0], "/fixture/gog")
            with patch.dict(os.environ, GOOGLE_ACCOUNT="owner@example.com", GOOGLE_GOG_PATH="/override/gog"):
                gog_call("calendarList.list", {})
                self.assertIn("--account=owner@example.com", run.call_args.args[0])
                self.assertEqual(run.call_args.args[0][0], "/override/gog")

    def test_invalid_file_never_falls_back_or_calls_a_provider(self):
        with patch("calendar_provider.subprocess.run") as run:
            for value in [None, [], {}, dict(self.settings, account=""), dict(self.settings, account=1),
                          dict(self.settings, account="invalid"), dict(self.settings, timezone="Invalid/Zone"),
                          dict(self.settings, accessToken="must-not-escape"),
                          *(dict(self.settings, **{k: "relative"}) for k in ("gogPath", "keyringPasswordFile", "evidenceRoot"))]:
                self.install(value)
                with self.assertRaises(CalendarError) as exc:
                    gog_call("calendarList.list", {})
                self.assertEqual(exc.exception.code, "PERSONAL_CALENDAR_CONFIGURATION_INVALID")
                self.assertNotIn("must-not-escape", exc.exception.message)
            for text in ["{", '{"account":"other@example.com",' + json.dumps(self.settings)[1:]]:
                self.path.write_text(text)
                with self.assertRaises(InvalidGoogleConnection):
                    connection_settings()
            run.assert_not_called()

    def test_only_a_private_regular_file_owned_by_this_user_is_accepted(self):
        self.install(self.settings)
        with patch("agentx_google.os.geteuid", return_value=os.geteuid() + 1):
            with self.assertRaises(InvalidGoogleConnection):
                connection_settings()
        self.path.chmod(0o640)
        with self.assertRaises(InvalidGoogleConnection):
            connection_settings()
        self.path.unlink()
        self.path.symlink_to(self.path.parent / "missing")
        with self.assertRaises(InvalidGoogleConnection):
            connection_settings()
        self.path.unlink()
        os.mkfifo(self.path, 0o600)
        with self.assertRaises(InvalidGoogleConnection):
            connection_settings()
