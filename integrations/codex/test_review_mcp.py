"""Offline stdio and Unix socket contract tests for the public review adapter."""

import json
from pathlib import Path
import select
import socket
import subprocess
import sys
import threading
import tempfile
import unittest
from unittest.mock import patch

import review_mcp as mcp


REQUEST = "eed5f911-b845-4f49-aa73-f09ed3d64ff5"
START = {"operation": "start", "requestId": REQUEST}
STATUS = {"operation": "status", "requestId": REQUEST}


def rpc(method, id=1, **params):
    return {"jsonrpc": "2.0", "method": method, "id": id, "params": params}


def tool(arguments, id=1):
    return rpc("tools/call", id, name="codex_review", arguments=arguments)


def stdio(path, requests):
    return subprocess.run([sys.executable, "-I", "-B", mcp.__file__, "--socket", path],
                          input="".join(json.dumps(v) + "\n" for v in requests),
                          text=True, capture_output=True, timeout=8)


class TestReviewMCP(unittest.TestCase):
    def setUp(self):
        self.path = str(Path(self.enterContext(tempfile.TemporaryDirectory())) / "review.sock")

    def open_adapter(self):
        self.listener = self.enterContext(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
        self.listener.settimeout(4)
        self.listener.bind(self.path)
        self.listener.listen()
        self.proc = self.enterContext(subprocess.Popen(
            [sys.executable, "-I", "-B", mcp.__file__, "--socket", self.path],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0))
        self.addCleanup(self.proc.kill)

    def send(self, request):
        self.proc.stdin.write(json.dumps(request).encode() + b"\n")

    def reply(self, request_id):
        self.assertTrue(select.select([self.proc.stdout], [], [], 4)[0], "MCP did not reply")
        response = json.loads(self.proc.stdout.readline())
        self.assertEqual(response["id"], request_id)
        return response["result"]

    def receive(self, expected):
        client = self.enterContext(self.listener.accept()[0])
        client.settimeout(4)
        with client.makefile("rb") as stream:
            self.assertEqual(json.loads(stream.readline()), expected)
        return client

    def test_stdio_forwards_only_the_operation_and_normalized_request(self):
        self.open_adapter()
        self.send(rpc("initialize", 0))
        self.assertEqual(self.reply(0)["protocolVersion"], "2025-06-18")
        self.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.send(rpc("ping", 1))
        self.assertEqual(self.reply(1), {})
        self.send(rpc("tools/list", 2))
        self.assertEqual(self.reply(2)["tools"], [mcp.TOOL])
        initial = {"requestId": REQUEST, "threadId": "chat", "turnId": "turn", "state": "inProgress"}
        final = {**initial, "state": "completed", "review": "Text from the public review."}
        for expected, receipt in [(START, initial), (STATUS, final)]:
            request_id = expected["operation"]
            self.send(tool({**expected, "requestId": REQUEST.upper()}, request_id))
            with self.receive(expected) as client:
                payload = json.dumps({"ok": True, "data": receipt}).encode()
                client.sendall(payload[:7])
                client.sendall(payload[7:] + b"\n")
            result = self.reply(request_id)
            self.assertEqual(result["structuredContent"], receipt)
            self.assertEqual(json.loads(result["content"][0]["text"]), receipt)
        self.assertEqual(self.proc.communicate(timeout=4), (b"", b""))
        self.assertEqual(self.proc.returncode, 0)

    def test_busy_start_is_refused_while_socket_blocked_and_cancel_does_not_replay(self):
        self.open_adapter()
        self.send(tool(START, "active"))
        with self.receive(START) as client:
            other = {**START, "requestId": "00000000-1111-2222-3333-444444444444"}
            self.send(tool(other, "late"))
            # The earlier socket still has no reply. No waiting room for "late".
            self.assertEqual(self.reply("late"), mcp.error(mcp.BUSY))
            for target in ["late", "active"]:
                self.send({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": target}})
            self.send(rpc("ping", "still-alive"))
            self.assertEqual(self.reply("still-alive"), {})
            self.send(tool(STATUS, "while-draining"))
            self.assertEqual(self.reply("while-draining"), mcp.error(mcp.BUSY))
            client.sendall(json.dumps({"ok": True, "data": {"requestId": REQUEST, "state": "inProgress"}}).encode() + b"\n")
        # EOF waits for the one exchange to drain. No reply to a cancelled RPC
        # and no late connection for the refused start, even after release.
        self.assertEqual(self.proc.communicate(timeout=4), (b"", b""))
        self.assertEqual(self.proc.returncode, 0)
        self.assertFalse(select.select([self.listener], [], [], 0)[0])

    def test_cancellation_before_socket_write_sends_nothing(self):
        cancelled = threading.Event()
        with patch("review_mcp.socket.socket") as factory:
            client = factory.return_value.__enter__.return_value
            client.connect.side_effect = lambda _: cancelled.set()
            self.assertEqual(mcp.call(self.path, START, cancelled), mcp.error(mcp.UNAVAILABLE))
            client.sendall.assert_not_called()

    def test_bad_calls_and_notifications_do_not_reach_the_bridge(self):
        with patch("review_mcp.exchange") as send:
            message = tool(START)
            del message["id"]
            self.assertIsNone(mcp.handle(self.path, message))
            for bad in [None, True, {}]:
                self.assertEqual(mcp.handle(self.path, tool(START, bad))["error"]["code"], -32600)
            for bad in [None, [], {}, {"requestId": REQUEST}, {**START, "requestId": "../other"},
                        {**START, "operation": "resume"}, {**START, "repository": "owner/repo"},
                        {**START, "threadId": "other"}, {**START, "socket": "/other"}]:
                self.assertTrue(mcp.handle(self.path, tool(bad))["result"]["isError"])
            other = rpc("tools/call", name="other", arguments=START)
            self.assertEqual(mcp.handle(self.path, other)["error"]["code"], -32602)
            send.assert_not_called()
        self.assertNotEqual(stdio("relative.sock", [tool(START)]).returncode, 0)

    def test_refusal_and_missing_or_mismatched_receipts_are_never_retried(self):
        refused = "Core did not admit this review dispatch."
        for receipt, message in [
            ({"ok": False, "error": refused}, refused),
            ({"ok": True, "data": {"requestId": "other", "state": "completed"}}, mcp.UNAVAILABLE),
            ({"ok": True, "data": {"requestId": REQUEST}}, mcp.UNAVAILABLE),
            (None, mcp.UNAVAILABLE),
        ]:
            with patch("review_mcp.exchange", return_value=receipt) as send:
                self.assertEqual(mcp.call(self.path, START), mcp.error(message))
                send.assert_called_once_with(self.path, START, None)
        for lost in [TimeoutError(), ConnectionResetError()]:
            with patch("review_mcp.exchange", side_effect=lost) as send:
                self.assertEqual(mcp.call(self.path, START), mcp.error(mcp.UNAVAILABLE))
                send.assert_called_once()

    def test_incomplete_or_oversized_frames_do_not_publish_a_result(self):
        for chunks in [[b'{"ok":true}', b""], [b"invalid\n"], [b"x" * 8192] * 16]:
            with patch("review_mcp.socket.socket") as factory:
                client = factory.return_value.__enter__.return_value
                client.recv.side_effect = chunks
                self.assertEqual(mcp.call(self.path, STATUS), mcp.error(mcp.UNAVAILABLE))
                client.sendall.assert_called_once()
