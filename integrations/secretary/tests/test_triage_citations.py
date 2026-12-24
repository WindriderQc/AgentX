"""Scheduled review can preserve cited evidence without accepting invented text."""
import importlib.util
from pathlib import Path
import tempfile
import time
import unittest

SPEC = importlib.util.spec_from_file_location(
    "triage_review", Path(__file__).resolve().parents[2] / "secretary-triage" / "review.py")
helper = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(helper)
from evidence_store import load, save


class CitationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "backfill.lock").touch()
        self.archive = helper.Archive(self.root, lambda command: self.fail(command))
        self.quote = "Please confirm the meeting."
        save(self.root / "threads/thread01/original.json", {"messages": [{
            "id": "message1", "body": self.quote, "labelIds": ["INBOX"],
            "headers": {"from": "sender@example.test"}, "internalDate": str(int(time.time() * 1000))}]})
        self.archive.build_thread("thread01", "2026-01-01T00:00:00Z")
        page = self.archive.native_next()["page"]
        self.identity = {k: page[k] for k in ("pageId", "evidenceHash")}
        self.raw = dict(summary="Meeting request.", actions=[], memories=[], deliverables=[], invoices=[], unresolved=[])

    def test_unquoted_findings_leave_a_partial_receipt_and_keep_the_literal_ones(self):
        valid = dict(text="Meeting request", excerpt=self.quote, status="current")
        invalid = dict(text="REJECTED title", excerpt="REJECTED quotation", status="current")
        self.raw["memories"] = [dict(invalid, date="REJECTED date"), dict(valid, date="unknown")]
        self.raw["deliverables"] = [valid, invalid]
        result = helper.prepare(self.root, {**self.identity, "raw": self.raw})
        self.assertEqual(result["proposed"], [])
        receipt = self.archive.native_record(result["review"])
        self.assertTrue(receipt["saved"])
        self.assertEqual(receipt["coverage"], "partial")
        self.assertEqual(receipt["pageId"], self.identity["pageId"])
        stored = load(self.root / "reviews/thread01.json")
        self.assertEqual(stored["coverage"], "partial")
        page = load(self.root / "page-reviews" / (receipt["pageId"] + ".json"))
        for review in (result["review"], page, stored):
            self.assertTrue(review["unresolved"])
            self.assertNotIn("REJECTED", str(review))
            for section in ("memories", "deliverables"):
                self.assertEqual([row["excerpt"] for row in review[section]], [self.quote])
        self.assertEqual(self.archive.native_next()["outcome"], "empty")

    def test_fabricated_proposal_is_still_rejected(self):
        action = dict(text="Confirm meeting", excerpt=self.quote, status="current", owner="recipient",
                      due="unknown", propose=True)
        self.raw["actions"] = [dict(action, text="Unrelated", excerpt="Missing passage", propose=False), action]
        result = helper.prepare(self.root, {**self.identity, "raw": self.raw})
        self.assertEqual(result["proposed"], [0])
        self.assertEqual([item["text"] for item in result["review"]["actions"]], ["Confirm meeting"])
        action["excerpt"] = "Please confirm the invented meeting."
        with self.assertRaises(ValueError):
            helper.prepare(self.root, {**self.identity, "raw": self.raw})
        self.assertEqual(self.archive.native_next()["page"]["pageId"], self.identity["pageId"])
