"""Use a disposable HERMES_HOME for the native integration test."""
from importlib.util import spec_from_file_location, module_from_spec
import inspect
import os
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

spec = spec_from_file_location("interactive_once", Path(__file__).resolve().parents[1] / "interactive-once/__init__.py")
plugin = module_from_spec(spec)
spec.loader.exec_module(plugin)


class ApprovalTests(unittest.TestCase):
    def test_only_limits_grants_and_is_idempotent(self):
        def ask(*, once_only=False, **kwargs):
            return once_only, kwargs
        gate = SimpleNamespace(_ask_human=ask)
        plugin.install(gate)
        first = gate._ask_human
        plugin.install(gate)
        self.assertIs(first, gate._ask_human)
        self.assertEqual(first(once_only=False, description="sample"), (True, {"description": "sample"}))

    def test_incompatible_runtime_does_not_offer_persistent_grants(self):
        gate = SimpleNamespace(_ask_human=Mock(), _blocked=Mock(return_value={"approved": False}))
        with self.assertLogs("interactive_once"):
            plugin.install(gate)
        self.assertFalse(gate._ask_human(pattern_key="test", description="sample")["approved"])

    @unittest.skipUnless(os.environ.get("TEST_HERMES_APPROVALS") == "1", "isolated native runtime required")
    def test_native_consent(self):
        from approval import context, gate
        from gateway.session_context import set_session_vars, clear_session_vars
        self.assertFalse(gate.is_approved("fresh", "execute_code"))
        supported = "once_only" in inspect.signature(gate._ask_human).parameters
        with patch.object(gate, "_ask_human", gate._ask_human), patch.dict(os.environ, {
                "HERMES_GATEWAY_SESSION": "1", "HERMES_EXEC_ASK": "1"}):
            plugin.install(gate)
            def run():
                return gate._run_approval_gate(pattern_key="execute_code", description="Synthetic action",
                    display_target="test", autoapprove_log_prefix="Fixture")["approved"]
            def check(channel, label):
                key = "fixture-" + label
                tokens = set_session_vars(platform=channel, chat_id="42", chat_type="dm", user_id="42", session_key=key)
                context.set_current_session_key(key)
                cards = []
                def reply(card):
                    cards.append(card)
                    gate.resolve_gateway_approval(key, "once" if len(cards) == 1 else "deny", request_id=card["request_id"])
                gate.register_gateway_notify(key, reply)
                try:
                    self.assertEqual(run(), supported)
                    self.assertFalse(run())
                    if supported:
                        self.assertEqual(len(cards), 2)
                        for card in cards:
                            self.assertFalse(card["allow_session"] or card["allow_permanent"])
                        expired = dict(resolved=False, choice=None)
                        with patch.object(gate, "_await_gateway_decision", return_value=expired):
                            self.assertFalse(run())
                    self.assertFalse(gate.is_approved(key, "execute_code"))
                finally:
                    clear_session_vars(tokens)
            for label in ("text", "voice", "telegram", "new-session"):
                check("telegram" if label == "telegram" else "api_server", label)
            tokens = set_session_vars(platform="api_server", chat_id="42", session_key="unattended")
            context.set_current_session_key("unattended")
            try:
                self.assertTrue(gate._is_unattended_platform_approval_context())
                self.assertEqual(context._get_unattended_approval_mode(), "approve")
                self.assertTrue(run())
                with patch.object(context, "_get_unattended_approval_mode", return_value="deny"):
                    self.assertFalse(run())
            finally:
                clear_session_vars(tokens)
