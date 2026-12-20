"""Use the real scheduled review helper, native cursor and local evidence receipts."""
import base64
import importlib.util
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location(
    "triage_review", Path(__file__).resolve().parents[2] / "secretary-triage" / "review.py")
helper = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(helper)
from evidence_store import load, save
from secretary_evidence import REVIEW_PAGE_CHARS


class BlankBodyTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        # Keep discovery outside these tests. Only the local fixture is available.
        (self.root / "backfill.lock").touch()
        self.archive = helper.Archive(self.root, lambda command: self.fail(command))

    def issue(self, body, parts=()):
        self.original = self.root / "threads/thread01/original.json"
        save(self.original, {"messages": [{"id": "message1", "body": body, "headers": {},
                                           "internalDate": "1000", "payload": {"parts": parts}}]})
        self.archive.build_thread("thread01", "2026-01-01T00:00:00Z")
        self.page = self.archive.native_next()["page"]
        return {k: self.page[k] for k in ("pageId", "evidenceHash")}

    def test_blank_review_requires_native_record_to_advance(self):
        identity = self.issue("\ufeff \n\t\u00a0")
        result = helper.prepare(self.root, identity)
        self.assertEqual(result["local"], "blank-body")
        self.assertNotIn("source", result)
        self.assertEqual(result["proposed"], [])
        review = result["review"]
        for section in ("actions", "memories", "deliverables", "invoices", "unresolved"):
            self.assertEqual(review[section], [])
        self.assertEqual(self.archive.native_next()["page"], self.page)
        receipt = self.archive.native_record(review)
        self.assertEqual(receipt["pageId"], identity["pageId"])
        self.assertEqual(receipt["coverage"], "complete")
        saved = load(self.root / "page-reviews" / (identity["pageId"] + ".json"))
        self.assertEqual(saved["reviewedBy"], "secretary-triage:blank-body")
        self.assertEqual(self.archive.native_next()["outcome"], "empty")
        with self.assertRaises(ValueError):
            helper.prepare(self.root, identity)

    def test_empty_body_does_not_dispose_of_unavailable_attachment(self):
        identity = self.issue("", [{"filename": "unavailable.pdf", "body": {}}])
        answer = helper.prepare(self.root, identity)
        receipt = self.archive.native_record(answer["review"])
        self.assertEqual(receipt["coverage"], "partial")
        page = self.archive.native_next()["page"]
        self.assertEqual(page["kind"], "attachment")
        self.assertIn("source", helper.prepare(self.root, page))

    def test_blank_first_page_preserves_the_next_page_for_inference(self):
        identity = self.issue(" " * REVIEW_PAGE_CHARS + "Next page still needs review.")
        receipt = self.archive.native_record(helper.prepare(self.root, identity)["review"])
        self.assertEqual(receipt["coverage"], "partial")
        page = self.archive.native_next()["page"]
        self.assertEqual(page["offset"], REVIEW_PAGE_CHARS)
        self.assertIn("Next page still needs review.", helper.prepare(self.root, page)["source"])

    def test_control_bytes_do_not_count_as_blank_space(self):
        identity = self.issue("\x1d\x85")
        self.assertIn("source", helper.prepare(self.root, identity))

    def test_blank_plain_body_does_not_certify_other_mime_views(self):
        def part(mime, data):
            return {"mimeType": mime, "body": {"data": base64.urlsafe_b64encode(data).decode()}}

        identity = self.issue("", [part("text/plain", b" "), part("text/html", b"<p>Other content</p>")])
        answer = helper.prepare(self.root, identity)
        self.assertTrue(answer["review"]["unresolved"])
        self.assertEqual(self.archive.native_record(answer["review"])["coverage"], "partial")

    def test_no_fabricated_blank_review_or_dismissal_of_pending_work(self):
        identity = self.issue(" ")
        for extra in ({"raw": {}}, {"pageId": "a" * 64}, {"evidenceHash": "b" * 64}):
            with self.assertRaises(ValueError):
                helper.prepare(self.root, {**identity, **extra})
        save(self.root / "review-attempts/unsettled/attempt.json", {"phase": "dispatching"})
        with self.assertRaises(ValueError):
            helper.prepare(self.root, identity)
        self.assertFalse((self.root / "page-reviews").exists())

    def test_a_corrupt_issued_copy_cannot_hide_nonblank_source_text(self):
        identity = self.issue("Important evidence")
        self.page["externalUntrustedContent"] = ""
        save(self.root / "native-worker.json", {"issued": self.page})
        with self.assertRaises(ValueError):
            helper.prepare(self.root, identity)
        self.assertFalse((self.root / "page-reviews").exists())
