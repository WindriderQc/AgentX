"""Mock every Telegram connection, including the simulated Core closure path."""
from contextlib import redirect_stderr
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from pipeline_operator_telegram import notify_owner
from test_pipeline_operator import APPROVAL, Simulated

TOKEN = "123:" + "x" * 35
TEXT = "Pipeline example complete"


class OwnerNoticeTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.env = self.folder / "test.env"
        self.intent = self.folder / "owner-telegram.intent.json"
        self.sent = self.folder / "owner-telegram.sent.json"
        self.environment()
        network = patch("pipeline_operator_telegram.HTTPSConnection")
        self.connect = network.start()
        self.addCleanup(network.stop)
        self.client = self.connect.return_value
        self.response = self.client.getresponse.return_value
        self.response.status = 200
        self.answer()

    def environment(self, users="55", chats="55", token=TOKEN):
        self.env.write_text(f"UNRELATED=$(do-not-run)\nTELEGRAM_ALLOWED_USERS='{users}'\n"
                            f"TELEGRAM_ALLOWED_CHATS={chats}\nTELEGRAM_BOT_TOKEN={token}\n")

    def answer(self, kind="private", chat=55):
        self.response.read.return_value = json.dumps({
            "ok": True, "result": {"chat": {"type": kind, "id": chat}, "message_id": 21}}).encode()

    def test_success_only_once_and_intent_durable_before_send(self):
        def post(method, path, body, headers):
            self.assertTrue(self.intent.exists())
            self.assertEqual((method, path), ("POST", f"/bot{TOKEN}/sendMessage"))
            self.assertEqual(json.loads(body), {"chat_id": 55, "text": TEXT, "disable_web_page_preview": True})
        self.client.request.side_effect = post
        notify_owner(self.folder, self.env, TEXT)
        notify_owner(self.folder, self.env, TEXT)
        self.connect.assert_called_once_with("api.telegram.org", timeout=15)
        self.assertEqual(json.loads(self.sent.read_bytes())["messageId"], 21)
        for path in (self.intent, self.sent):
            self.assertNotIn(TOKEN, path.read_text())
            self.assertNotIn(TEXT, path.read_text())

    def test_absent_consent_or_profile_and_invalid_recipients_never_send(self):
        with redirect_stderr(StringIO()):
            notify_owner(self.folder, None, TEXT)
            notify_owner(self.folder, self.env, None)
            notify_owner(self.folder, self.env, TOKEN)
            for users, chats in [("5", "6"), ("5,6", "5,6"), ("-55", "-55"), ("0", "0"),
                                 ("+55", "+55"), ("55", "55\nTELEGRAM_ALLOWED_USERS=55")]:
                self.environment(users, chats)
                notify_owner(self.folder, self.env, TEXT)
            self.environment(token="123:abc/unsafe")
            notify_owner(self.folder, self.env, TEXT)
        self.connect.assert_not_called()
        self.assertFalse(self.intent.exists())

    def test_redirect_not_followed_or_retried(self):
        self.response.status = 307
        with redirect_stderr(StringIO()):
            notify_owner(self.folder, self.env, TEXT)
            notify_owner(self.folder, self.env, TEXT)
        self.client.request.assert_called_once()
        self.response.read.assert_not_called()
        self.assertFalse(self.sent.exists())

    def test_wrong_receipt_never_confirms_success(self):
        self.answer(kind="group")
        with redirect_stderr(StringIO()):
            notify_owner(self.folder, self.env, TEXT)
        self.assertTrue(self.intent.exists())
        self.assertFalse(self.sent.exists())

    def test_lost_reply_keeps_core_campaign_closed_without_leaks_or_retry(self):
        d = Simulated(self.folder)
        d.accepted = False
        runner = d.runner()
        runner.args.owner_env = self.env
        def api(path, data=None):
            result = d.api(path, data)
            if path.endswith("/finish"):
                result["ownerMessage"] = TEXT
            return result
        runner.api = api
        self.client.getresponse.side_effect = TimeoutError(f"/bot{TOKEN}/sendMessage")
        output = StringIO()
        with redirect_stderr(output):
            runner.run()
            notify_owner(self.folder / APPROVAL, self.env, TEXT)
        self.assertTrue(d.terminal)
        self.assertTrue((self.folder / APPROVAL / "closed.json").exists())
        self.client.request.assert_called_once()
        self.assertNotIn(TOKEN, output.getvalue())
        self.assertNotIn("sendMessage", output.getvalue())


if __name__ == "__main__":
    unittest.main()
