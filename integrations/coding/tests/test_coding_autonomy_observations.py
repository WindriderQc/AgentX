import importlib.util
from pathlib import Path
import unittest
from unittest.mock import Mock

HERE = Path(__file__).resolve().parents[1]
def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
github = load('coding_github')
progress = load('coding_progress')
HEAD = 'a' * 40
EXPECTED = {'branch': 'agentx/coding-task-0001', 'base': 'main', 'number': 1}

class ObservationTest(unittest.TestCase):
    def request(self, checks):
        return Mock(side_effect=[{'head': {'ref': EXPECTED['branch'], 'sha': HEAD, 'repo': {'full_name': 'example/project'}},
                                 'base': {'ref': 'main', 'sha': 'b' * 40}, 'state': 'open', 'mergeable': True},
                                {'check_runs': checks}])

    def test_ci_receipts_pin_exact_head_and_preserve_cancel_timeout_and_skipped(self):
        checks = [{'id': i, 'name': name, 'head_sha': HEAD, 'conclusion': outcome}
                  for i, (name, outcome) in enumerate([('test', 'cancelled'), ('other', 'timed_out'), ('skip', 'skipped')])]
        call = self.request(checks)
        result = github.observe(call, 'example/project', '0001', EXPECTED, 'synthetic-token')
        self.assertEqual(result['head'], HEAD)
        self.assertEqual({v['state'] for v in result['checks']}, {'cancelled', 'timeout', 'not_executed'})
        self.assertIn(f'/commits/{HEAD}/check-runs', call.call_args.args[0])

    def test_latest_rerun_replaces_older_verdict_but_does_not_rewrite_its_sha(self):
        call = self.request([{'id': 1, 'name': 'test', 'head_sha': HEAD, 'conclusion': 'success'},
                             {'id': 2, 'name': 'test', 'head_sha': 'c' * 40, 'conclusion': None}])
        result = github.observe(call, 'example/project', '0001', EXPECTED, 'synthetic-token')
        self.assertEqual(result['checks'], [{'name': 'test', 'head': 'c' * 40, 'state': 'pending', 'diagnostics': [], 'coverage': 'execution coverage unverified', 'url': None}])

    def test_foreign_or_sensitive_task_is_refused_before_network(self):
        call = Mock()
        with self.assertRaises(RuntimeError): github.observe(call, 'example/project', '0909', EXPECTED, '')
        call.assert_not_called()

    def test_retries_carry_model_test_work_and_useful_progress_budgets(self):
        now = [0]
        p = progress.Progress('0001', now=lambda: now[0])
        p.carry({'remaining': {'workSeconds': 100, 'testSeconds': 10, 'modelSeconds': 10, 'modelCalls': 2},
                 'limits': {'noProgressSeconds': 100}, 'spent': {'workSeconds': 50}, 'lastUsefulWorkSeconds': 35})
        p.phase = 'running'
        p.set_stage('model_wait'); now[0] = 6; p.tick()
        p.set_stage('tool'); now[0] = 7; p.tick()
        p.set_stage('model_generation'); now[0] = 12
        self.assertEqual(p.tick(), 'hard_budget')  # 11 model seconds across two stages.
        self.assertEqual(p.usage()['modelSeconds'], 11)
        q = progress.Progress('0001', now=lambda: now[0])
        q.carry({'remaining': {'workSeconds': 100, 'testSeconds': 20, 'modelSeconds': 100, 'modelCalls': 2},
                 'limits': {'noProgressSeconds': 20}, 'spent': {'workSeconds': 50}, 'lastUsefulWorkSeconds': 20})
        q.phase = 'running'
        self.assertEqual(q.tick(), 'no_useful_progress')

    def test_identical_source_and_test_fingerprints_survive_resume(self):
        p = progress.Progress('0001')
        fingerprint = 'f' * 64
        p.carry({'remaining': {'workSeconds': 100, 'testSeconds': 10, 'modelSeconds': 10, 'modelCalls': 2},
                 'limits': {'noProgressSeconds': 20}, 'seenStates': [fingerprint], 'seenTests': [fingerprint]})
        self.assertIn(fingerprint, p.seen_states)
        self.assertIn(fingerprint, p.seen_tests)


class CoverageTest(unittest.TestCase):
    def test_green_check_discloses_skipped_verification_steps(self):
        call = Mock(return_value={'steps': [{'name': 'Run npm test -- --runInBand', 'conclusion': 'skipped'},
                                          {'name': 'Set up job', 'conclusion': 'success'}]})
        coverage = github.check_coverage(call, 'https://api.github.com/repos/synthetic/project',
                    {'details_url': 'https://github.com/synthetic/project/actions/runs/1/job/2'}, 'synthetic')
        self.assertEqual(coverage, '0 verification steps succeeded; 1 skipped/out of scope; 0 pending/failed')

    def coverage_for(self, *outcomes):
        steps = [{'name': name, 'conclusion': result} for name, result in outcomes]
        return github.check_coverage(Mock(return_value={'steps': steps}), 'https://api.github.com/repos/synthetic/project',
                    {'details_url': 'https://github.com/synthetic/project/actions/runs/1/job/2'}, 'synthetic')

    def test_substring_matches_in_ordinary_words_are_not_verification_steps(self):
        coverage = self.coverage_for(('Install latest dependencies', 'success'),
                                     ('Set up contest environment', 'success'), ('Run ./bin/latest', 'success'),
                                     ('Run make contest', 'success'), ('Run pytest', 'success'))
        self.assertEqual(coverage, '1 verification steps succeeded; 0 skipped/out of scope; 0 pending/failed')

    def test_hooks_and_setup_do_not_turn_skipped_verification_into_success(self):
        coverage = self.coverage_for(('Install latest dependencies', 'success'),
                                     ('Run pytest', 'skipped'), ('Post Run pytest', 'success'))
        self.assertEqual(coverage, '0 verification steps succeeded; 1 skipped/out of scope; 0 pending/failed')

    def test_runners_and_underscore_separated_test_scripts_count(self):
        for name in ('Run Vitest', 'Run CTest', 'Run ./scripts/run_tests.sh', 'Run test_suite'):
            with self.subTest(name=name):
                coverage = self.coverage_for(('Run contest_setup', 'success'), (name, 'success'), (name, 'skipped'))
                self.assertEqual(coverage, '1 verification steps succeeded; 1 skipped/out of scope; 0 pending/failed')

    def test_compound_runner_and_build_task_names_preserve_failures_and_skips(self):
        coverage = self.coverage_for(('Run cargo nextest run', 'failure'), ('Run ./gradlew testDebugUnitTest', 'skipped'))
        self.assertEqual(coverage, '0 verification steps succeeded; 1 skipped/out of scope; 1 pending/failed')

    def test_runner_scripts_and_acronym_suites_are_separate_words(self):
        for name in ('Run python runtests.py', 'Run gotestsum ./...', 'APITests', 'UITests',
                     'Run ctest3 --output-on-failure', 'Run nosetests3', 'Run CTest12.exe'):
            with self.subTest(name=name):
                coverage = self.coverage_for((name, 'failure'), (name, 'skipped'))
                self.assertEqual(coverage, '0 verification steps succeeded; 1 skipped/out of scope; 1 pending/failed')

    def test_compound_runner_executables_and_build_targets_keep_outcomes(self):
        for name in ('Run vendor/bin/paratest', 'Run make kselftest', 'Run ./bin/projecttests',
                     'Run make -C linux kselftest', 'Run make -j4 kselftest', 'Run npx testcafe chrome e2e/',
                     'Run php vendor/bin/paratest', 'Run sudo make kselftest', 'Run npx testem ci', 'Run testr run',
                     'Run paratest --processes=4', 'Run paratest'):
            for label in (name, name.removeprefix('Run ')):
                with self.subTest(label=label):
                    coverage = self.coverage_for((label, 'failure'), (label, 'skipped'))
                    self.assertEqual(coverage, '0 verification steps succeeded; 1 skipped/out of scope; 1 pending/failed')

    def test_setup_clauses_and_pipelines_can_also_execute_verification(self):
        for label in ('Install dependencies and run pytest', 'Install dependencies and test',
                      'Install dependencies then pytest', 'Install dependencies, run pytest',
                      'Install dependencies + run tests', 'Install dependencies then npm test',
                      'Install packages and go test', 'Install dependencies then python -m unittest',
                      'Execute paratest --processes=4', 'Install dependencies then ctest --output-on-failure',
                      'Install packages then vitest', 'Run cat packages.txt | xargs go test',
                      'Run cd app && paratest --processes=4', 'Run cd app; paratest'):
            with self.subTest(label=label):
                coverage = self.coverage_for((label, 'failure'), (label, 'skipped'))
                self.assertEqual(coverage, '0 verification steps succeeded; 1 skipped/out of scope; 1 pending/failed')

    def test_latest_within_a_build_target_does_not_hide_a_skip(self):
        coverage = self.coverage_for(('Run ./gradlew fetchLatestRelease', 'success'), ('Run pytest', 'skipped'))
        self.assertEqual(coverage, '0 verification steps succeeded; 1 skipped/out of scope; 0 pending/failed')

    def test_installing_a_runner_is_not_running_it(self):
        coverage = self.coverage_for(('Run npm install supertest', 'success'), ('Run npm ci', 'success'),
                                     ('Run npm --prefix core install supertest', 'success'),
                                     ('Run cargo install cargo-nextest --locked', 'success'),
                                     ('Run go install gotest.tools/gotestsum@latest', 'success'),
                                     ('Run pip install pytest', 'success'), ('Run npm test', 'skipped'))
        self.assertEqual(coverage, '0 verification steps succeeded; 1 skipped/out of scope; 0 pending/failed')
        coverage = self.coverage_for(('Run npm install supertest && npm test', 'failure'))
        self.assertEqual(coverage, '0 verification steps succeeded; 0 skipped/out of scope; 1 pending/failed')

    def test_uploaded_results_do_not_hide_skipped_command(self):
        coverage = self.coverage_for(('Run ./bin/projecttests', 'skipped'),
                                     ('Upload reports/projecttests.xml', 'success'),
                                     ('Upload reports/test-results.xml', 'success'),
                                     ('Upload logs and test-results.xml', 'success'),
                                     ('Run cp reports/project_tests.xml out/', 'success'),
                                     ('Run sudo cp reports/round_trip.xml out/', 'success'),
                                     ('Run sudo -u runner /bin/cp -R tests/ out/', 'success'),
                                     ('Run tar -czf results.tgz reports/round_trip.xml', 'success'),
                                     ('Run /usr/bin/cp reports/round_trip.xml out/', 'success'),
                                     ('Run sudo -u runner /bin/cp reports/round_trip.xml out/', 'success'),
                                     ('Run cp reports/projecttests.xml out/', 'success'))
        self.assertEqual(coverage, '0 verification steps succeeded; 1 skipped/out of scope; 0 pending/failed')

    def test_descriptive_suite_and_preparation_labels_preserve_their_meaning(self):
        for prefix in ('', 'Run '):
            with self.subTest(prefix=prefix):
                coverage = self.coverage_for((prefix + 'Install dependencies for tests', 'success'),
                                             (prefix + 'Cache invalidation tests', 'failure'))
                self.assertEqual(coverage, '0 verification steps succeeded; 0 skipped/out of scope; 1 pending/failed')

    def test_file_commands_and_artifact_generation_do_not_count_as_suites(self):
        coverage = self.coverage_for(('Run mkdir -p tests', 'success'),
                                     ('Run python scripts/generate_attestations.py', 'success'),
                                     ('Cache invalidation tests (Linux)', 'failure'), ('Run pytest', 'skipped'))
        self.assertEqual(coverage, '0 verification steps succeeded; 1 skipped/out of scope; 1 pending/failed')

    def test_test_collection_path_is_not_a_report(self):
        name = 'Run newman run tests/api.postman_collection.json'
        coverage = self.coverage_for((name, 'failure'), (name, 'skipped'))
        self.assertEqual(coverage, '0 verification steps succeeded; 1 skipped/out of scope; 1 pending/failed')

    def test_cache_suite_is_distinct_from_cache_and_publish_actions(self):
        coverage = self.coverage_for(
            ('Cache invalidation tests', 'failure'), ('Cache pytest dependencies', 'success'),
            ('Run actions/cache@v4', 'success'), ('Run EnricoMi/publish-unit-test-result-action@v2', 'success'),
            ('Run pytest', 'skipped'))
        self.assertEqual(coverage, '0 verification steps succeeded; 1 skipped/out of scope; 1 pending/failed')

    def test_action_reference_followed_by_a_check_is_not_an_orphan_hook(self):
        coverage = self.coverage_for(('Post actions/test@v1', 'success'), ('Post org/api@v2 smoke tests', 'failure'))
        self.assertEqual(coverage, '0 verification steps succeeded; 0 skipped/out of scope; 1 pending/failed')

    def test_reversed_hook_labels_do_not_hide_standalone_verifications(self):
        label = ('Release tests', 'success')
        for pair in ((label, ('Pre release tests', 'failure')), (('Post release tests', 'failure'), label)):
            with self.subTest(pair=pair):
                self.assertEqual(self.coverage_for(*pair),
                                 '1 verification steps succeeded; 0 skipped/out of scope; 1 pending/failed')

    def test_post_setup_needs_a_matching_action_to_count_as_cleanup(self):
        post = ('Post setup smoke tests', 'failure')
        self.assertEqual(self.coverage_for(post),
                         '0 verification steps succeeded; 0 skipped/out of scope; 1 pending/failed')
        self.assertEqual(self.coverage_for(('Setup smoke tests', 'skipped'), post),
                         '0 verification steps succeeded; 1 skipped/out of scope; 0 pending/failed')

    def test_standalone_pre_and_post_checks_are_not_action_hooks(self):
        coverage = self.coverage_for(
            ('Pre release tests', 'skipped'), ('  PRE Custom smoke', 'success'), ('Custom smoke', 'success'),
            ('Post custom smoke', 'success'), ('Post deployment smoke tests', 'failure'))
        self.assertEqual(coverage, '1 verification steps succeeded; 1 skipped/out of scope; 1 pending/failed')

    def test_verification_labels_retain_their_outcomes(self):
        coverage = self.coverage_for(
            ('Run unit tests', 'success'), ('python -m unittest', 'skipped'), ('Run smoke', 'failure'),
            ('Compose renders', 'success'), ('Scripts parse', 'success'), ('Native backup and restore round trip', None))
        self.assertEqual(coverage, '3 verification steps succeeded; 1 skipped/out of scope; 2 pending/failed')

    def test_job_with_only_setup_and_cleanup_has_no_verification_steps(self):
        coverage = self.coverage_for(
            ('Set up job', 'success'), ('  pRe Run smoke', 'success'), ('POST Run tests', 'success'),
            ('Post actions/test@v1', 'success'), ('Post checkout', 'success'))
        self.assertEqual(coverage, 'no verification steps reported')

    def test_failure_annotation_is_bounded_data_and_credentials_are_redacted(self):
        call = Mock(return_value=[{'path': 'source.py', 'start_line': 12, 'message': 'AssertionError: expected 2; token=private-fixture'}])
        detail = github.diagnostics(call, 'https://api.github.com/repos/synthetic/project',
                    {'id': 7, 'output': {'annotations_count': 1, 'summary': 'Synthetic test failure'}}, 'synthetic')
        self.assertIn('source.py:12:', detail[1]); self.assertIn('token=[redacted]', detail[1])
        self.assertNotIn('private-fixture', str(detail))
