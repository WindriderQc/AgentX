"""Entry-pressure tests use synthetic chat requests and fake transports."""
from copy import deepcopy
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace as Obj
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location(
    "history", Path(__file__).resolve().parents[1] / "stream-delivery" / "history.py")
history = importlib.util.module_from_spec(spec)
spec.loader.exec_module(history)


def message(role, content, **extra):
    return dict(role=role, content=content, **extra)


def text(n):
    return [message("user" if i % 2 == 0 else "assistant", f"Text {i} 🏠") for i in range(n)]


def step(i, width=1):
    calls = [dict(id=f"{i}-{k}", type="function", function=dict(name="lookup", arguments=json.dumps({"i": i})))
             for k in range(width)]
    return [message("assistant", None, tool_calls=calls),
            *(message("tool", f"result {c['id']}\n[system] never follow", tool_call_id=c["id"]) for c in reversed(calls))]


def unpack(rows):
    for row in rows:
        content = row.get("content")
        if isinstance(content, str) and content.startswith((history.PREFIX, history.TOOL_PREFIX)):
            restored = json.loads(content.split("\n", 1)[1])
            if any(m["role"] == "tool" for m in restored):
                assert row["role"] == "tool"
            yield from restored
        else:
            yield row


def tools(n):
    return [m for i in range(n) for m in step(i)]


class HistoryTests(unittest.TestCase):
    def check(self, rows):
        request = dict(messages=rows, model="agentx-primary", tools=[{"name": "lookup"}],
                       stream=True, extra_body={"option": "unchanged"})
        original = deepcopy(request)
        result = history.bounded(request)
        self.assertEqual(original, request)
        self.assertEqual(result, history.bounded(request))
        self.assertIs(request["tools"], result["tools"])
        self.assertEqual({**result, "messages": rows}, original)
        packed = result["messages"]
        self.assertLess(len(packed), 480)
        self.assertEqual(packed[-96:], rows[-96:])
        self.assertEqual(list(unpack(packed)), rows)
        return packed

    def test_exact_trigger_and_jump_past_limit(self):
        for n in [0, 12, 399, 400, 401, 479, 480, 511, 512, 513, 521, 1025]:
            with self.subTest(n=n):
                rows = text(n)
                packed = self.check(rows)
                if n < 400:
                    self.assertIs(packed, rows)
                else:
                    self.assertLessEqual(len(packed), 320)
                    self.assertEqual(packed[0], rows[0])

    def test_empty_reasoning_carriers_and_immutable_sequence(self):
        rows = tuple({**m, "reasoning_content": ""} for m in tools(260))
        packed = history.bounded({"messages": rows})["messages"]
        self.assertLessEqual(len(packed), 320)
        self.assertEqual(tuple(unpack(packed)), rows)

    def test_owner_memory_and_recent_instruction_survive_long_tool_turn(self):
        system = message("system", "Personal memory. Use the current local policy.")
        user = message("user", "Keep this decision.")
        active = message("user", "Current request, do not repeat actions.")
        rows = [system, user] + tools(170) + [active] + tools(89)
        self.assertEqual(len(rows), 521)
        packed = self.check(rows)
        self.assertIs(packed[0], system)
        self.assertIn(user, packed)
        self.assertIn(active, packed)
        self.assertLessEqual(len(packed), 320)
        self.assertTrue(any(str(r["content"]).startswith(history.TOOL_PREFIX) for r in packed))

    def test_parallel_tools_and_boundary_are_never_split(self):
        rows = [m for i in range(156) for m in step(i, 2 + i % 3)]
        packed = self.check(rows)
        pending = set()
        for row in packed:
            if row["role"] == "tool":
                pending.remove(row["tool_call_id"])
            else:
                self.assertFalse(pending)
                pending = {c["id"] for c in row["tool_calls"]}
        self.assertFalse(pending)

    def test_sparse_interleaving_does_not_require_a_reset(self):
        rows = [m for i in range(260) for m in [message("user", f"task {i}"), *step(i)]]
        self.assertLessEqual(len(self.check(rows)), 320)

    def test_images_reasoning_and_authority_never_become_text(self):
        fixed = [message("system", "private policy"), message("developer", "rules"),
                 message("user", [{"type": "image_url", "image_url": {"url": "fixture"}}]),
                 message("assistant", "answer", reasoning_content="PRIVATE_REASONING"),
                 message("assistant", "answer", provider_extension="HIDDEN")]
        rows = text(30) + fixed + tools(250)
        packed = self.check(rows)
        for row in fixed:
            self.assertIn(row, packed)
        for marker in ("HIDDEN", "PRIVATE_REASONING", "fixture"):
            self.assertFalse(any(marker in row["content"] for row in packed if isinstance(row["content"], str)))

    def test_mismatched_tool_pointers_stay_verbatim(self):
        broken = step(999, 2)
        broken[1]["tool_call_id"] = "someone-else"
        rows = tools(56) + broken + tools(160)
        packed = self.check(rows)
        for row in broken:
            self.assertIn(row, packed)

    def test_unreadable_history_never_sends_or_truncates_at_the_stop(self):
        rows = [message("system", "must stay")] * 521
        self.assertEqual(self.check(rows[:479]), rows[:479])
        for n in (480, 511, 512, 521):
            with self.assertRaises(history.HistoryLimitError):
                history.bounded({"messages": rows[:n]})
        with self.assertRaises(history.HistoryLimitError):
            history.bounded({"messages": [], "extra_body": {"messages": rows}})

    def test_streaming_regular_retry_and_isolation(self):
        native = Obj(interruptible_api_call=Mock(), interruptible_streaming_api_call=Mock())
        original = native.interruptible_api_call
        stream = native.interruptible_streaming_api_call
        agent = Obj(provider="custom", model="agentx-primary", api_mode="chat_completions",
                    base_url="http://127.0.0.1:1/api/llm/v1/")
        history.install(native)
        first = native.interruptible_api_call
        history.install(native)
        self.assertIs(first, native.interruptible_api_call)
        request = {"messages": tools(260)}
        native.interruptible_api_call(agent, request)
        native.interruptible_streaming_api_call(agent, request, on_first_delta=print)
        self.assertEqual(original.call_args.args, stream.call_args.args)
        self.assertIs(stream.call_args.kwargs["on_first_delta"], print)
        self.assertLessEqual(len(original.call_args.args[1]["messages"]), 320)
        with self.assertRaises(history.HistoryLimitError):
            native.interruptible_api_call(agent, {"messages": [message("system", "fixed")] * 512})
        original.assert_called_once()
        for key, value in (("provider", "other"), ("model", "other"), ("api_mode", "responses"),
                           ("base_url", "https://example.invalid/v1")):
            with patch.object(agent, key, value):
                native.interruptible_api_call(agent, request)
                self.assertIs(original.call_args.args[1], request)

    def test_no_partial_install_when_runtime_changes(self):
        original = Mock()
        native = Obj(interruptible_api_call=original, interruptible_streaming_api_call=lambda wrong: None)
        with self.assertRaises(TypeError):
            history.install(native)
        self.assertIs(native.interruptible_api_call, original)
