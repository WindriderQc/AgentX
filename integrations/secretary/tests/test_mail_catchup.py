import importlib.util
import io
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest import mock
import urllib.error

HERE = Path(__file__).resolve().parents[1]


def load_module(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


catchup = load_module("mail_catchup")
watchdog = load_module("openclaw_gmail_secretary_watchdog")


def review(summary="Page lue", **sections):
    return {"summary": summary, "actions": [], "memories": [], "deliverables": [], "invoices": [],
            "unresolved": [], **sections}


class FakeClient:
    def __init__(self, replies=None, busy=()):
        self.replies, self.busy_reasons, self.calls = replies, list(busy), []

    def busy(self):
        return self.busy_reasons.pop(0) if self.busy_reasons else None

    def propose(self, proposal):
        if getattr(self, "core_down", False):
            raise catchup.Busy("Core unreachable")
        self.proposed = getattr(self, "proposed", []) + [proposal["key"]]
        return "idea-" + proposal["key"][:6]

    def extract(self, system, prompt, light=False, request_id=None):
        self.calls.append({"prompt": prompt, "light": light, "system": system, "requestId": request_id})
        reply = self.replies(prompt) if callable(self.replies) else review()
        if isinstance(reply, Exception):
            raise reply
        return reply


class FakeLock:
    def touch(self):
        pass


class CatchupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.threads = {}
        self.archive = catchup.Archive(self.root, self.gmail)

    def gmail(self, command):
        return self.threads[next(part for part in command if part in self.threads)]

    def thread(self, tid, body, labels=(), internal=None, scope=None):
        internal = internal or str(int(time.time() * 1000))
        self.threads[tid] = {"thread": {"messages": [{"id": tid + "-m", "body": body, "labelIds": list(labels),
                             "headers": {"subject": "Synthetic " + tid}, "internalDate": internal}]}}
        self.archive.collect_thread(tid)
        if scope:
            file = self.root / f"inventory-{scope}.json"
            inventory = catchup.load(file, {"complete": True, "messages": {}})
            inventory["messages"][tid + "-m"] = {"id": tid + "-m", "threadId": tid}
            catchup.save(file, inventory)

    def run_catchup(self, client, **options):
        options.setdefault("sleep", lambda _: None)
        return catchup.catchup(self.archive, client, FakeLock(), **options)

    def test_lanes_run_in_priority_order_and_record_without_the_agent_cursor(self):
        self.thread("thread-bulk1", "Promo synthetic", labels=["CATEGORY_PROMOTIONS"])
        self.thread("thread-mail1", "Ordinary synthetic mail")
        self.thread("thread-inv1", "Synthetic invoice mail", scope="invoices")
        self.thread("thread-con1", "Named correspondence", scope="contact")
        client = FakeClient()
        status = self.run_catchup(client)
        order = [next(t for t in self.threads if f"Synthetic {t}" in call["prompt"]) for call in client.calls]
        self.assertEqual(order, ["thread-con1", "thread-inv1", "thread-mail1", "thread-bulk1"])
        self.assertEqual([call["light"] for call in client.calls], [False, False, False, True])
        self.assertEqual((status["phase"], status["reviewed"], status["remaining"]), ("done", 4, 0))
        self.assertEqual(self.archive.native_status()["pendingTextPages"], 0)
        self.assertFalse((self.root / "native-worker.json").exists())
        self.assertIn('"namedCorrespondence": true', client.calls[0]["prompt"])

    def test_benchmark_or_maintenance_pauses_the_same_page_then_resumes(self):
        self.thread("thread-mail1", "Ordinary synthetic mail")
        slept = []
        client = FakeClient(busy=["benchmark running", "maintenance"])
        status = self.run_catchup(client, sleep=slept.append)
        self.assertEqual(slept, [catchup.PAUSE_SECONDS, catchup.PAUSE_SECONDS])
        self.assertEqual((status["reviewed"], len(client.calls)), (1, 1))
        self.assertNotIn("paused", catchup.load(self.root / catchup.STATUS_NAME))

    def test_invalid_model_output_stops_before_any_replacement_or_later_page_call(self):
        for index in range(catchup.MAX_CONSECUTIVE_FAILURES + 2):
            self.thread(f"thread-mail{index}", f"Synthetic mail {index}", internal=str(1000 + index))
        client = FakeClient(replies=lambda _: ValueError("Model output is not a JSON object"))
        status = self.run_catchup(client)
        self.assertEqual((status["phase"], status["unresolvedInferenceAttempts"], len(client.calls)), ("uncertain", 1, 1))
        self.assertEqual(len(catchup.load(self.root / catchup.ERRORS_NAME)), 0)
        self.assertEqual(list((self.root / "page-reviews").glob("*.json")) if (self.root / "page-reviews").exists() else [], [])

    def test_timeout_keeps_one_identity_and_blocks_batch_and_native_cursor_replacement(self):
        self.thread("thread-mail1", "Synthetic source with an unknown model outcome")
        client = FakeClient(replies=lambda _: TimeoutError())
        first = self.run_catchup(client)
        self.assertEqual(first["phase"], "uncertain")
        self.thread("thread-mail2", "Another source collected while the prior outcome is unknown")
        second = self.run_catchup(client)
        self.assertEqual(second["unresolvedInferenceAttempts"], 1)
        self.assertEqual(len(client.calls), 1)
        self.assertTrue(client.calls[0]["requestId"].startswith("secretary-review-"))
        self.assertEqual(self.archive.native_next()["outcome"], "uncertain")
        self.assertEqual(self.archive.native_status()["unresolvedInferenceAttempts"], 1)

    def test_retained_truncated_core_response_stops_before_the_next_page(self):
        self.thread("thread-mail1", "First synthetic source")
        self.thread("thread-mail2", "Second synthetic source")
        calls = []

        def opener(request, timeout):
            reply = {"data": {}}
            if request.full_url.endswith("/api/inference/generate"):
                calls.append(json.loads(request.data))
                reply = ({"response": '{"summary":', "done": True, "done_reason": "length", "eval_count": 4096}
                         if len(calls) == 1 else {"response": json.dumps(review()), "done": True})
            response = mock.MagicMock(status=200, headers={})
            response.read.return_value = json.dumps(reply).encode()
            response.__enter__.return_value = response
            return response

        client = catchup.CoreClient("http://core.invalid", opener=opener, max_output_tokens=8192)
        status = self.run_catchup(client)
        self.assertEqual((status["phase"], status["reviewed"], status["failed"], len(calls)),
                         ("validation-error", 0, 1, 1))
        self.assertEqual(status["remaining"], 2)  # neither rejected nor untouched text was reviewed
        self.assertEqual(status["invalidInferenceResults"], 1)
        self.assertEqual(status["unresolvedInferenceAttempts"], 0)
        self.assertEqual(status["validationReason"], "incomplete-model-output")
        self.assertEqual(status["outputLimits"]["requestedMaxOutputTokens"], 8192)
        self.assertEqual(self.archive.native_next()["outcome"], "validation-error")
        self.assertFalse(list((self.root / "page-reviews").glob("*.json")))
        self.assertEqual(self.run_catchup(client)["phase"], "validation-error")
        self.assertEqual(len(calls), 1)

    def test_model_result_is_saved_before_recording_and_reused_after_record_failure(self):
        self.thread("thread-mail1", "Synthetic source with a completed model result")
        client = FakeClient()
        with mock.patch.object(catchup, "record_page", side_effect=OSError("synthetic write failure")):
            self.assertEqual(self.run_catchup(client)["failed"], 1)
        self.assertEqual(self.run_catchup(client)["reviewed"], 1)
        self.assertEqual(len(client.calls), 1)
        self.assertEqual(len(list((self.root / "review-attempts").glob("*/result.json"))), 1)

    def test_known_pre_dispatch_refusal_can_retry_the_same_identity(self):
        self.thread("thread-mail1", "Synthetic source waiting for native admission")
        replies = [catchup.Busy("Native claim", retry_after=0, safe_to_retry=True), review()]
        client = FakeClient(replies=lambda _: replies.pop(0))
        self.assertEqual(self.run_catchup(client)["reviewed"], 1)
        self.assertEqual(len(client.calls), 2)
        self.assertEqual(client.calls[0]["requestId"], client.calls[1]["requestId"])
        self.assertEqual(len(list((self.root / "review-attempts").glob("*/dispatch-*.json"))), 2)

    def test_saved_result_recovers_a_lost_completion_state_without_model_replay(self):
        self.thread("thread-mail1", "Synthetic completed source")
        client = FakeClient()
        with mock.patch.object(catchup, "record_page", side_effect=OSError("synthetic write failure")):
            self.run_catchup(client)
        state_file = next((self.root / "review-attempts").glob("*/attempt.json"))
        value = catchup.load(state_file); value["phase"] = "pending"; catchup.save(state_file, value)
        self.assertEqual(self.run_catchup(client)["reviewed"], 1)
        self.assertEqual(len(client.calls), 1)
        self.assertEqual(catchup.load(state_file)["phase"], "completed")

    def test_changed_analysis_policy_cannot_silently_replace_an_existing_page_attempt(self):
        self.thread("thread-mail1", "Synthetic completed source awaiting record")
        client = FakeClient()
        with mock.patch.object(catchup, "record_page", side_effect=OSError("synthetic write failure")):
            self.run_catchup(client)
        self.assertEqual(self.run_catchup(client, instructions="Different synthetic policy")["phase"], "uncertain")
        self.assertEqual(len(client.calls), 1)

    def test_a_corrupt_result_receipt_never_causes_a_replacement_request(self):
        self.thread("thread-mail1", "Synthetic source with corrupt saved result")
        client = FakeClient()
        with mock.patch.object(catchup, "record_page", side_effect=OSError("synthetic write failure")):
            self.run_catchup(client)
        next((self.root / "review-attempts").glob("*/result.json")).write_text("corrupt")
        self.assertEqual(self.run_catchup(client)["phase"], "uncertain")
        self.assertEqual(len(client.calls), 1)

    def test_old_findings_signal_reconciliation_without_creating_another_owner_action(self):
        self.thread("thread-recent", "Please send the signed form")
        self.thread("thread-old", "Please send the old form", internal="1000")
        action = {"text": "Envoyer le formulaire signé", "status": "current", "owner": "owner", "due": "unknown"}
        client = FakeClient(replies=lambda _: review(actions=[dict(action)]))
        status = self.run_catchup(client)
        proposals = catchup.load(self.root / catchup.PROPOSALS_NAME)
        self.assertEqual((status["proposals"], len(proposals)), (2, 2))
        self.assertEqual(proposals[1]["kind"], "recheck")
        self.assertEqual(proposals[1]["sourceStatus"], "current")
        self.assertEqual((proposals[0]["threadId"], proposals[0]["state"], proposals[0]["due"]), ("thread-recent", "queued", None))
        self.assertEqual((proposals[0]["state"], proposals[0]["ideaId"], len(proposals[0]["key"])), ("queued", "idea-" + proposals[0]["key"][:6], 32))
        self.assertEqual(client.proposed, [p["key"] for p in proposals])
        saved = catchup.load(self.root / "reviews/thread-old.json")["actions"][0]
        self.assertEqual((saved["status"], saved["messageId"]), ("current", "thread-old-m"))

    def test_a_thread_changed_by_collection_is_skipped_without_a_model_call_or_failure(self):
        self.thread("thread-mail1", "Ordinary synthetic mail")
        client = FakeClient()
        original = catchup.pending_pages

        def collected_meanwhile(archive):
            queues = original(archive)
            self.threads["thread-mail1"]["thread"]["messages"].append(
                {"id": "thread-mail1-r", "body": "A new reply", "headers": {}, "internalDate": "2"})
            archive.collect_thread("thread-mail1")
            return queues
        with mock.patch.object(catchup, "pending_pages", collected_meanwhile):
            status = self.run_catchup(client)
        self.assertEqual((status["reviewed"], status["failed"], client.calls), (0, 0, []))
        self.assertEqual(self.archive.native_status()["pendingTextPages"], 2)

    def test_an_unreachable_core_keeps_proposals_pending_until_the_next_run(self):
        self.thread("thread-recent", "Please send the signed form")
        action = {"text": "Envoyer le formulaire", "status": "current", "owner": "owner", "due": "unknown"}
        client = FakeClient(replies=lambda _: review(actions=[dict(action)]))
        client.core_down = True
        self.run_catchup(client)
        self.assertEqual(catchup.load(self.root / catchup.PROPOSALS_NAME)[0]["state"], "pending")
        client.core_down = False
        self.run_catchup(client)
        self.assertEqual(catchup.load(self.root / catchup.PROPOSALS_NAME)[0]["state"], "queued")

    def test_resolved_waiting_and_uncertain_findings_survive_as_recheck_signals_but_drafts_do_not(self):
        page = {"pageId": "p1", "messageId": "aaaaaaaaaaaaaaa1", "threadId": "bbbbbbbbbbbbbbbb",
                "gmailUrl": "https://mail.google.com/mail/#all/bbbbbbbbbbbbbbbb", "internalDate": int(time.time() * 1000)}
        value = review(actions=[{"text": state, "status": state, "owner": "Person A"} for state in ("resolved", "waiting", "uncertain")])
        proposals = catchup.proposals_for(page, value)
        self.assertEqual([p["kind"] for p in proposals], ["recheck"] * 3)
        self.assertEqual([p["sourceStatus"] for p in proposals], ["resolved", "waiting", "uncertain"])
        self.assertTrue(all(p["sourceDate"] and p["owner"] == "Person A" for p in proposals))
        self.assertEqual(catchup.proposals_for({**page, "sourceContext": {"messageDirection": "draft"}}, value), [])

    def test_quoted_pages_cannot_create_new_actions_and_exact_findings_keep_one_identity_across_pages(self):
        page = {"pageId": "p1", "messageId": "aaaaaaaaaaaaaaa1", "threadId": "bbbbbbbbbbbbbbbb",
                "gmailUrl": "https://mail.google.com/mail/#all/bbbbbbbbbbbbbbbb", "internalDate": int(time.time() * 1000)}
        value = review(actions=[{"text": "Bring the papers", "status": "current", "owner": "Person A"}])
        first = catchup.proposals_for(page, value)[0]
        second = catchup.proposals_for({**page, "pageId": "p2"}, value)[0]
        self.assertEqual(first["findingKey"], second["findingKey"])
        self.assertNotEqual(first["key"], second["key"])
        quoted = catchup.proposals_for({**page, "sourceContext": {"segments": [{"relation": "quoted"}]}}, value)
        self.assertEqual(quoted[0]["kind"], "recheck")

    def test_review_normalizes_unknowns_and_cites_the_page_attachment(self):
        page = {"pageId": "p1", "messageId": "m1", "attachment": {"sha256": "a" * 64}}
        raw = review(invoices=[{"supplier": "Synthetic clinic", "grossAmount": "130,00", "insurer": "unknown"}],
                     memories=[{"text": " ", "status": "current"}, {"text": "Fait daté", "status": "bogus"}],
                     unresolved=["scan illisible", ""])
        value = catchup.to_review(page, raw)
        self.assertEqual(value["invoices"][0]["insurer"], None)
        self.assertEqual(value["invoices"][0]["attachmentSha256"], "a" * 64)
        self.assertEqual([m["status"] for m in value["memories"]], ["uncertain"])
        self.assertEqual(value["unresolved"], ["scan illisible"])

    def test_native_cursor_yields_only_to_a_live_pending_catchup_dispatch(self):
        self.thread("thread-mail1", "Synthetic page being reviewed")
        (self.root / "backfill.lock").touch()  # Keep mailbox discovery out of the fixture.
        lock = catchup.Lock(self.root, catchup.LOCK_NAME)
        self.assertTrue(lock.acquire())
        self.addCleanup(lock.release)
        observed = []

        def during_extract(_):
            observed.append(self.archive.native_next())
            old = time.time() - 3600
            catchup.os.utime(lock.file, (old, old))
            observed.append(self.archive.native_next())
            lock.touch()
            return review()

        client = FakeClient(replies=during_extract, busy=["capacity"])
        status = catchup.catchup(self.archive, client, lock, sleep=lambda _: None)
        live, stale = observed
        self.assertEqual((live["outcome"], live.get("catchup")), ("empty", True))
        self.assertNotIn("page", live)
        self.assertEqual(live["progress"]["unresolvedInferenceAttempts"], 1)
        self.assertEqual(stale["outcome"], "uncertain")
        self.assertEqual((status["phase"], status["reviewed"], len(client.calls)), ("done", 1, 1))
        self.assertEqual(len(list((self.root / "review-attempts").glob("*/dispatch-*.json"))), 1)
        self.assertEqual(self.archive.native_status()["unresolvedInferenceAttempts"], 0)

    def test_live_catchup_lock_cannot_hide_an_unconfirmed_dispatch(self):
        self.thread("thread-mail1", "Synthetic page with a lost response")
        lock = catchup.Lock(self.root, catchup.LOCK_NAME)
        self.assertTrue(lock.acquire())
        self.addCleanup(lock.release)
        client = FakeClient(replies=lambda _: TimeoutError())
        self.assertEqual(catchup.catchup(self.archive, client, lock)["phase"], "uncertain")
        step = self.archive.native_next()
        self.assertEqual(step["outcome"], "uncertain")
        self.assertEqual(step["requests"][0]["phase"], "unconfirmed")
        self.assertEqual(step["requests"][0]["requestId"], client.calls[0]["requestId"])
        self.assertEqual(len(client.calls), 1)

    def test_agent_turn_only_collects_while_the_catchup_lock_is_fresh(self):
        self.thread("thread-mail1", "Ordinary synthetic mail")
        for scope in catchup.QUERIES if hasattr(catchup, "QUERIES") else ("invoices", "mailbox"):
            catchup.save(self.root / f"inventory-{scope}.json", {"complete": True, "messages": {}, "headCheckedEpoch": time.time()})
        (self.root / catchup.LOCK_NAME).write_text("{}")
        with mock.patch.object(self.archive, "collect", return_value={"errors": []}):
            step = self.archive.native_next()
            self.assertEqual((step["outcome"], step.get("catchup")), ("empty", True))
            self.assertTrue(watchdog.catchup_running(self.root))
            (self.root / catchup.LOCK_NAME).unlink()
            self.assertFalse(watchdog.catchup_running(self.root))
            self.assertEqual(self.archive.native_next()["outcome"], "ready")


class StoreTests(unittest.TestCase):
    def test_concurrent_writers_never_share_a_temporary_file(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "native-status.json"
            names = []
            original = Path.replace

            def recording(self, destination):
                names.append(self.name)
                return original(self, destination)
            with mock.patch.object(Path, "replace", recording), mock.patch.object(catchup.os, "getpid", side_effect=[101, 202]):
                import evidence_store
                with mock.patch.object(evidence_store.os, "getpid", side_effect=[101, 202]):
                    evidence_store.save(target, {"writer": 1})
                    evidence_store.save(target, {"writer": 2})
            self.assertEqual(names, ["native-status.json.101.tmp", "native-status.json.202.tmp"])
            self.assertEqual(catchup.load(target), {"writer": 2})
            self.assertEqual(list(Path(temp).glob("*.tmp")), [])


class CoreClientTests(unittest.TestCase):
    def opener(self, *responses):
        calls = []

        def open_(request, timeout):
            calls.append(json.loads(request.data) if request.data else request.full_url)
            response = responses[len(calls) - 1]
            if isinstance(response, Exception):
                raise response
            reply = mock.MagicMock(status=200)
            reply.read.return_value = json.dumps(response).encode()
            reply.__enter__.return_value = reply
            return reply
        return open_, calls

    def test_schema_constrained_task_routed_request_and_light_model(self):
        open_, calls = self.opener({"message": {"content": json.dumps(review())}}, {"response": json.dumps(review())})
        client = catchup.CoreClient("http://core.invalid", "analysis", "small-model", "spare", opener=open_)
        self.assertEqual(client.extract("sys", "page")["summary"], "Page lue")
        client.extract("sys", "page", light=True)
        self.assertEqual((calls[0]["taskType"], calls[0]["format"], calls[0]["think"]), ("analysis", catchup.REVIEW_SCHEMA, False))
        self.assertEqual((calls[1]["model"], calls[1]["host"], "taskType" in calls[1]), ("small-model", "spare", False))

    def test_every_core_call_declares_the_secretary_service_identity(self):
        seen = []

        def open_(request, timeout):
            seen.append(request.get_header("X-agentx-caller"))
            reply = mock.MagicMock(status=200)
            reply.read.return_value = json.dumps({"message": {"content": json.dumps(review())}}).encode()
            reply.__enter__.return_value = reply
            return reply
        client = catchup.CoreClient("http://core.invalid", opener=open_, caller="secretary-objective-review")
        client.extract("sys", "page")
        client.busy()
        self.assertEqual(seen, ["secretary-service", "secretary-service"])

    def test_refusals_and_outages_pause_instead_of_failing(self):
        refused = urllib.error.HTTPError("http://core.invalid", 409, "claim", {"Retry-After": "30"}, io.BytesIO(b'{"code":"BENCHMARK_CLAIM_ACTIVE"}'))
        open_, _ = self.opener(refused, urllib.error.URLError("down"), {"data": {"maintenance": None, "workloads": [{"kind": "benchmark"}]}})
        client = catchup.CoreClient("http://core.invalid", opener=open_)
        with self.assertRaises(catchup.Busy) as caught:
            client.extract("sys", "page")
        self.assertEqual(caught.exception.retry_after, 30)
        with self.assertRaises(catchup.ReviewUncertain):
            client.extract("sys", "page")
        self.assertEqual(client.busy(), "benchmark running")

    def test_an_unknown_409_or_gateway_timeout_is_not_a_proven_pre_dispatch_refusal(self):
        for status in (409, 502, 503, 504):
            error = urllib.error.HTTPError("http://core.invalid", status, "unknown", {}, io.BytesIO(b"{}"))
            open_, _ = self.opener(error)
            with self.assertRaises(catchup.ReviewUncertain):
                catchup.CoreClient("http://core.invalid", opener=open_).extract("sys", "page")

    def test_exact_review_identity_is_kept_in_native_core_telemetry(self):
        open_, calls = self.opener({"model": "synthetic-resident", "response": json.dumps(review())})
        client = catchup.CoreClient("http://core.invalid", opener=open_)
        client.extract("sys", "page", request_id="secretary-review-synthetic")
        self.assertEqual(calls[0]["telemetry"]["correlationId"], "secretary-review-synthetic")
        self.assertEqual(client.last_inference_receipt, {"model": "synthetic-resident"})

    def test_an_announced_recreate_pauses_the_job_before_its_next_page(self):
        open_, _ = self.opener({"data": {"maintenance": None, "workloads": [], "drain": {"scope": "core-recreate"}}},
                               {"data": {"maintenance": None, "workloads": [], "drain": None}})
        client = catchup.CoreClient("http://core.invalid", opener=open_)
        self.assertEqual(client.busy(), "deploy pending")
        self.assertIsNone(client.busy())


if __name__ == "__main__":
    unittest.main()
