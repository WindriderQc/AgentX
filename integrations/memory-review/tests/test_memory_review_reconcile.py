"""Synthetic SQLite fixtures only. No native sessions, network or inference."""

import io
import json
import os
import sqlite3
import sys
import tempfile
import time
import unittest
import uuid
from contextlib import redirect_stdout
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from memory_review import reconcile, schema
from memory_review.client import AgentXRejected
from memory_review.collectors import hermes_dm
from memory_review.watermarks import WatermarkStore

OWNER = "123456789"
SOURCE = dict(id="private", source="telegram", created_source="telegram",
              user_id=OWNER, chat_id=OWNER, chat_type="dm", thread_id=None,
              session_key="agent:main:telegram:dm:" + OWNER, parent_session_id=None,
              profile_name="default", transport_profile=None, archived=0, hidden=0,
              origin_json=json.dumps(dict(platform="telegram", chat_type="dm",
                                          user_id=OWNER, chat_id=OWNER)))
TURN = dict(session_id="private", role="user", tool_call_id=None, tool_calls=None, tool_name=None,
            active=1, compacted=0, observed=0, _compressed_summary=0, display_kind=None,
            platform_message_id="37", display_metadata=None, timestamp=0,
            content="Remember that I prefer a compact agenda.")


class Database(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.path = self.root / "state.db"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.path.chmod(0o600)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.executescript(f"""
            CREATE TABLE schema_version(version INTEGER);
            INSERT INTO schema_version VALUES (35);
            CREATE TABLE sessions ({','.join(SOURCE)});
            CREATE TABLE messages (id INTEGER PRIMARY KEY, {','.join(TURN)});
        """)
        self.session()
        self.store = WatermarkStore("hermes", self.root)
        self.env = patch.dict(os.environ, {"AGENTX_MEMORY_REVIEW_STATE_DIR": str(self.root),
                                          "AGENTX_MEMORY_REVIEW_OWNER_IDS": OWNER,
                                          "AGENTX_LLM_MEMORY_REVIEW_TOKEN": "fake"})
        self.env.start()
        self.addCleanup(self.env.stop)

    def session(self, **changes):
        fields = dict(SOURCE, **changes)
        self.db.execute("INSERT INTO sessions VALUES (" + ",".join("?" * len(fields)) + ")",
                        list(fields.values()))
        self.db.commit()

    def turn(self, **changes):
        fields = {**TURN, "timestamp": time.time(), **changes}
        stamp = uuid.uuid5(uuid.NAMESPACE_URL,
                           json.dumps(["telegram", None, None, OWNER, None, fields["platform_message_id"]]))
        if "display_metadata" not in changes:
            fields["display_metadata"] = json.dumps({"gateway_input_owner": str(stamp)})
        self.db.execute("INSERT INTO messages VALUES (NULL," + ",".join("?" * len(fields)) + ")",
                        list(fields.values()))
        self.db.commit()

    def read(self):
        return hermes_dm.collect(self.path, OWNER, self.store)


class OwnerOnly(Database):
    def test_proves_dm_before_read_and_sanitizes_with_independent_watermark(self):
        self.turn()
        self.turn(content="Remember that my password is correct-horse-battery-staple.")
        self.turn(content="\x00json:[]")
        self.turn(content="a" * (schema.OBSERVATION_TEXT_MAX + 1))
        result = self.read()
        self.assertEqual(len(result.observations), 1, result.rejectionCounts)
        obs = result.observations[0].to_payload()
        self.assertEqual(obs["runtime"], "external")
        self.assertEqual(obs["trust"], "explicit_memory_request")
        self.assertNotIn(OWNER, json.dumps(obs))
        self.assertNotIn("private", obs["sessionId"])
        self.assertFalse(self.store.path.exists())
        self.store.commit(result.stagedWatermarks)
        self.assertEqual(self.read().observations, [])
        self.assertEqual(self.db.execute("SELECT count(*) FROM messages").fetchone(), (4,))

    def test_refuses_cross_profile_sender_channel_and_automated_turns(self):
        origin = json.loads(SOURCE["origin_json"])
        for i, changes in enumerate((
            {"source": "api"}, {"created_source": "cron"}, {"user_id": "other"}, {"chat_id": "-1"},
            {"chat_type": "group"}, {"session_key": "other"}, {"thread_id": "7"}, {"hidden": 1},
            {"archived": 1}, {"parent_session_id": "delegate"}, {"profile_name": "other"},
            {"transport_profile": "other"}, {"origin_json": "{"},
            {"origin_json": json.dumps(dict(origin, shared_session=True))},
            {"origin_json": json.dumps(dict(origin, user_id="other"))},
            {"origin_json": json.dumps(dict(origin, profile="other"))},
        )):
            self.session(id=f"s{i}", **changes)
            self.turn(session_id=f"s{i}")
        for changes in (dict(role="assistant"), dict(role="tool"), dict(tool_name="read"),
                        dict(active=0), dict(observed=1), dict(compacted=1), dict(_compressed_summary=1),
                        dict(display_kind="hidden"), dict(display_metadata=None),
                        dict(display_metadata='{"gateway_input_owner":"wrong"}'),
                        dict(platform_message_id="command"), dict(timestamp=1)):
            self.turn(**changes)
        self.assertFalse(self.read().observations)

    def test_unknown_owner_schema_or_symlink_never_fall_back(self):
        for owner in ("", OWNER + ",2", "-5"):
            with self.assertRaises(ValueError):
                hermes_dm.collect(self.path, owner, self.store)
        link = self.root / "link"
        link.symlink_to(self.path)
        with self.assertRaises(ValueError):
            hermes_dm.collect(link, OWNER, self.store)
        self.db.execute("UPDATE schema_version SET version=36")
        self.db.commit()
        with self.assertRaises(ValueError):
            self.read()

    def test_collect_limit_resumes_after_last_handled_event(self):
        self.turn()
        self.turn(platform_message_id="38", content="Remember that I use paper folders.")
        with patch.object(schema, "MAX_OBSERVATIONS_PER_COLLECTOR", 1):
            self.store.commit(self.read().stagedWatermarks)
            self.assertIn("paper folders", self.read().observations[0].text)


class Reconciliation(Database):
    def setUp(self):
        super().setUp()
        self.args = SimpleNamespace(model="synthetic", check=False, hermes_dm_db=self.path,
                                    max_tokens=10, inference_timeout=1, agentx_url="http://invalid")
        self.client = reconcile.ShadowClient()
        self.client._call = self.route
        self.key = "memory-review-" + datetime.now(timezone.utc).strftime("%Y%m%d")
        self.run = dict(runKey=self.key, runId=self.key, mode="shadow", status="collecting",
                        collectors=[dict(runtime="codex"), dict(runtime="claude-code")],
                        summary={}, candidates=[])
        self.automation = False
        self.submitted = []
        self.posts = []
        self.reject_batch = False

    def route(self, method, path, payload=None):
        if path == "/config":
            return dict(automationMode="safe" if self.automation else "off",
                        safeAutomationEnabled=self.automation)
        if method == "POST":
            self.posts.append(path)
        path = path.removeprefix("/runs/" + self.key)
        if not path:
            return self.run
        if path == "/observations":
            self.run["collectors"].append(payload["collector"])
            self.submitted = payload["observations"]
            return dict(runId=self.key, accepted=len(self.submitted), duplicates=0,
                        rejected=[{}] if self.reject_batch else [])
        if path == "/finalize":
            if self.submitted:
                self.run["status"] = "synthesizing"
            else:
                self.run.update(status="completed", summary=dict(noEligibleObservations=True, modelCalled=False))
            return self.run
        if path == "/synthesis-input":
            return dict(runId=self.key, observations=self.submitted)
        if path == "/candidates":
            self.run.update(status="ready_for_review", summary=dict(automation=dict(safeWritesEnabled=False)),
                            candidates=[dict(status="proposed")])
            return dict(runId=self.key, status=self.run["status"], accepted=1, automationFailures=[],
                        automation=dict(safeWritesEnabled=False))
        raise AssertionError(path)

    def invoke(self):
        with redirect_stdout(io.StringIO()):
            return reconcile.reconcile(self.args, self.client)

    def test_empty_synthesis_uses_existing_run_without_model(self):
        with patch.object(reconcile.synthesis, "synthesize") as model:
            self.assertEqual(self.invoke(), 0)
            model.assert_not_called()
        self.assertEqual(self.posts, [f"/runs/{self.key}/observations", f"/runs/{self.key}/finalize"])
        self.assertFalse(self.store.path.exists())

    def test_only_accepted_dm_advances_and_verified_schedule_does_not_apply(self):
        self.turn()
        with patch.object(reconcile.synthesis, "synthesize", return_value=[{}]):
            self.assertEqual(self.invoke(), 0)
        self.assertEqual(len(self.submitted), 1)
        self.assertTrue(self.store.path.exists())
        self.assertEqual([p.split("/")[-1] for p in self.posts], ["observations", "finalize", "candidates"])

    def test_rejection_is_uncertain_and_preserves_input(self):
        self.turn()
        self.reject_batch = True
        self.assertEqual(self.invoke(), 1)
        self.assertFalse(self.store.path.exists())
        self.assertEqual(len(self.posts), 1)

    def test_local_check_does_not_call_core_or_read_a_message(self):
        self.args.check = True
        self.turn()
        with patch.object(self.client, "_call", side_effect=AssertionError), \
                patch.object(hermes_dm, "_verified_stamp", side_effect=AssertionError):
            self.assertEqual(self.invoke(), 0)
        self.assertFalse(self.store.path.exists())

    def test_preflight_refuses_incomplete_mixed_or_replayed_runs_before_any_write(self):
        for change in (dict(status="synthesizing"), dict(mode="review"), dict(runId="different"),
                       dict(collectors=self.run["collectors"][:1]),
                       dict(collectors=self.run["collectors"] + [dict(runtime="external")])):
            with patch.dict(self.run, change):
                self.assertEqual(self.invoke(), 2)
        self.automation = True
        self.assertEqual(self.invoke(), 2)
        self.assertEqual(self.posts, [])

    def test_policy_rechecked_after_synthesis(self):
        self.turn()

        def change_policy(*_, **__):
            self.automation = True
            return [{}]

        with patch.object(reconcile.synthesis, "synthesize", side_effect=change_policy):
            self.assertEqual(self.invoke(), 1)
        self.assertFalse(any(p.endswith("/candidates") for p in self.posts))

    def test_unrelated_external_evidence_never_reaches_model(self):
        self.client.accepted_dm = set()
        for row in (dict(runtime="external", trust="authenticated_owner_statement", text="outside"),
                    dict(runtime="codex", trust="household_member_statement")):
            self.submitted = [row]
            with self.assertRaises(AgentXRejected):
                self.client.synthesis_input(self.key)


if __name__ == "__main__":
    unittest.main()
