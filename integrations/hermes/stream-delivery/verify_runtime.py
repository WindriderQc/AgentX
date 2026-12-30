"""Offline probe for the actual Hermes launcher and plugin loader.

Run with unittest discovery in a fresh, isolated Hermes home. No model or
profile history is read. A missing native dependency must fail the probe.
"""
import os
from pathlib import Path
from types import SimpleNamespace as Obj
import unittest
from unittest.mock import Mock, patch


def principal():
    return Obj(platform="api_server", provider="custom", model="agentx-primary",
               api_mode="chat_completions")


class NativeTurn:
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

class RuntimeProbe(NativeTurn, unittest.TestCase):
    def test_discovery_and_turn_contract(self):
        from hermes_constants import get_hermes_home
        from hermes_cli.plugins import discover_plugins
        from gateway.platforms.api_server_runs import terminal_run_status

        self.assertEqual(Path(get_hermes_home()).resolve(), Path(os.environ["AGENTX_PROBE_HOME"]).resolve())
        discover_plugins()
        handler = self.native._continue_text
        self.assertIs(getattr(handler, "_agentx_stream_delivery", False), True)
        self.assertEqual(Path(handler.__code__.co_filename).resolve(), Path(__file__).resolve().with_name("__init__.py"))

        for clean in (False, True):
            self.assertIsInstance(self.stub._clean_eof, bool)
            self.stub._clean_eof = clean
            verdict = self.decision()
            self.assertEqual(verdict.action, "return")
            self.assertFalse(self.retry.restart_with_length_continuation)
            self.assertFalse(verdict.result["failure_retryable"])
            self.assertEqual(terminal_run_status(verdict.result)[0], "failed")
            self.assertEqual(verdict.result["final_response"], "part")
            self.assertEqual([row["role"] for row in self.messages], ["user", "assistant"])

        self.stub.id = "ordinary-completion"
        self.assertEqual(self.decision().action, "break")
        self.assertTrue(self.retry.restart_with_length_continuation)
        self.check_history_dispatch()
        print("agentx.stream-delivery.v2 verified", flush=True)

    def check_history_dispatch(self):
        # Exercise the real lazy forwarders with no HTTP client or credentials.
        from agent import chat_completion_helpers as helpers
        from run_agent import AIAgent
        from agent.transports.chat_completions import ChatCompletionsTransport
        agent = principal()
        agent.base_url = "http://127.0.0.1:1/api/llm/v1"
        agent._interrupt_requested = False
        rows = [{"role": "system", "content": "owner memory"}]
        for i in range(260):
            call = {"id": str(i), "type": "function", "function": {"name": "lookup", "arguments": "{}"}}
            rows.extend([{"role": "assistant", "content": None, "tool_calls": [call]},
                         {"role": "tool", "tool_call_id": str(i), "content": str(i)}])
        request = {"model": agent.model, "messages": ChatCompletionsTransport().convert_messages(
            rows, model=agent.model, base_url=agent.base_url, provider=agent.provider)}
        self.assertEqual(len(request["messages"]), 521)
        with patch.object(helpers, "should_use_direct_api_call", return_value=True), \
                patch.object(helpers, "direct_api_call") as direct, \
                patch.object(helpers, "_check_stale_giveup"), patch.object(helpers, "_StreamingCall") as stream:
            AIAgent._interruptible_api_call(agent, request)
            AIAgent._interruptible_streaming_api_call(agent, request)
            sent = direct.call_args.args[1]["messages"]
            self.assertEqual(sent, stream.call_args.args[1]["messages"])
            self.assertLessEqual(len(sent), 320)
            self.assertEqual(len(rows), 521)
            self.assertEqual(sent[0], rows[0])
            self.assertEqual(sent[-96:], rows[-96:])
            for method in (AIAgent._interruptible_api_call, AIAgent._interruptible_streaming_api_call):
                with self.assertRaisesRegex(ValueError, "History preserved"):
                    method(agent, {"messages": [rows[0]] * 480})
            self.assertEqual(direct.call_count, 1)
            self.assertEqual(stream.call_count, 1)
