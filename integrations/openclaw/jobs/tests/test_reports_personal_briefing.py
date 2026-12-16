import contextlib
from datetime import datetime, timezone
import hashlib
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from reports_stubs import FakeResponse
from reports import openclaw_personal_briefing as relay


def sample():
    lines = ["Bonjour", "Aujourd'hui : #0012 Exemple", "Pour la tâche #0012 (v3) : faite ?"]
    return {"jsonrpc": "2.0", "id": relay.REQUEST_ID, "result": {"isError": False, "structuredContent": {
        "generatedAt": datetime.now(timezone.utc).isoformat(), "language": "fr",
        "lines": lines, "text": "\n".join(lines), "sourceCoverage": {"tasks": "read"},
        "focus": {"id": "0012", "title": "Exemple", "revision": 3, "timeZone": "America/Toronto"},
        "other": "private",
    }}}


class PersonalBriefing(unittest.TestCase):
    def invoke(self, result, status=200, args=None):
        out, err = io.StringIO(), io.StringIO()
        response = FakeResponse(result)
        response.status = status
        with patch.object(relay.http.client, "HTTPConnection") as connect, \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            conn = connect.return_value
            conn.getresponse.return_value = response
            code = relay.main(args or [])
            connect.assert_called_once_with("127.0.0.1", 3180, timeout=12)
            conn.request.assert_called_once()
            method, route, body, _headers = conn.request.call_args.args
            self.assertEqual((method, route), ("POST", "/mcp"))
            self.assertEqual(json.loads(body)["params"], {"name": "personal_briefing", "arguments": {}})
            conn.close.assert_called_once()
        return code, out.getvalue(), err.getvalue()

    def test_one_verbatim_message_and_private_render_evidence(self):
        result = sample()
        data = result["result"]["structuredContent"]
        with TemporaryDirectory() as folder:
            path = Path(folder) / "render.json"
            path.write_text("previous")
            self.assertEqual(self.invoke(result, args=["--render-receipt", str(path)]),
                             (0, data["text"] + "\n", ""))
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            receipt = json.loads(path.read_text())
            self.assertEqual(receipt["focus"]["revision"], 3)
            self.assertEqual(receipt["sha256"], hashlib.sha256(data["text"].encode()).hexdigest())
            self.assertNotIn("Exemple", path.read_text())
            self.assertNotIn("delivered", receipt)

    def test_no_focus_is_a_valid_brief(self):
        result = sample()
        data = result["result"]["structuredContent"]
        data.update(focus=None, lines=["Bonjour", "Rien d'urgent"], text="Bonjour\nRien d'urgent")
        self.assertEqual(self.invoke(result), (0, data["text"] + "\n", ""))

    def test_focus_requires_one_matching_id_and_revision_before_render(self):
        prompt = "Pour la tâche #0012 (v3) : faite ?"
        focus = {"id": "0012", "revision": 3}
        for target, prompts in [
            (None, [prompt]), (focus, []), (focus, [prompt, prompt]),
            (focus, [prompt, prompt.replace("0012", "0013")]),
            ({"id": "0012"}, [prompt]), ({"id": "0012", "revision": 4}, [prompt]),
            ({"id": "0012", "revision": True}, [prompt.replace("v3", "v1")]),
            (focus, [prompt.replace("0012", "0013")]),
            (focus, [prompt.replace("v3", "v30")]), (focus, [prompt.replace(" (v3)", "")]),
        ]:
            with self.subTest(target=target, prompts=prompts), TemporaryDirectory() as folder:
                result = sample()
                lines = ["Bonjour", "Aujourd'hui : #0012 Exemple", *prompts]
                result["result"]["structuredContent"].update(focus=target, lines=lines, text="\n".join(lines))
                path = Path(folder) / "render.json"
                path.write_text("previous")
                self.assert_rejected(result, args=["--render-receipt", str(path)])
                self.assertEqual(path.read_text(), "previous")

    def test_no_partial_or_stale_success_or_leaked_error(self):
        for override in [
            {"lines": ["Bonjour"] * 7}, {"text": "private"}, {"sourceCoverage": {}},
            {"focus": {"id": "0111"}}, {"language": "en"}, {"generatedAt": "2000-01-01T01:00:00Z"},
            {"lines": ["Bonjour", "test\nextra"], "text": "Bonjour\ntest\nextra"},
            {"lines": ["Bonjour", "a" * 3800], "text": "Bonjour\n" + "a" * 3800},
        ]:
            result = sample()
            result["result"]["structuredContent"].update(override)
            self.assert_rejected(result)
        self.assert_rejected({**sample(), "error": {"message": "private"}})
        self.assert_rejected({**sample(), "id": "different"})
        refused = sample()
        refused["result"]["isError"] = True
        self.assert_rejected(refused)
        self.assert_rejected(sample(), status=302)
        self.assert_rejected(None)

    def assert_rejected(self, envelope, **opts):
        code, out, err = self.invoke(envelope, **opts)
        self.assertEqual((code, out), (1, ""))
        self.assertIn("indisponible", err)
        self.assertNotIn("private", err)


if __name__ == "__main__":
    unittest.main()
