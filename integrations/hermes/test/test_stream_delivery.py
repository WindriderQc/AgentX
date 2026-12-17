"""CPU checks. Run this file in the Hermes environment for the native contract."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace as Obj
import unittest
from unittest.mock import ANY, Mock, patch

spec = importlib.util.spec_from_file_location(
    "stream_delivery", Path(__file__).resolve().parents[1] / "stream-delivery" / "__init__.py")
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)


def principal():
    return Obj(platform="api_server", provider="custom", model="agentx-primary",
               api_mode="chat_completions")


class GuardTest(unittest.TestCase):
    def setUp(self):
        self.native = Obj(_continue_text=Mock(return_value="native"), collapse_continuation_trail=Mock(return_value="part"),
                          _Trunc=Obj(is_stub=property(lambda self: True), end_turn=Mock()))
        self.original = self.native._continue_text
        plugin.install(self.native)
        self.state = Obj(is_stub=True, finish_reason="length", response=Obj(_clean_eof=False), agent=principal(),
                         messages=[], current_turn_user_idx=0, truncated_response_parts=[], end_turn=Mock())
        self.retry = Obj(restart_with_length_continuation=False)
        self.message = Obj(content="part")

    def run_guard(self):
        return self.native._continue_text(self.state, self.retry, self.message)

    def test_transport_break_is_terminal_and_not_retryable(self):
        self.state.truncated_response_parts = [("before", False)]
        self.run_guard()
        self.original.assert_not_called()
        self.assertFalse(self.retry.restart_with_length_continuation)
        self.native.collapse_continuation_trail.assert_called_once_with(
            self.state.agent, [], 0, finish_reason="length", parts=[("before", False), ("part", True)])
        self.state.end_turn.assert_called_once_with("part", ANY, failed=True, failure=("truncated", False))

    def test_compatible_registration_once(self):
        installed = self.native._continue_text
        plugin.install(self.native)
        self.assertIs(self.native._continue_text, installed)

    def test_incompatible_registration_does_not_replace_handler(self):
        self.native._continue_text = lambda wrong: None
        wrong = self.native._continue_text
        with self.assertRaises(TypeError):
            plugin.install(self.native)
        self.assertIs(self.native._continue_text, wrong)

    def test_other_platforms_modes_and_delegated_work_keep_native_behavior(self):
        for name, value in (("platform", "cli"), ("provider", "other"), ("model", "other"),
                            ("api_mode", "other"), ("_parent_session_id", "parent"), ("_hold_stream", True)):
            with self.subTest(name=name), patch.object(self.state.agent, name, value, create=True):
                self.assertEqual(self.run_guard(), "native")
        self.state.end_turn.assert_not_called()

    def test_limits_empty_and_other_native_failures_are_untouched(self):
        for obj, key, value in ((self.state, "is_stub", False), (self.state, "finish_reason", "stop"),
                                (self.state.response, "_clean_eof", None),
                                (self.message, "content", " "), (self.message, "content", None),
                                (self.state.response, "_overflow_terminal", True),
                                (self.state.response, "_content_filter_terminated", True)):
            with self.subTest(name=key), patch.object(obj, key, value, create=True):
                self.assertEqual(self.run_guard(), "native")
        self.state.end_turn.assert_not_called()


@unittest.skipUnless(importlib.util.find_spec("hermes_constants"), "requires the native Hermes runtime")
class NativeContractTest(unittest.TestCase):
    def setUp(self):
        from agent import turn_truncation as native
        from agent.chat_completion_helpers import _build_partial_stream_stub
        self.native = native
        self.stub = _build_partial_stream_stub("assistant", "part", None, "agentx-primary", None)
        self.addCleanup(setattr, native, "_continue_text", native._continue_text)

    def decision(self, prior=None):
        agent = principal()
        agent._get_transport = lambda: Obj(normalize_response=lambda r: r.choices[0].message)
        agent._build_assistant_message = lambda message, reason: dict(role="assistant", content=message.content)
        agent._strip_think_blocks = lambda content: content
        agent._vprint = agent._requested_output_cap_from_api_kwargs = Mock(return_value=None)
        agent._cleanup_task_resources = Mock()
        agent._persist_session = Mock()
        agent.log_prefix = ""
        self.retry = Obj(restart_with_length_continuation=False)
        self.messages = [dict(role="user", content="test")]
        if prior:
            self.messages.extend([{"role": "assistant", "content": prior, "_length_continuation_fragment": True},
                                  {"role": "user", "content": "continue", "_length_continuation_nudge": True}])
        return self.native.recover_from_truncation(
            agent, self.stub, "length", self.retry, messages=self.messages, conversation_history=[],
            api_kwargs={}, api_call_count=1, effective_task_id="test", current_turn_user_idx=0,
            length_continue_retries=int(bool(prior)), truncated_response_parts=[(prior, False)] if prior else [],
            truncated_tool_call_retries=0,
            retry_count=0, compression_attempts=0)

    def test_native_continues_without_guard_then_stops_on_network_failure_and_missing_terminal(self):
        self.assertEqual(self.decision().action, "break")
        self.assertTrue(self.retry.restart_with_length_continuation)
        plugin.register(None)
        for clean in (False, True):
            with self.subTest(clean=clean):
                self.stub._clean_eof = clean
                verdict = self.decision()
                self.assertEqual(verdict.action, "return")
                self.assertFalse(self.retry.restart_with_length_continuation)
                self.assertTrue(verdict.result["failed"])
                self.assertFalse(verdict.result["completed"])
                self.assertFalse(verdict.result["failure_retryable"])
                self.assertEqual(verdict.result["final_response"], "part")
                self.assertEqual([row["role"] for row in self.messages], ["user", "assistant"])

    def test_real_length_is_still_continuable(self):
        plugin.register(None)
        self.stub.id = "ordinary-completion"
        self.assertEqual(self.decision().action, "break")
        self.assertTrue(self.retry.restart_with_length_continuation)

    def test_missing_terminal_after_real_limit_leaves_one_fragment_without_a_nudge(self):
        plugin.register(None)
        verdict = self.decision(prior="first ")
        self.assertEqual([m["role"] for m in self.messages], ["user", "assistant"])
        self.assertEqual(verdict.result["final_response"], "first part")


if __name__ == "__main__":
    unittest.main()
