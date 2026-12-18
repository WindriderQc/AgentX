"""Offline stdio and Unix socket contract tests for the public review adapter."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import socket
import subprocess
import sys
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

    def test_stdio_forwards_only_the_operation_and_original_request(self):
        listener = self.enterContext(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
        listener.settimeout(4)
        listener.bind(self.path)
        listener.listen()
        initial = {"requestId": REQUEST, "threadId": "chat", "turnId": "turn", "state": "inProgress"}
        final = {**initial, "state": "completed", "review": "Text from the public review."}
        requests = [rpc("initialize", 0), {"jsonrpc": "2.0", "method": "notifications/initialized"},
                    rpc("ping", 1), rpc("tools/list", 2), tool(START, "start"), tool(STATUS, "status")]
        with ThreadPoolExecutor(max_workers=1) as pool:
            child = pool.submit(stdio, self.path, requests)
            for expected, receipt in [(START, initial), (STATUS, final)]:
                with listener.accept()[0] as client:
                    client.settimeout(4)
                    with client.makefile("rb") as stream:
                        self.assertEqual(json.loads(stream.readline()), expected)
                    payload = json.dumps({"ok": True, "data": receipt}).encode()
                    client.sendall(payload[:7])
                    client.sendall(payload[7:] + b"\n")
        proc = child.result()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        replies = [json.loads(line) for line in proc.stdout.splitlines()]
        self.assertEqual([row["id"] for row in replies], [0, 1, 2, "start", "status"])
        self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual(replies[1]["result"], {})
        self.assertEqual(replies[2]["result"]["tools"], [mcp.TOOL])
        for reply, receipt in zip(replies[-2:], [initial, final]):
            self.assertEqual(reply["result"]["structuredContent"], receipt)
            self.assertEqual(json.loads(reply["result"]["content"][0]["text"]), receipt)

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
                send.assert_called_once_with(self.path, START)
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
