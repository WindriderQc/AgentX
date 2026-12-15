import contextlib
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from evidence_store import load, save
from mail_catchup import CoreClient
import recall_refresh as refresh
from secretary_evidence import Archive
from value_lanes import LANES_NAME

START = "2026-02-10T00:00:00-05:00"
END = "2026-02-11T00:00:00-05:00"
QUEUE, DISPATCH = "a" * 36, "b" * 36


class Core:
    def __init__(self):
        self.sent = []
        self.client = CoreClient("http://core.test", opener=self.open, queue_scope=(QUEUE, DISPATCH))
        self.admitted = True
        self.released = True

    def open(self, request, timeout):
        uri = request.full_url
        if uri.endswith("/runtime-coordination/active"):
            reply = {"ok": True, "data": {}}
        elif uri.endswith(f"/{QUEUE}/operator-release?dispatchId={DISPATCH}"):
            reply = {"ok": True, "data": {"contract": "agentx.operator-release/v1",
                     "authority": "core.runtime-coordination", "queueRequestId": QUEUE,
                     "dispatchId": DISPATCH, "runtimeReleased": self.released}}
        elif uri.endswith(f"/{QUEUE}/assert-dispatch"):
            assert json.loads(request.data) == {"dispatchId": DISPATCH}
            reply = {"ok": True, "data": {"admitted": self.admitted, "id": QUEUE, "dispatchId": DISPATCH}}
        elif uri.endswith("/recall/documents"):
            docs = json.loads(request.data)["documents"]
            self.sent.append([d["documentId"] for d in docs])
            reply = {"status": "success", "data": {"authority": "agentx.core", "indexed": len(docs),
                     "unchanged": 0, "refusedForgotten": 0, "metadataUpdated": 0}}
        else:
            raise AssertionError(uri)
        response = io.BytesIO(json.dumps(reply).encode())
        response.status, response.headers = 200, {}
        return response


class RefreshTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.archive = Archive(self.root, run=lambda *_: self.fail("Unexpected provider read"))
        self.state = self.root / "progress.json"
        self.core = Core()
        self.start = refresh.timestamp(START)
        self.add("old", self.start - 1, ["SENT"], "owner@example.test", "info@friend.test")
        self.add("friend", self.start, ["CATEGORY_PROMOTIONS"], "info@friend.test")
        self.add("news", self.start + 10, ["CATEGORY_PROMOTIONS"])
        self.add("new", self.start + 20)
        self.add("keep", self.start + 30, ["CATEGORY_PROMOTIONS"])
        self.add("outside", refresh.timestamp(END))
        self.labels = self.root / LANES_NAME
        save(self.labels, {"messages": {"keep": {"threadId": "t-keep", "lane": "important", "reason": "institution"}}})

    def add(self, mid, ms, labels=(), sender="new@example.test", to="owner@example.test"):
        tid = "t-" + mid
        row = {"id": mid, "headers": {"from": sender, "to": to, "subject": "Secret subject"},
               "internalDate": str(ms), "attachments": []}
        folder = self.root / "threads" / tid
        save(folder / "manifest.json", {"threadId": tid, "messages": [row]})
        save(folder / "original.json", {"messages": [{"id": mid, "labelIds": labels, "body": "Private " + mid}]})
        raw = self.root / (mid + ".eml")
        raw.write_bytes(b"source")
        save(self.root / "raw-receipts" / (mid + ".json"), {"path": raw.name, "bytes": 6,
             "sha256": hashlib.sha256(raw.read_bytes()).hexdigest()})

    def prepare(self, n=2):
        self.scope, self.coverage = refresh.snapshot(self.archive, START, END)
        return refresh.preview(self.archive, self.state, self.scope, n)

    def apply(self, plan, expected=None):
        return refresh.deliver(self.archive, self.state, self.scope, plan, expected=expected or plan["fingerprint"],
                               client=self.core.client, queue_id=QUEUE, dispatch_id=DISPATCH)

    def test_scope_and_paging(self):
        saved = self.labels.read_bytes()
        plan = self.prepare()
        self.assertEqual(self.coverage["lanes"], {"person": 2, "important": 1, "bulk": 1})
        self.assertEqual(self.coverage["newLabelsInWindow"], 3)
        self.assertFalse(self.state.exists())
        self.assertEqual(self.apply(plan)["phase"], "partial")
        second = self.prepare()
        self.assertEqual(second["selected"], 1)
        self.assertEqual(self.apply(second)["phase"], "done")
        self.assertEqual(self.prepare()["selected"], 0)
        self.assertEqual(self.core.sent, [["mail:keep", "mail:new"], ["mail:friend"]])
        self.assertEqual(saved, self.labels.read_bytes())

    def test_no_provider_or_writes_in_plan(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), patch("recall_refresh.CoreClient", side_effect=AssertionError):
            refresh.main(["--root", str(self.root), "--state", str(self.state), "--since", START,
                          "--until", END, "--plan"])
        self.assertEqual(json.loads(out.getvalue())["plan"]["selected"], 3)
        for word in ["Secret subject", "Private", "friend.test", "t-keep"]:
            self.assertNotIn(word, out.getvalue())
        self.assertFalse(self.state.exists())

    def test_block_on_changed_selection_or_archive(self):
        plan = self.prepare()
        with self.assertRaises(ValueError):
            self.apply(plan, "0" * 64)
        (self.root / "keep.eml").write_bytes(b"tamper")
        with self.assertRaisesRegex(ValueError, "hash mismatch"):
            self.apply(plan)
        self.assertEqual(self.core.sent, [])

    def test_concurrent_state_advance_never_substitutes_the_next_page(self):
        first = self.prepare()
        self.apply(first)
        with self.assertRaisesRegex(ValueError, "batch changed"):
            self.apply(first)
        self.assertEqual(len(self.core.sent), 1)
        self.assertNotIn("mail:friend", load(self.state)["delivered"])

    def test_queue_admission_and_native_release_are_separate(self):
        plan = self.prepare()
        self.core.released = False
        with self.assertRaisesRegex(RuntimeError, "busy"):
            self.apply(plan)
        self.core.released = True
        self.core.admitted = False
        with self.assertRaisesRegex(RuntimeError, "dispatch"):
            self.apply(plan)
        self.assertEqual(self.core.sent, [])
        self.assertEqual(load(self.state)["delivered"], {})

    def test_reject_invalid_window_lane_and_limit(self):
        with self.assertRaisesRegex(ValueError, "offset"):
            refresh.timestamp("2026-03-01")
        with self.assertRaisesRegex(ValueError, "interval"):
            refresh.snapshot(self.archive, END, START)
        for n in [0, True, 21]:
            with self.assertRaisesRegex(ValueError, "limit"):
                self.prepare(n)
        save(self.labels, {"messages": {"keep": {"threadId": "wrong", "lane": "important"}}})
        with self.assertRaisesRegex(ValueError, "classification"):
            self.prepare()


if __name__ == "__main__":
    unittest.main()
