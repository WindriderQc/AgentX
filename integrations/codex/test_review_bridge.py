import copy
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from review_bridge import MANIFEST, PERMISSIONS, ReviewBridge, Unavailable, public_diff


REQUEST = "eed5f911-b845-4f49-aa73-f09ed3d64ff5"
DISPATCH = "90cf9481-a519-4382-9def-39839a6aaa0d"
REPO = "example/product"
HEAD = "a" * 40


class NativeCodex:
    def __init__(self):
        self.calls = []
        self.turns = []
        self.lose_turn_ack = False
        self.profile = PERMISSIONS

    def rpc(self, method, params):
        self.calls.append((method, params))
        if method == "config/read":
            return {"config": {"mcp_servers": {"owner": {}}, "plugins": {"gmail": {}}}}
        if method == "skills/list":
            return {"data": [{"skills": [{"path": "/private/skill/SKILL.md"}]}]}
        if method == "thread/start":
            return {"thread": {"id": "native-chat"}, "activePermissionProfile": {"id": self.profile}}
        if method == "thread/name/set":
            return {}
        if method == "turn/start":
            turn = {"id": "original-turn", "status": "inProgress", "items": [
                {"type": "userMessage", "content": params["input"]}]}
            self.turns.append(turn)
            if self.lose_turn_ack:
                raise TimeoutError
            return {"turn": turn}
        if method == "thread/read" and params["threadId"] == "native-chat":
            return {"thread": {"name": "Review example/product #17", "turns": self.turns}}
        raise AssertionError(method)

    def close(self):
        pass


class TestReviewBridge(unittest.TestCase):
    def setUp(self):
        self.cwd = self.enterContext(tempfile.TemporaryDirectory())
        self.state = self.enterContext(tempfile.TemporaryDirectory())
        self.bridge = ReviewBridge(SimpleNamespace(state=self.state, core="http://core", repository=REPO,
                                                   cwd=self.cwd, project_id="configured-project"))
        self.native = NativeCodex()
        self.bridge.codex = lambda: self.native
        self.job = {"id": REQUEST, "kind": "diagnostic", "state": "dispatching", "dispatchId": DISPATCH,
                    "executor": {"mode": "operator"}, "source": {"type": "coding", "ref": json.dumps({
                        "schema": MANIFEST, "repository": REPO, "pullRequest": 17, "head": HEAD})}}
        self.queue = self.enterContext(patch("review_bridge.queue_get"))
        self.queue.side_effect = lambda _core, _id, dispatch=None: {"admitted": True} if dispatch else self.job
        self.diff = self.enterContext(patch("review_bridge.public_diff", return_value="public fixture"))

    def test_one_admitted_chat_and_follow_original_turn_only(self):
        started = self.bridge.run("start", REQUEST)
        self.assertEqual(started["threadId"], "native-chat")
        self.assertEqual(started["state"], "inProgress")
        self.assertEqual(self.queue.call_count, 3)
        params = dict(self.native.calls)
        self.assertEqual(params["thread/start"]["environments"], [])
        self.assertEqual(params["thread/start"]["config"]["mcp_servers"], {"owner": {"enabled": False}})
        self.assertFalse(params["thread/start"]["config"]["skills"]["config"][0]["enabled"])
        self.assertEqual(params["turn/start"]["disabledPluginIds"], ["gmail"])
        self.assertIn("public fixture", params["turn/start"]["input"][0]["text"])
        self.native.turns[0].update(status="completed", items=[{"type": "agentMessage", "text": "public review"}])
        self.native.turns.append({"id": "later-turn", "status": "completed", "items": [
            {"type": "agentMessage", "text": "private conversation"}]})
        status = self.bridge.run("status", REQUEST)
        self.assertEqual(status["review"], "public review")
        self.assertEqual(self.bridge.run("start", REQUEST), status)
        self.assertEqual([method for method, _ in self.native.calls].count("thread/start"), 1)
        self.assertEqual([method for method, _ in self.native.calls].count("turn/start"), 1)

    def test_closed_admission_or_wrong_profile_never_starts_a_model(self):
        self.queue.return_value = {"admitted": False}
        self.queue.side_effect = [self.job, self.queue.return_value]
        with self.assertRaisesRegex(Unavailable, "did not admit"):
            self.bridge.run("start", REQUEST)
        self.assertEqual(self.native.calls, [])
        self.queue.side_effect = [self.job, {"admitted": True}]
        self.native.profile = ":read-only"
        with self.assertRaisesRegex(Unavailable, "permission profile"):
            self.bridge.run("start", REQUEST)
        self.assertNotIn("turn/start", dict(self.native.calls))

    def test_lost_turn_acknowledgement_binds_the_original_turn(self):
        self.native.lose_turn_ack = True
        with self.assertRaises(TimeoutError):
            self.bridge.run("start", REQUEST)
        original = self.native.turns.pop()
        self.native.turns.append({"id": "later-turn", "status": "completed", "items": [
            {"type": "userMessage", "content": [{"type": "text", "text": "another conversation"}]},
            {"type": "agentMessage", "text": "private response"}]})
        self.assertNotIn("review", self.bridge.run("status", REQUEST))
        self.native.turns.insert(0, original)
        status = self.bridge.run("status", REQUEST)
        self.assertEqual(status["turnId"], "original-turn")
        record = json.loads((Path(self.state) / f"{REQUEST}.json").read_text())
        self.assertEqual(record["turnId"], "original-turn")
        self.bridge.run("start", REQUEST)
        self.assertEqual([method for method, _ in self.native.calls].count("turn/start"), 1)

    def test_public_diff_refuses_private_head_or_head_change(self):
        public = {"base": {"repo": {"full_name": REPO, "visibility": "public"}},
                  "head": {"sha": HEAD, "repo": {"visibility": "public"}}}
        private = copy.deepcopy(public)
        private["head"]["repo"]["visibility"] = "internal"
        moved = copy.deepcopy(public)
        moved["head"]["sha"] = "b" * 40
        with patch("review_bridge.subprocess.check_output", return_value=json.dumps(private).encode()) as github:
            with self.assertRaisesRegex(Unavailable, "approved head"):
                public_diff(REPO, 17, HEAD)
            self.assertEqual(github.call_count, 1)
        with patch("review_bridge.subprocess.check_output", side_effect=[json.dumps(public).encode(),
                                                                        b"fixture patch", json.dumps(moved).encode()]):
            with self.assertRaisesRegex(Unavailable, "approved head"):
                public_diff(REPO, 17, HEAD)


if __name__ == "__main__":
    unittest.main()
