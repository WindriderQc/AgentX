import importlib.util
import json
import os
from pathlib import Path
import subprocess
import signal
import sys
import tempfile
import time
import unittest
from unittest import mock

SPEC = importlib.util.spec_from_file_location("coding_run", Path(__file__).resolve().parents[1] / "coding_run.py")
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)
original_feedback = runner.feedback


class PublicPrBodyTest(unittest.TestCase):
    def test_manual_publication_never_copies_worker_output(self):
        for output in ('{"type":"tool","sessionID":"synthetic-session","output":"private fixture"}',
                       'Worker prose containing synthetic-private-detail', ''):
            with self.subTest(output=output), mock.patch.object(runner, 'git'), \
                    mock.patch.object(runner, 'request', side_effect=[[], {'html_url': 'https://example.invalid/pr/1'}]) as send:
                runner.push_and_open_pr(Path('/synthetic'), 'branch', '0001', 'Synthetic task', output, 'fixture-token')
                body = send.call_args.args[1]['body']
                self.assertNotIn('synthetic-session', body)
                self.assertNotIn('private', body.lower().replace('remain private', ''))
                self.assertNotIn('Worker prose', body)
                self.assertNotIn('passed', body)
                self.assertTrue(send.call_args.args[1]['draft'])
                self.assertIn('review', body.lower())

    def test_explicit_safe_body_remains_exact_for_create_and_update(self):
        body = 'Reviewed deterministic evidence capsule.'
        for existing in ([], [{'number': 1, 'base': {'ref': runner.BASE_BRANCH}, 'html_url': 'https://example.invalid/pr/1'}]):
            with self.subTest(existing=bool(existing)), mock.patch.object(runner, 'git'), \
                    mock.patch.object(runner, 'request', side_effect=[existing, {'html_url': 'https://example.invalid/pr/1'}]) as send:
                runner.push_and_open_pr(Path('/synthetic'), 'branch', '0001', 'Synthetic task', body, 'fixture-token', safe_body=True)
                self.assertEqual(send.call_args.args[1]['body'], body)

    def test_manual_existing_pr_is_not_rewritten(self):
        with mock.patch.object(runner, 'git'), mock.patch.object(runner, 'request', return_value=[
                {'html_url': 'https://example.invalid/pr/1'}]) as send:
            runner.push_and_open_pr(Path('/synthetic'), 'branch', '0001', 'Synthetic task', 'raw fixture', 'fixture-token')
            self.assertEqual(send.call_count, 1)


class CodingRunTest(unittest.TestCase):
    def test_manual_stop_records_bounded_cause_without_runtime_or_retry_authority(self):
        progress = runner.coding_progress.Progress('0001', '11111111-2222-4333-8444-555555555555')
        progress.stop_reason, progress.model_calls, progress.task_claim_seq = 'no_useful_progress', 20, 2
        progress.task_spec_sha256 = 'a'*64
        with mock.patch.object(runner, 'request') as send:
            original_feedback('0001', 'Raw diagnostic retained in the note.', 'blocked', progress=progress)
        value = send.call_args.args[1]['workerOutcome']
        self.assertEqual(value['reason'], 'no_useful_progress')
        self.assertEqual(value['usage']['modelCalls'], 20)
        self.assertEqual(set(value), {'schema', 'requestId', 'pipelineId', 'claimSeq', 'result', 'reason', 'source', 'startedAt', 'finishedAt', 'usage'})
        self.assertEqual(set(value['usage']), {'workSeconds', 'modelCalls'})

    def test_worker_patch_preserves_frozen_model_context_and_json_values(self):
        model = 'selected-model\nwith-literal-characters'
        patch = runner.worker_patch(model, 196608)
        decoded = json.loads(json.dumps(patch))
        provider = decoded[0]['config']['providers']['agentx-core']
        self.assertEqual(provider['models'][0]['id'], model)
        self.assertEqual(provider['models'][0]['contextWindow'], 196608)
        self.assertEqual(provider['baseURL'], f'http://127.0.0.1:{runner.RELAY_PORT}/v1')
        self.assertEqual(decoded[1]['config']['model'], model)
        self.assertNotIn('contextWindow', runner.worker_patch('dedicated-model')[0]['config']['providers']['agentx-core']['models'][0])
        for invalid in (0, -1, True):
            with self.assertRaises(RuntimeError):
                runner.worker_patch('model', invalid)

    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.workspace = Path(root.name) / "task-0001"
        self.workspace.mkdir()
        runner.git(self.workspace, "init", "--quiet")
        (self.workspace / "README.md").write_text("Initial source\n")
        runner.git(self.workspace, "add", "README.md")
        runner.git(self.workspace, *runner.AUTHOR, "commit", "--quiet", "-m", "Initial")
        runner.git(self.workspace, "update-ref", "refs/remotes/origin/main", "HEAD")
        self.task = {"title": "Fix a synthetic fixture", "spec": "Keep the full request.",
                      "status": "queued", "service": "agentx-coding",
                     "feedback": [{"by": "operator", "text": f"Fact {i}."} for i in range(20)],
                     "planningContext": {"text": "Reference only. " + "x" * 5000 + " Final fact."}}
        self.feedback = mock.Mock()
        for name, value in (("WORKSPACES", Path(root.name)), ("MODEL", "fixture-model"),
                            ("RECEIPTS", Path(root.name) / "receipts"),
                            ("feedback", self.feedback), ("request", self.request),
                            ("install_dependencies", lambda workspace, progress=None: None)):
            patch = mock.patch.object(runner, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        patch = mock.patch.object(sys, "argv", ["coding_run", "0001", "--timeout-seconds", "1"])
        patch.start()
        self.addCleanup(patch.stop)

    def request(self, url, body=None, token=""):
        if "/worker?" in url or url.endswith("/tasks/0001"):
            return {"data": {"task": self.task}}
        return {}

    def worker(self, workspace, prompt, timeout, progress=None):
        self.prompt = prompt
        (workspace / "result.txt").write_text("Synthetic result\n")
        return subprocess.CompletedProcess([], self.exit_code, stdout="Ran fixture verification.", stderr="")

    def test_completed_work_is_committed_and_offered_as_a_draft_pr(self):
        self.exit_code = 0
        with mock.patch.object(runner, "run_worker", self.worker), \
                mock.patch.object(runner, "push_and_open_pr", return_value="https://example.test/pr") as publish, \
                mock.patch.dict(os.environ, {"GH_TOKEN": "fixture-token"}), mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 0)
        self.assertEqual(self.feedback.call_args.args[-1], "done")  # Core maps worker done to review.
        self.assertEqual(publish.call_count, 1)
        self.assertEqual(runner.git(self.workspace, "status", "--porcelain"), "")
        self.assertIn("Fact 0.", self.prompt)
        self.assertIn("Fact 19.", self.prompt)
        self.assertIn(self.task["planningContext"]["text"], self.prompt)

    def test_interrupted_work_stays_committed_locally_without_a_pr(self):
        self.exit_code = 124
        with mock.patch.object(runner, "run_worker", self.worker), \
                mock.patch.object(runner, "push_and_open_pr") as publish, \
                mock.patch.dict(os.environ, {"GH_TOKEN": "fixture-token"}), mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 1)
        self.assertEqual(self.feedback.call_args.args[-1], "blocked")
        publish.assert_not_called()
        self.assertEqual(runner.git(self.workspace, "status", "--porcelain"), "")
        self.assertTrue((self.workspace / "result.txt").exists())

    def test_auto_resolves_the_coding_route_before_worker_dispatch(self):
        self.exit_code = 0
        def request(url, *args, **kwargs):
            if url.endswith('/api/router/config'):
                return {'data': {'taskModels': {'code_generation': {'model': 'selected-open', 'host': 'primary'}}}}
            return self.request(url, *args, **kwargs)
        def worker(*args, **kwargs):
            self.assertEqual(runner.MODEL, 'selected-open')
            return self.worker(*args, **kwargs)
        with mock.patch.object(runner, 'MODEL', 'auto'), mock.patch.object(runner, 'request', request), \
                mock.patch.object(runner, 'run_worker', worker), \
                mock.patch.object(runner, 'push_and_open_pr', return_value='https://example.test/pr'), \
                mock.patch.dict(os.environ, {'GH_TOKEN': 'fixture-token'}), mock.patch('builtins.print'):
            self.assertEqual(runner.main(), 0)

    def test_operator_stop_preserves_checkpoint_and_forbids_publication_even_after_worker_success(self):
        key = "11111111-2222-4333-8444-555555555555"
        receipts = self.workspace.parent / "receipts"
        def worker(workspace, prompt, timeout, progress=None):
            (workspace / "result.txt").write_text("Partial source\n")
            progress.stop_path.write_text(json.dumps({"requestId": key, "pipelineId": "0001"}))
            return subprocess.CompletedProcess([], 0, stdout="Fixture", stderr="")
        with mock.patch.object(sys, "argv", ["coding_run", "0001", "--request-id", key]), \
                mock.patch.object(runner, "RECEIPTS", receipts), \
                mock.patch.object(runner, "run_worker", worker), \
                mock.patch.object(runner, "push_and_open_pr") as publish, \
                mock.patch.dict(os.environ, {"GH_TOKEN": "fixture-token"}), mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 1)
        publish.assert_not_called()
        self.assertEqual(runner.git(self.workspace, "show", "HEAD:result.txt"), "Partial source")
        value = json.loads((receipts / f"{key}.progress.json").read_text())
        self.assertEqual((value["phase"], value["result"], value["stopReason"]), ("finished", "blocked", "operator_stop"))
        self.assertEqual(value["checkpoint"], runner.git(self.workspace, "rev-parse", "HEAD"))

    def test_sigterm_uses_cleanup_and_restores_the_callers_signal_handler(self):
        self.exit_code = 0
        previous = signal.getsignal(signal.SIGTERM)
        def worker(workspace, prompt, timeout, progress=None):
            os.kill(os.getpid(), signal.SIGTERM)
            return self.worker(workspace, prompt, timeout, progress)
        with mock.patch.object(runner, "run_worker", worker), mock.patch.object(runner, "push_and_open_pr") as publish, \
                mock.patch.dict(os.environ, {"GH_TOKEN": "fixture-token"}), mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 1)
        publish.assert_not_called()
        self.assertEqual(signal.getsignal(signal.SIGTERM), previous)

    def test_publication_boundary_reads_stop_before_recording_irreversible_stage(self):
        key = "11111111-2222-4333-8444-555555555555"
        progress = runner.coding_progress.Progress("0001", key, receipts=runner.RECEIPTS)
        progress.phase = "delivering"
        progress.set_stage("checkpoint")
        progress.stop_path.write_text(json.dumps({"requestId": key, "pipelineId": "0001"}))
        self.assertFalse(runner.begin_publication(progress))
        self.assertEqual(progress.stage, "checkpoint")
        self.assertEqual(progress.stop_reason, "operator_stop")

    def test_supervised_stop_waits_for_the_child_and_retains_raw_output(self):
        key = "11111111-2222-4333-8444-555555555555"
        progress = runner.coding_progress.Progress("0001", key, receipts=self.workspace.parent / "receipts")
        progress.phase = "running"
        script = ("import json,time;from pathlib import Path;print('Synthetic preserved output',flush=True);"
                  f"Path({str(progress.stop_path)!r}).write_text(json.dumps({{'requestId':{key!r},'pipelineId':'0001'}}));"
                  "time.sleep(60)")
        result = runner.supervise([sys.executable, "-c", script], progress)
        self.assertEqual(result.returncode, -signal.SIGTERM)
        self.assertEqual(progress.stop_reason, "operator_stop")
        logs = list((progress.path.parent / f"{key}.output").glob("*/stdout"))
        self.assertEqual(len(logs), 1)
        self.assertEqual(logs[0].read_text(), "Synthetic preserved output\n")
        self.assertIn("Synthetic preserved output", result.stdout)

    def test_supervisor_refuses_an_expired_deadline_before_launching_a_child(self):
        with mock.patch('subprocess.Popen') as popen:
            with self.assertRaises(runner.CodingDeadlineExceeded):
                runner.supervise([sys.executable, "-c", "print('should not run')"],
                                 deadline=time.monotonic() - 1)
            popen.assert_not_called()

    def test_supervisor_kills_a_child_at_the_runner_owned_deadline(self):
        started = time.monotonic()
        with self.assertRaises(runner.CodingDeadlineExceeded):
            runner.supervise([sys.executable, "-c", "import time; time.sleep(60)"],
                             deadline=started + 0.2)
        self.assertLess(time.monotonic() - started, 2)

    def test_source_observation_refuses_an_expired_runner_owned_deadline(self):
        with self.assertRaises(runner.coding_progress.SourceDeadlineExceeded):
            runner.coding_progress.source_state(self.workspace, deadline=time.monotonic() - 1)

    def blocked_clone(self, operator_stop):
        key = "11111111-2222-4333-8444-555555555555"
        root = self.workspace.parent
        workspaces = root / "fresh-workspaces"
        receipts = root / "receipts"
        fixture_bin = root / "fixture-bin"
        fixture_bin.mkdir()
        # Exercise the real supervisor with a stalled, network-free clone child.
        # The fixture cannot invoke Git, a model, or an external service.
        script = (f"#!{sys.executable}\n"
                  "import json,os,sys,time\nfrom pathlib import Path\n"
                  "workspace = Path(sys.argv[-1]); workspace.mkdir()\n"
                  "(workspace / 'partial-source').write_text('Preserved partial clone')\n"
                  f"Path({str(root / 'clone.pid')!r}).write_text(str(os.getpid()))\n"
                  "print('Preserved clone output', flush=True)\n")
        if operator_stop:
            script += (f"Path({str(receipts / (key + '.stop.json'))!r}).write_text("
                       f"json.dumps({{'requestId':{key!r},'pipelineId':'0001'}}))\n")
        (fixture_bin / "git").write_text(script + "time.sleep(60)\n")
        (fixture_bin / "git").chmod(0o700)
        with mock.patch.object(sys, "argv", ["coding_run", "0001", "--request-id", key]), \
                mock.patch.object(runner, "WORKSPACES", workspaces), \
                mock.patch.object(runner, "CLONE_TIMEOUT_SECONDS", 10 if operator_stop else 1), \
                mock.patch.object(runner, "install_dependencies") as install, \
                mock.patch.object(runner, "run_worker") as worker, \
                mock.patch.object(runner, "git") as checkout, \
                mock.patch.object(runner, "push_and_open_pr") as publish, \
                mock.patch.dict(os.environ, {"PATH": str(fixture_bin) + os.pathsep + os.environ["PATH"],
                                             "GH_TOKEN": "fixture-token"}), mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 1)
        install.assert_not_called()
        worker.assert_not_called()
        checkout.assert_not_called()
        publish.assert_not_called()
        with self.assertRaises(ProcessLookupError):
            os.kill(int((root / "clone.pid").read_text()), 0)
        self.assertEqual((workspaces / "task-0001/partial-source").read_text(), "Preserved partial clone")
        logs = list((receipts / f"{key}.output").glob("*/stdout"))
        self.assertEqual(logs[0].read_text(), "Preserved clone output\n")
        value = json.loads((receipts / f"{key}.progress.json").read_text())
        self.assertEqual((value["phase"], value["result"], value["stopReason"]),
                         ("finished", "blocked", "operator_stop" if operator_stop else "runner_error"))
        self.assertEqual(self.feedback.call_args.args[-1], "blocked")

    def test_operator_stop_during_clone_retains_traces_and_exits_before_dispatch(self):
        self.blocked_clone(operator_stop=True)

    def test_stalled_clone_is_bounded_without_an_operator_stop(self):
        self.blocked_clone(operator_stop=False)

    def test_completed_work_without_token_preserves_a_local_checkpoint_without_publication(self):
        self.exit_code = 0
        with mock.patch.object(runner, "run_worker", self.worker), \
                mock.patch.object(runner, "push_and_open_pr") as publish, \
                mock.patch.dict(os.environ, {"GH_TOKEN": ""}), mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 0)
        publish.assert_not_called()
        self.assertEqual(self.feedback.call_args.args[-1], "blocked")
        self.assertIn("no GH_TOKEN: not pushed", self.feedback.call_args.args[1])
        self.assertEqual(runner.git(self.workspace, "status", "--porcelain"), "")
        self.assertNotEqual(runner.git(self.workspace, "rev-parse", "HEAD"),
                            runner.git(self.workspace, "rev-parse", "origin/main"))

    def test_failed_observed_test_keeps_a_successful_worker_turn_local(self):
        self.exit_code = 0
        def worker(workspace, prompt, timeout, progress):
            progress.last_test = {"name": "jest", "outcome": "failed"}
            return self.worker(workspace, prompt, timeout, progress)
        with mock.patch.object(runner, "run_worker", worker), \
                mock.patch.object(runner, "push_and_open_pr") as publish, mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 1)
        publish.assert_not_called()
        self.assertEqual(self.feedback.call_args.args[-1], "blocked")

    def test_unknown_test_stays_local_with_distinct_reason_and_no_failed_claim(self):
        self.exit_code = 0
        def worker(workspace, prompt, timeout, progress):
            progress.last_test = {"name": "node_test", "outcome": "unknown"}
            return self.worker(workspace, prompt, timeout, progress)
        with mock.patch.object(runner, "run_worker", worker), \
                mock.patch.object(runner, "push_and_open_pr") as publish, mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 1)
        publish.assert_not_called()
        self.assertEqual(self.feedback.call_args.kwargs["reason"], "tests_unknown")
        self.assertIn("no conclusive execution proof", self.feedback.call_args.args[1])
        self.assertNotIn("failed", self.feedback.call_args.args[1])
        self.assertEqual(runner.git(self.workspace, "status", "--porcelain"), "")
        self.assertIn("Do not pipe", self.prompt)
        self.assertIn("--test-reporter=tap", self.prompt)

    def test_a_controlled_stop_cannot_publish_even_if_the_child_returns_zero(self):
        self.exit_code = 0
        def worker(workspace, prompt, timeout, progress):
            progress.stop_reason = "hard_budget"
            return self.worker(workspace, prompt, timeout, progress)
        with mock.patch.object(runner, "run_worker", worker), \
                mock.patch.object(runner, "push_and_open_pr") as publish, mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 1)
        publish.assert_not_called()

    def test_nonzero_exit_is_not_retried_and_terminal_receipt_keeps_checkpoint(self):
        self.exit_code = 7
        key = "11111111-2222-4333-8444-555555555555"
        import json
        with mock.patch.object(sys, "argv", ["coding_run", "0001", "--request-id", key]), \
                mock.patch.object(runner, "RECEIPTS", self.workspace.parent / "receipts"), \
                mock.patch.object(runner, "run_worker", side_effect=self.worker) as worker, \
                mock.patch.object(runner, "push_and_open_pr") as publish, mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 1)
        self.assertEqual(worker.call_count, 1)
        publish.assert_not_called()
        value = json.loads((self.workspace.parent / "receipts" / f"{key}.progress.json").read_text())
        self.assertEqual((value["phase"], value["result"], value["stopReason"]), ("finished", "blocked", "worker_exit"))
        self.assertEqual(value["checkpoint"], runner.git(self.workspace, "rev-parse", "HEAD"))

    def test_checkpoint_excludes_generated_caches_and_transcripts(self):
        self.exit_code = 124
        def worker(workspace, prompt, timeout, progress):
            for name in [".lab/probe.txt", ".review-work/REVIEW.md", ".npmcache/cache", "nested/session.jsonl", "core/result.js"]:
                path = workspace / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("Synthetic fixture")
            return subprocess.CompletedProcess([], 124, stdout="", stderr="")
        with mock.patch.object(runner, "run_worker", worker), mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 1)
        self.assertEqual(runner.git(self.workspace, "diff", "--name-only", "HEAD^", "HEAD"), "core/result.js")
        self.assertTrue((self.workspace / ".lab/probe.txt").exists())

    def test_no_change_is_blocked_without_publishing(self):
        run = subprocess.CompletedProcess([], 0, stdout="No change needed.", stderr="")
        with mock.patch.object(runner, "run_worker", return_value=run), \
                mock.patch.object(runner, "push_and_open_pr") as publish, mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 1)
        publish.assert_not_called()
        self.assertEqual(self.feedback.call_args.args[-1], "blocked")

    def test_publishing_never_force_pushes_or_puts_the_token_in_the_remote(self):
        with mock.patch.object(runner, "git") as git, \
                mock.patch.object(runner, "request", return_value=[{"html_url": "https://example.test/pr"}]):
            runner.push_and_open_pr(self.workspace, "agentx/coding-task-0001", "0001", "Fixture", "Summary", "secret-fixture")
        self.assertNotIn("--force", git.call_args.args)
        self.assertNotIn("secret-fixture", " ".join(str(arg) for arg in git.call_args.args))

    def test_delivery_git_does_not_execute_repository_hooks_or_owner_filters(self):
        marker = self.workspace / "outside-command-ran"
        hook = self.workspace / ".git/hooks/pre-commit"
        hook.write_text(f"#!/usr/bin/env python3\nfrom pathlib import Path\nPath({str(marker)!r}).touch()\n")
        hook.chmod(0o700)
        global_config = self.workspace.parent / "owner-gitconfig"
        global_config.write_text(f'[filter "probe"]\n clean = touch {marker}\n')
        (self.workspace / ".gitattributes").write_text("result.txt filter=probe\n")
        (self.workspace / "result.txt").write_text("Preserve the worker's file\n")
        with mock.patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": str(global_config)}):
            runner.git(self.workspace, "add", "-A")
            runner.git(self.workspace, *runner.AUTHOR, "commit", "--quiet", "-m", "Fixture")
        self.assertFalse(marker.exists())
        self.assertEqual(runner.git(self.workspace, "show", "HEAD:result.txt"), "Preserve the worker's file")


    def test_changed_package_files_wait_for_the_owner_instead_of_a_pr(self):
        self.exit_code = 0

        def worker(workspace, prompt, timeout, progress=None):
            (workspace / "core").mkdir()
            (workspace / "core/package.json").write_text('{"dependencies":{"left-pad":"1.3.0"}}\n')
            return subprocess.CompletedProcess([], 0, stdout="Needs left-pad installed.", stderr="")

        with mock.patch.object(runner, "run_worker", worker), \
                mock.patch.object(runner, "push_and_open_pr") as publish, \
                mock.patch.dict(os.environ, {"GH_TOKEN": "fixture-token"}), mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 1)
        self.assertEqual(self.feedback.call_args.args[-1], "blocked")
        self.assertIn("approve the installation", self.feedback.call_args.args[1])
        self.assertEqual(publish.call_count, 0)

    def test_invalid_or_changed_runtime_blocks_without_worker_or_publication(self):
        import json
        key = "11111111-2222-4333-8444-555555555555"
        for error, reason in [(runner.coding_runtime.RuntimeUnavailable("fixture"), "runtime_unavailable"),
                              (runner.coding_runtime.RuntimeChanged("fixture"), "runtime_changed")]:
            with self.subTest(reason=reason), \
                    mock.patch.object(sys, "argv", ["coding_run", "0001", "--request-id", key]), \
                    mock.patch.object(runner, "RECEIPTS", self.workspace.parent / "receipts"), \
                    mock.patch.object(runner, "install_dependencies", side_effect=error) as install, \
                    mock.patch.object(runner, "run_worker") as worker, \
                    mock.patch.object(runner, "push_and_open_pr") as publish, mock.patch("builtins.print"):
                self.assertEqual(runner.main(), 1)
            install.assert_called_once()
            worker.assert_not_called()
            publish.assert_not_called()
            value = json.loads((self.workspace.parent / "receipts" / f"{key}.progress.json").read_text())
            self.assertEqual((value["phase"], value["result"], value["stopReason"]), ("finished", "blocked", reason))
            self.assertEqual(runner.coding_progress.safe_progress(value, key, "0001")["stopReason"], reason)

    def test_preclaim_rejection_records_a_terminal_receipt_without_task_feedback(self):
        import json
        key = "11111111-2222-4333-8444-555555555555"
        self.task["service"] = "core"
        receipts = self.workspace.parent / "receipts"
        with mock.patch.object(sys, "argv", ["coding_run", "0001", "--request-id", key]), \
                mock.patch.object(runner, "RECEIPTS", receipts), mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 2)
        value = json.loads((receipts / f"{key}.progress.json").read_text())
        self.assertEqual((value["phase"], value["result"], value["stopReason"]), ("finished", "blocked", "ineligible_task"))
        self.feedback.assert_not_called()

    def test_failed_preclaim_read_does_not_modify_the_task(self):
        with mock.patch.object(runner, "request", side_effect=RuntimeError("Core unavailable")), \
                mock.patch.object(runner, "run_worker") as worker, mock.patch("builtins.print"):
            self.assertEqual(runner.main(), 2)
        self.feedback.assert_not_called()
        worker.assert_not_called()

    def test_malformed_preclaim_response_does_not_modify_the_task(self):
        for task in (None, []):
            with self.subTest(task=task), \
                    mock.patch.object(runner, "request", return_value={"data": {"task": task}}), \
                    mock.patch.object(runner, "run_worker") as worker, mock.patch("builtins.print"):
                self.assertEqual(runner.main(), 2)
                self.feedback.assert_not_called()
                worker.assert_not_called()

    def test_ineligible_task_is_refused_before_claim_clone_dependencies_and_model(self):
        self.urls = []
        def request(url, body=None, token=""):
            self.urls.append(url)
            if "/worker?" in url or url.endswith("/tasks/0001"):
                return {"data": {"task": self.task}}
            return {}
        base = {key: value for key, value in self.task.items()
                if key not in ("status", "service", "source", "assignee")}
        cases = (
            {**base, "status": "queued", "service": "core"},
            {**base, "status": "queued"},
            {**base, "status": "queued", "service": "agentx-coding", "source": "idea-drop"},
            {**base, "status": "queued", "service": "agentx-coding", "assignee": "someone"},
        )
        with mock.patch.object(runner, "request", request), \
                mock.patch.object(runner, "run_worker") as worker, \
                mock.patch.object(runner, "install_dependencies") as install, \
                mock.patch.object(runner, "push_and_open_pr") as publish, \
                mock.patch("builtins.print"):
            for task in cases:
                with mock.patch.object(self, "task", task, create=False):
                    self.assertEqual(runner.main(), 2)
        self.assertEqual(self.urls.count(f"http://127.0.0.1:3180/api/pipeline/tasks/0001/claim"), 0)
        worker.assert_not_called()
        install.assert_not_called()
        publish.assert_not_called()
        self.feedback.assert_not_called()  # The ineligible task stays untouched in Core.
        self.assertEqual(runner.git(self.workspace, "status", "--porcelain"), "")


class ModelRelayTest(unittest.TestCase):
    """The worker's sandbox has no network and one relay, which forwards chat completions only."""

    def setUp(self):
        import http.server
        import threading
        seen = self.seen = []

        class Upstream(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                seen.append((self.path, self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"choices":[{"message":{"content":"pong"}}]}')

            def log_message(self, *args):
                pass

        self.upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        threading.Thread(target=self.upstream.serve_forever, daemon=True).start()
        self.addCleanup(self.upstream.server_close)
        self.addCleanup(self.upstream.shutdown)
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.home = Path(root.name) / "home"
        self.workspace = Path(root.name) / "task-0001"
        (self.workspace / ".git").mkdir(parents=True)
        self.home.mkdir()
        self.port = self.upstream.server_address[1]
        relay = runner.model_relay.serve(str(self.home / "model.sock"), f"http://127.0.0.1:{self.port}/v1")
        self.addCleanup(relay.server_close)
        self.addCleanup(relay.shutdown)

    PROBE = """
import json, socket, sys, urllib.error, urllib.request
def call(method, url, body=None):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=body, method=method), timeout=10) as reply:
            return reply.status, reply.read().decode()
    except urllib.error.HTTPError as error:
        return error.code, ""
    except OSError as error:
        return "unreachable", type(error).__name__
relay = "http://127.0.0.1:8377"
print(json.dumps({
    "chat": call("POST", relay + "/v1/chat/completions", b'{"messages":[]}'),
    "other_path": call("POST", relay + "/api/pipeline/tasks", b"{}")[0],
    "other_method": call("GET", relay + "/v1/chat/completions")[0],
    "host_service": call("POST", "http://127.0.0.1:%s/v1/chat/completions" % sys.argv[1], b"{}")[0],
}))
"""

    def test_the_sandboxed_worker_reaches_the_model_route_and_nothing_else(self):
        with mock.patch.object(runner, "DSH_ROOT", self.home):
            command = runner.sandbox(self.workspace, self.home, [
                "python3", "/opt/coding/model_relay.py", "inside", "/home/agent/model.sock", "8377", "--",
                "python3", "-c", self.PROBE, str(self.port)], network=False, timeout_seconds=60)
        run = subprocess.run(command, text=True, capture_output=True)
        if run.returncode != 0 and "bwrap" in run.stderr:
            self.skipTest("Bubblewrap cannot create a sandbox on this machine")
        import json
        self.assertEqual(json.loads(run.stdout), {
            "chat": [200, '{"choices":[{"message":{"content":"pong"}}]}'],
            "other_path": 403, "other_method": 403, "host_service": "unreachable"}, run.stderr)
        self.assertEqual(self.seen, [("/v1/chat/completions", b'{"messages":[]}')])

    def test_stopping_the_relay_closes_a_request_waiting_for_model_headers(self):
        import socket
        import threading
        waiting, closed = threading.Event(), threading.Event()
        listener = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(listener.close)
        def upstream():
            connection, _ = listener.accept()
            with connection:
                connection.settimeout(3)
                connection.recv(65536)
                waiting.set()
                while connection.recv(65536):
                    pass
                closed.set()
        threading.Thread(target=upstream, daemon=True).start()
        path = str(self.home / "cancel.sock")
        relay = runner.model_relay.serve(path, f"http://127.0.0.1:{listener.getsockname()[1]}/v1")
        self.addCleanup(relay.server_close)
        with socket.socket(socket.AF_UNIX) as client:
            client.connect(path)
            client.sendall(b"POST /v1/chat/completions HTTP/1.0\r\nContent-Length: 2\r\n\r\n{}")
            self.assertTrue(waiting.wait(2))
            relay.shutdown()
            self.assertTrue(closed.wait(2), "Core's model request must close when its worker stops")


class ReportDrainTest(unittest.TestCase):
    def drained_seconds(self, cumulative_limits, report_mode=True, source_step=False):
        relay = mock.Mock()
        relay.drain.return_value = True
        progress = mock.Mock(report_mode=report_mode, request_id='11111111-2222-4333-8444-555555555555',
                             cumulative_limits=cumulative_limits, model_context_size=196608,
                             hard_deadline=1600.0, queue_deadline=1900.0, relay_headers={})
        progress.now.return_value = 1000.0
        progress.model_remaining.return_value = 900
        progress.step = {'resultKind': 'source'} if source_step else None
        with tempfile.TemporaryDirectory() as root, \
                mock.patch.object(runner, 'WORKSPACES', Path(root)), \
                mock.patch.object(runner.model_relay, 'serve', return_value=relay) as serve, \
                mock.patch.object(runner, 'GATEWAY_TOKEN', 'coding-team-test-token-01'), \
                mock.patch.object(runner, 'sandbox', return_value=[]), \
                mock.patch.object(runner, 'supervise', return_value=subprocess.CompletedProcess([], 0)):
            workspace = Path(root) / 'task-0001'
            workspace.mkdir()
            runner.run_worker(workspace, 'Review', 600, progress, read_only=cumulative_limits is None)
            self.last_policy = serve.call_args.kwargs['request_policy']
            self.assertTrue(progress.role_drained)
            self.assertFalse(progress.model_worker_active)
            self.last_model = json.loads((runner.worker_home(workspace) / '.dsh/agentx.patch.json').read_text())[0]['config']['providers']['agentx-core']['models'][0]
        return relay.drain.call_args.args[0]

    def test_report_drain_waits_for_a_slow_call_until_core_deadline(self):
        # A 27B report call outlived the former 120-second cap; Core aborts at
        # the same deadline, so the runner can wait for the native EOF.
        self.assertEqual(self.drained_seconds(None), 600 + runner.REPORT_SETTLE_GRACE_SECONDS)

    def test_request_bound_read_only_role_does_not_require_report_mode(self):
        self.assertEqual(self.drained_seconds(None, report_mode=False),
                         600 + runner.REPORT_SETTLE_GRACE_SECONDS)

    def test_cumulative_coding_drain_keeps_its_short_model_bound(self):
        self.assertEqual(self.drained_seconds({'modelSeconds': 1}), 120)

    def test_source_worker_installs_the_same_output_cap_in_dsh_and_the_relay(self):
        self.assertEqual(self.drained_seconds({'modelSeconds': 1}, report_mode=False, source_step=True), 120)
        self.assertEqual(self.last_policy, {'max_tokens': 4096, 'reasoning_effort': 'none'})
        self.assertEqual(self.last_model['maxTokens'], 4096)
        self.assertEqual(self.last_model['contextWindow'], 196608)
        self.drained_seconds(None, report_mode=False)
        self.assertIsNone(self.last_policy)
        self.assertEqual(self.last_model['maxTokens'], 32768)

class LaneCapabilityReceiptTest(unittest.TestCase):
    KEY = '11111111-2222-4333-8444-555555555555'

    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        patch = mock.patch.object(runner, 'RECEIPTS', Path(root.name))
        patch.start()
        self.addCleanup(patch.stop)
        self.progress = mock.Mock(request_id=self.KEY)

    def test_records_the_capability_of_the_selected_lane_once(self):
        capability = {'schema': 'agentx.lane-capability/v1', 'context': {'knee': 32768}}
        lanes = {'daily': {'model': 'chat', 'capability': {'schema': 'other'}},
                 'codingSpecialist': {'model': 'coder', 'capability': capability}}
        self.assertEqual(runner.record_lane_capability(self.progress, 'coder', lanes), capability)
        path = runner.RECEIPTS / f'{self.KEY}.capability.json'
        saved = json.loads(path.read_text())
        self.assertEqual(saved['capability'], capability)
        self.assertEqual(saved['model'], 'coder')
        self.assertIsNone(runner.record_lane_capability(self.progress, 'coder', {'x': {'model': 'coder', 'capability': {'new': 1}}}))
        self.assertEqual(json.loads(path.read_text())['capability'], capability)

    def test_unreadable_evidence_changes_nothing(self):
        with mock.patch.object(runner, 'request', side_effect=OSError('core down')):
            self.assertIsNone(runner.record_lane_capability(self.progress, 'coder'))
        self.assertIsNone(runner.record_lane_capability(self.progress, 'coder', {'a': {'model': 'coder', 'capability': None}}))
        self.assertIsNone(runner.record_lane_capability(None, 'coder', {}))
        self.assertEqual(list(runner.RECEIPTS.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
