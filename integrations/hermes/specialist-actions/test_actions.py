"""Offline tests for the trusted side of the one-call approval boundary."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location("specialist_plugin", Path(__file__).with_name("__init__.py"))
plugin = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = plugin
spec.loader.exec_module(plugin)


class TestActions(unittest.TestCase):
    def setUp(self):
        self.tool = "gmail_create_draft"
        self.handler = plugin.action_handler("secretary", self.tool)
        self.payload = {"to": "test@example.org", "body": "Test", "subject": "Draft"}
        self.request = {"name": self.tool, "args": self.payload}
        self.preview = json.dumps(self.request, indent=2)
        self.consent = self.enterContext(patch.object(plugin, "consent", return_value=False))
        connection = self.enterContext(patch.object(plugin, "connect"))
        self.stream = connection.return_value.__enter__.return_value.makefile.return_value.__enter__.return_value
        self.stream.readline.side_effect = [
            (json.dumps({"review": self.request}) + "\n").encode(), b'{"result":{"ok":true}}\n'
        ]

    def test_only_reviewed_args_once(self):
        self.consent.return_value = True
        self.assertTrue(json.loads(self.handler(self.payload))["result"]["ok"])
        self.consent.assert_called_once_with("secretary", self.preview)
        self.assertEqual([json.loads(c.args[0]) for c in self.stream.write.call_args_list],
                         [self.request, "accept"])

    def test_no_approval_and_no_model_supplied_choice(self):
        self.assertIn("error", json.loads(self.handler(self.payload, approved=True)))
        self.consent.assert_called_once()
        self.assertEqual(self.stream.write.call_count, 1)

    def test_unknown_or_mismatched_result_never_retries(self):
        self.stream.readline.side_effect = [b'{"review":{}}\n', b'']
        for _ in range(2):
            self.assertIn("error", json.loads(self.handler(self.payload)))
        self.consent.assert_not_called()
        self.assertEqual(self.stream.write.call_count, 2)

    def test_no_truncated_or_directional_review(self):
        for body in ["X" * 3000, "safe\u202E"]:
            self.assertIn("error", json.loads(self.handler(dict(self.payload, body=body))))
        self.stream.write.assert_not_called()

    def test_wrong_socket_rejected_before_registration(self):
        self.stream.readline.side_effect = [b'{"schemas":[{"name":"other"}]}\n']
        ctx = MagicMock()
        with patch.dict(os.environ, SPECIALIST_ROLE="secretary"), self.assertRaises(ValueError):
            plugin.register(ctx)
        ctx.register_tool.assert_not_called()


class TestConsent(unittest.TestCase):
    def test_owner_and_chat_and_live_telegram_only(self):
        gate, prompt, context = MagicMock(), MagicMock(), MagicMock()
        gate._is_gateway_approval_context.return_value = True
        prompt.request_elicitation_consent.return_value = "accept"
        env = dict(HERMES_SESSION_PLATFORM="telegram", HERMES_SESSION_ACTOR_ID="42", HERMES_SESSION_CHAT_ID="-123")
        modules = {"approval.context": gate, "approval.prompt": prompt, "gateway.session_context": context}
        with patch.dict(sys.modules, modules), patch.dict(os.environ,
                TELEGRAM_GROUP_ALLOWED_USERS="42", TELEGRAM_ALLOWED_CHATS="-123"):
            for key in env:
                context.get_session_env.side_effect = {**env, key: "other"}.get
                self.assertFalse(plugin.consent("comptable", "example"))
            context.get_session_env.side_effect = env.get
            self.assertTrue(plugin.consent("comptable", "example"))
            gate._is_gateway_approval_context.return_value = False
            self.assertFalse(plugin.consent("comptable", "example"))
        prompt.request_elicitation_consent.assert_called_once()
        self.assertNotIn("remember_key", prompt.request_elicitation_consent.call_args.kwargs)


class ApprovalMatrix(unittest.TestCase):
    def test_each_action_uses_the_real_gate_and_never_replays_a_lost_reply(self):
        for role, names in plugin.ROLES.items():
            owner = "42"
            chat = "-123" if role == "comptable" else owner
            operator = "TELEGRAM_GROUP_ALLOWED_USERS" if role == "comptable" else "TELEGRAM_ALLOWED_USERS"
            for name in sorted(names):
                for case in ("owner", "other", "wrong_chat", "wrong_channel", "expired", "changed", "lost"):
                    with self.subTest(name=name, case=case):
                        ctx, prompt, gate = MagicMock(), MagicMock(), MagicMock()
                        gate._is_gateway_approval_context.return_value = True
                        ctx.get_session_env.side_effect = dict(
                            HERMES_SESSION_PLATFORM="api" if case == "wrong_channel" else "telegram",
                            HERMES_SESSION_ACTOR_ID="43" if case == "other" else owner,
                            HERMES_SESSION_CHAT_ID="-999" if case == "wrong_chat" else chat).get
                        prompt.request_elicitation_consent.return_value = "timeout" if case == "expired" else "accept"
                        modules = {"approval.context": gate, "approval.prompt": prompt, "gateway.session_context": ctx}
                        with patch.dict(sys.modules, modules), patch.dict(os.environ, {
                                operator: owner, "TELEGRAM_ALLOWED_CHATS": chat}), patch.object(plugin, "connect") as conn:
                            stream = conn.return_value.__enter__.return_value.makefile.return_value.__enter__.return_value
                            req = {"name": name, "args": {"sample": 1}}
                            review = dict(req, args={"sample": 2}) if case == "changed" else req
                            stream.readline.side_effect = [
                                (json.dumps({"review": review}) + "\n").encode(),
                                b'' if case == "lost" else b'{"result":"ok"}\n']
                            result = json.loads(plugin.action_handler(role, name)(req["args"], approved=True))
                            expected = [req, "accept"] if case in ("owner", "lost") else [req]
                            self.assertEqual([json.loads(c.args[0]) for c in stream.write.call_args_list], expected)
                            self.assertEqual(prompt.request_elicitation_consent.call_count, int(case in ("owner", "lost", "expired")))
                            self.assertEqual(result.get("result") == "ok", case == "owner")
                            if case == "lost":
                                self.assertIn("Do not retry", result["error"])
                            conn.assert_called_once()
