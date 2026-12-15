from collections import Counter
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from evidence_store import load, save
import recall_index
from secretary_evidence import Archive
from value_lanes import LANES_NAME

OWNER = "Owner Example <owner@example.test>"
RECEIPT = {"authority": "agentx.core", "indexed": 0, "unchanged": 0, "refusedForgotten": 0, "metadataUpdated": 0}


class Response:
    def __init__(self, body):
        self.body = body
    def __enter__(self):
        return self
    def __exit__(self, *_):
        return False
    def read(self):
        return json.dumps(self.body).encode()


class Core:
    """Fake Core: records each request; busy reasons are consumed first."""

    def __init__(self, busy=(), lose=False):
        self.requests, self.busy_reasons, self.lose = [], list(busy), lose

    def busy(self):
        return self.busy_reasons.pop(0) if self.busy_reasons else None

    def opener(self, request, timeout):
        body = json.loads(request.data)
        self.requests.append((request.full_url.rsplit("/api", 1)[1], body))
        if self.lose and request.full_url.endswith("/documents"):
            raise TimeoutError("lost")
        if request.full_url.endswith("/documents"):
            return Response({"status": "success", "data": {**RECEIPT, "indexed": len(body["documents"])}})
        return Response({"status": "success", "data": {**RECEIPT, "indexed": 2, "removed": 0, "remaining": 0}})


class RecallIndexTests(unittest.TestCase):
    def test_delivery_identity_includes_source_people_and_date_corrections(self):
        doc = {"documentId": "mail:synthetic1", "text": "Same text", "title": "Same title", "people": ["Person A"],
               "occurredAt": "2020-01-01T00:00:00Z", "source": {"sourceSha256": "a" * 64}}
        expected = recall_index.digest(doc)
        for change in ({"people": ["Person B"]}, {"occurredAt": "2021-01-01T00:00:00Z"},
                       {"source": {"sourceSha256": "b" * 64}}):
            self.assertNotEqual(recall_index.digest({**doc, **change}), expected)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "archive"
        plan = [("t1", "m1", ["SENT"], "person", {"from": OWNER, "to": "Friend <friend@example.test>", "subject": "Synthetic canoe"}, "Synthetic plan for the lake"),
                ("t2", "m2", ["INBOX"], "important", {"from": "School <office@school.example>", "to": OWNER, "subject": "Synthetic report"}, "Synthetic report card attached"),
                ("t3", "m3", ["INBOX"], "bulk", {"from": "Store <deals@store.example>", "to": OWNER, "subject": "Sale"}, "Synthetic sale")]
        lanes = {}
        for tid, mid, labels, lane, headers, body in plan:
            message = {"id": mid, "internalDate": "1469016000000", "headers": headers, "attachments": []}
            if mid == "m2":
                text = self.root / "files" / "report.txt"
                text.parent.mkdir(parents=True, exist_ok=True)
                text.write_text("Synthetic grades:\x00 excellent in mathematics", encoding="utf-8")
                message["attachments"] = [{"filename": "report.pdf", "sha256": "c" * 64, "textPath": "files/report.txt"},
                                          {"filename": "photo.jpg", "sha256": "d" * 64}]
            save(self.root / "threads" / tid / "manifest.json", {"threadId": tid, "evidenceHash": "a" * 64, "messages": [message]})
            save(self.root / "threads" / tid / "original.json", {"thread": {"messages": [{"id": mid, "labelIds": labels, "body": body}]}})
            raw = self.root / "raw" / f"{mid}.eml"
            raw.parent.mkdir(exist_ok=True)
            raw.write_bytes(b"Synthetic source")
            save(self.root / "raw-receipts" / f"{mid}.json", {"sha256": mid[-1] * 64, "bytes": 16, "path": f"raw/{mid}.eml"})
            lanes[mid] = {"threadId": tid, "lane": lane, "reason": "synthetic"}
        save(self.root / LANES_NAME, {"messages": lanes})
        self.archive = Archive(self.root, run=lambda _: (_ for _ in ()).throw(RuntimeError("off")))
        self.state = Path(self.temp.name) / "recall-state.json"

    def test_bodies_and_read_attachments_of_kept_mail_with_provenance(self):
        counts = Counter()
        docs = list(recall_index.documents(self.archive, counts))
        self.assertEqual([d["documentId"] for d in docs], ["mail:m1", "mail:m2", f"file:{'c' * 32}_m2"])
        sent = docs[0]
        self.assertEqual((sent["kind"], sent["title"], sent["people"], sent["occurredAt"]),
                         ("mail", "Synthetic canoe", ["Friend"], "2016-07-20T12:00:00Z"))
        self.assertEqual(sent["source"], {"messageId": "m1", "threadId": "t1", "sourceSha256": "1" * 64})
        self.assertEqual(docs[2]["source"]["filename"], "report.pdf")
        self.assertNotIn("\x00", docs[2]["text"])  # Core refuses NUL characters
        self.assertEqual(recall_index.clean("Bravo \U0001F389 et\x00 merci"), "Bravo \U0001F389 et merci")
        self.assertEqual((counts["messagesNotPersonOrImportant"], counts["attachmentsWithoutReadText"]), (1, 1))

    def test_run_pauses_for_core_then_indexes_once_and_syncs(self):
        core, slept = Core(busy=["benchmark running"]), []
        state = recall_index.run(self.archive, "http://core.test", self.state, client=core, opener=core.opener, sleep=slept.append)
        self.assertEqual((state["phase"], slept), ("done", [60]))
        paths = [path for path, _ in core.requests]
        self.assertEqual(paths, ["/secretary/recall/documents", "/secretary/recall/sync"])
        self.assertEqual(len(core.requests[0][1]["documents"]), 3)
        again = Core()
        recall_index.run(self.archive, "http://core.test", self.state, client=again, opener=again.opener)
        self.assertEqual([path for path, _ in again.requests], ["/secretary/recall/sync"])

    def test_a_lost_answer_retains_the_request_and_rejects_blind_replay(self):
        lost = Core(lose=True)
        with self.assertRaises(RuntimeError):
            recall_index.run(self.archive, "http://core.test", self.state, client=lost, opener=lost.opener)
        pending = load(self.state)
        self.assertEqual(pending["phase"], "unconfirmed")
        self.assertEqual(pending["delivered"], {})
        self.assertEqual(pending["request"]["path"], recall_index.DOCUMENTS)
        self.assertEqual(pending["batch"], [doc["documentId"] for doc in lost.requests[0][1]["documents"]])
        self.assertEqual(recall_index.plan(self.archive, self.state)["phase"], "unconfirmed")
        retry = Core()
        with self.assertRaisesRegex(RuntimeError, "reconciliation"):
            recall_index.run(self.archive, "http://core.test", self.state, client=retry, opener=retry.opener)
        self.assertEqual(retry.requests, [])
        self.assertEqual(load(self.state), pending)

    def test_strict_mail_pages_resume_inside_a_message_and_plan_is_read_only(self):
        core = Core()
        for index, expected in enumerate(("mail:m1", "mail:m2", f"file:{'c' * 32}_m2")):
            before = self.state.read_bytes() if self.state.exists() else None
            before_files = set(self.state.parent.rglob("*"))
            output = io.StringIO()
            with contextlib.redirect_stdout(output), patch.object(recall_index, "post", side_effect=AssertionError):
                result = recall_index.main(["--root", str(self.root), "--state", str(self.state),
                                            "--max-documents", "1", "--plan", "--skip-sync"])
            self.assertEqual(result, 0)
            self.assertEqual(set(self.state.parent.rglob("*")), before_files)
            self.assertEqual(self.state.read_bytes() if self.state.exists() else None, before)
            planned = json.loads(output.getvalue())
            self.assertEqual((planned["pending"], planned["hasMore"]), (1, index < 2))
            self.assertNotIn("Synthetic", output.getvalue())
            state = recall_index.run(self.archive, "http://core.test", self.state, maximum=1,
                                     skip_sync=True, opener=core.opener)
            self.assertEqual(state["phase"], "partial" if index < 2 else "done")
            self.assertEqual(state["counts"], planned["counts"])
            self.assertEqual(state["hasMore"], planned["hasMore"])
            self.assertEqual(len(core.requests), index + 1)
            self.assertEqual([doc["documentId"] for doc in core.requests[-1][1]["documents"]], [expected])
        self.assertEqual(recall_index.plan(self.archive, self.state)["pending"], 0)
        self.assertEqual(recall_index.run(self.archive, "http://core.test", self.state, skip_sync=True,
                                          opener=core.opener)["phase"], "done")
        self.assertEqual(len(core.requests), 3)
        for bad in (0, -1, True):
            with self.assertRaises(ValueError):
                recall_index.plan(self.archive, self.state, maximum=bad)

    def test_snapshot_lanes_and_exact_subset_keep_correspondents_and_avoid_duplicate_documents(self):
        rows = list(recall_index.messages(self.archive))
        rows.append(rows[1])
        selected = dict(rows=rows, lanes={"m2": "important"}, message_ids={"m2"})
        core = Core()
        with patch.object(recall_index, "messages", side_effect=AssertionError), \
                patch.object(recall_index, "lanes_of", side_effect=AssertionError):
            self.assertEqual(recall_index.plan(self.archive, self.state, rows=rows, lanes={},
                                               message_ids=set())["pending"], 0)
            self.assertEqual(recall_index.plan(self.archive, self.state, **selected)["pending"], 2)
            state = recall_index.run(self.archive, "http://core.test", self.state, skip_sync=True,
                                     opener=core.opener, **selected)
        self.assertEqual(state["counts"]["duplicates"], 2)
        docs = core.requests[0][1]["documents"]
        self.assertEqual([doc["kind"] for doc in docs], ["mail", "file"])
        self.assertEqual(docs[0]["people"], ["School"])  # owner detected from the unselected sent message
        self.assertEqual(state["phase"], "done")

    def test_missing_lane_and_absent_source_are_distinct_from_bulk_or_completed_work(self):
        empty = recall_index.plan(self.archive, self.state, lanes={})
        self.assertEqual((empty["pending"], empty["counts"]["messagesWithoutLane"], empty["phase"]), (0, 3, "partial"))
        (self.root / "raw-receipts/m2.json").unlink()
        core = Core()
        state = recall_index.run(self.archive, "http://core.test", self.state, lanes={"m2": "important", "m3": "bulk"},
                                 message_ids={"m1", "m2", "m3", "missing"}, skip_sync=True, opener=core.opener)
        self.assertEqual(core.requests, [])
        self.assertEqual(state["phase"], "partial")
        for k in ("messagesWithoutLane", "messagesNotPersonOrImportant", "messagesWithoutPreservedOriginal", "messagesNotInArchive"):
            self.assertEqual(state["counts"][k], 1)

    def test_receipts_must_balance_and_a_forgotten_record_is_terminal_but_not_indexed(self):
        for malformed in ({}, {"indexed": 3}, {**RECEIPT, "indexed": 2}, {**RECEIPT, "indexed": 3, "authority": "foreign"},
                          {**RECEIPT, "indexed": 3, "unchanged": False}, {**RECEIPT, "indexed": 3, "metadataUpdated": 4}):
            with self.subTest(malformed=malformed):
                self.state.unlink(missing_ok=True)
                reply = lambda *_args, **_kw: Response({"status": "success", "data": malformed})
                with self.assertRaisesRegex(RuntimeError, "reconciliation"):
                    recall_index.run(self.archive, "http://core.test", self.state, opener=reply)
                self.assertEqual(load(self.state)["delivered"], {})
                self.assertEqual(load(self.state)["phase"], "unconfirmed")
        self.state.unlink()
        counts = {**RECEIPT, "indexed": 1, "metadataUpdated": 1, "unchanged": 1, "refusedForgotten": 1}
        state = recall_index.run(self.archive, "http://core.test", self.state, skip_sync=True,
                                 opener=lambda *_args, **_kw: Response({"status": "success", "data": counts}))
        self.assertEqual((state["totals"]["indexed"], state["totals"]["refusedForgotten"]), (1, 1))
        self.assertEqual(recall_index.plan(self.archive, self.state)["pending"], 0)

    def test_interrupted_transport_cannot_restart_even_if_no_exception_receipt_was_saved(self):
        def crash(*args, **kwargs):
            self.assertEqual(load(self.state)["phase"], "sending")
            raise KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt):
            recall_index.run(self.archive, "http://core.test", self.state, opener=crash)
        with self.assertRaisesRegex(RuntimeError, "reconciliation"):
            recall_index.run(self.archive, "http://core.test", self.state, opener=crash)

    def test_nonblocking_writer_lock_survives_state_replacement_and_is_released_after_delivery(self):
        core = Core()
        def concurrent(request, timeout):
            self.assertEqual(load(self.state)["phase"], "sending")
            with self.assertRaisesRegex(RuntimeError, "already using this state"):
                recall_index.run(self.archive, "http://core.test", self.state, opener=core.opener)
            return core.opener(request, timeout)
        recall_index.run(self.archive, "http://core.test", self.state, opener=concurrent)
        self.assertEqual(len(core.requests), 2)
        recall_index.run(self.archive, "http://core.test", self.state, opener=core.opener, skip_sync=True)
        self.assertFalse(recall_index.uncertain(recall_index.read_state(self.state)))
        self.assertEqual(len(core.requests), 2)

    def test_a_pending_legacy_batch_cannot_be_bypassed_by_refreshing_the_selection(self):
        state = recall_index.read_state(self.state)
        state.update(phase="indexing", batch=["mail:m1"])
        save(self.state, state)
        core = Core()
        self.assertTrue(recall_index.uncertain(state))
        with self.assertRaisesRegex(RuntimeError, "reconciliation"):
            recall_index.run(self.archive, "http://core.test", self.state, opener=core.opener, message_ids={"m2"})
        self.assertEqual(core.requests, [])
        self.assertEqual(load(self.state), state)

    def test_only_confirmed_batches_survive_an_interruption_during_the_next_batch(self):
        core = Core()
        def lose_second(request, timeout):
            core.lose = bool(core.requests)
            return core.opener(request, timeout)
        with patch.object(recall_index, "MAX_BATCH_DOCUMENTS", 1), self.assertRaisesRegex(RuntimeError, "reconciliation"):
            recall_index.run(self.archive, "http://core.test", self.state, opener=lose_second)
        saved = load(self.state)
        self.assertEqual(list(saved["delivered"]), ["mail:m1"])
        self.assertEqual(saved["batch"], ["mail:m2"])
        self.assertEqual(len(core.requests), 2)

    def test_sync_requires_a_complete_receipt_and_does_not_lose_the_previous_delivery(self):
        core = Core()
        recall_index.run(self.archive, "http://core.test", self.state, opener=core.opener, skip_sync=True)
        settled = load(self.state)
        for data in ({}, {**RECEIPT, "removed": 0}, {**RECEIPT, "remaining": 0},
                     {**RECEIPT, "remaining": True, "removed": 0}, {**RECEIPT, "remaining": 2, "removed": 0}):
            with self.subTest(data=data):
                save(self.state, settled)
                with self.assertRaisesRegex(RuntimeError, "reconciliation"):
                    recall_index.run(self.archive, "http://core.test", self.state,
                                     opener=lambda *_a, **_kw: Response({"status": "success", "data": data}))
                state = load(self.state)
                self.assertEqual(state["request"]["path"], recall_index.SYNC)
                self.assertEqual(state["delivered"], settled["delivered"])

    def test_every_sync_page_waits_for_admission_and_checks_for_stop(self):
        core = Core(busy=[None, "maintenance", None, "drain", None])
        calls, sleeps = [], []
        def reply(request, timeout):
            response = core.opener(request, timeout)
            if len(core.requests) == 2:
                response.body["data"].update(indexed=200, remaining=2)
            return response
        state = recall_index.run(self.archive, "http://core.test", self.state, client=core, opener=reply,
                                 sleep=sleeps.append, before_send=lambda path, body: calls.append((path, body)))
        self.assertEqual(sleeps, [60, 60])
        self.assertEqual(calls, [("/api" + path, body) for path, body in core.requests])
        self.assertEqual(state["totals"]["syncIndexed"], 202)
        state = recall_index.run(self.archive, "http://core.test", self.state, client=core, opener=reply, stop=lambda: True)
        self.assertEqual(state["phase"], "stopped")
        self.assertEqual(len(core.requests), 3)
        def refuse(path, body):
            raise RuntimeError("No longer admitted")
        with self.assertRaisesRegex(RuntimeError, "No longer admitted"):
            recall_index.run(self.archive, "http://core.test", self.state, client=core, opener=reply, before_send=refuse)
        self.assertEqual(len(core.requests), 3)
        self.assertEqual(load(self.state)["phase"], "stopped")

    def test_sync_that_does_not_advance_reports_partial_instead_of_spinning(self):
        replies = iter([Response({"status": "success", "data": {**RECEIPT, "indexed": 200, "removed": 0, "remaining": 7}})
                        for _ in range(2)])
        state = recall_index.run(self.archive, "http://core.test", self.state, message_ids=set(),
                                 opener=lambda *_a, **_kw: next(replies))
        self.assertEqual(state["phase"], "partial")
        self.assertEqual(state["counts"]["syncRemaining"], 7)
        self.assertFalse(recall_index.uncertain(state))

    def test_batches_respect_document_and_size_bounds(self):
        docs = [{"text": "x" * 600_000} for _ in range(5)] + [{"text": "y"} for _ in range(30)]
        sizes = [len(b) for b in recall_index.batches(docs)]
        self.assertTrue(all(sum(len(d["text"]) for d in b) <= recall_index.MAX_BATCH_CHARS or len(b) == 1 for b in recall_index.batches(docs)))
        self.assertTrue(max(sizes) <= recall_index.MAX_BATCH_DOCUMENTS)


if __name__ == "__main__":
    unittest.main()
