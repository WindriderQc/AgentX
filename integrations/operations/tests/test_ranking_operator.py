from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ranking_operator as op
import ranking_plan as plan

HOST = 'http://executor.invalid'
SHARED = 'http://shared.invalid'
TARGET = dict(id='a', model='candidate', host=HOST, mode='on', prior={'old': 16},
              digest='candidate-digest', priority=0)
PIN = dict(model='resident', host=SHARED, hostId='primary', context=8192, runtime='stable', digest='exact')
CONTRACT = dict(num_ctx=8192, artifact=dict(host=SHARED, hostId='primary', model='resident',
                                           runtimeFingerprint='stable', digest='exact'))
SETTINGS = dict(host=SHARED, model='resident', num_ctx=8192, num_predict=800, timeout=60000, seed=7,
                temperature=0.1, think=False, max_retries=2)
QUALIFICATION = dict(artifact=CONTRACT['artifact'], escalation=None, settings=dict(
    numCtx=8192, numPredict=800, timeoutMs=60000, temperature=0.1, seed=7,
    maxRetries=2, votingCount=1, responseCharBudget=None, think=False))
JUDGE = dict(qualified=False, record='failed', key='contract', settings=SETTINGS, contract=CONTRACT)
GOOD = dict(JUDGE, qualified=True, categories=['math'], record='passed')
CFG = dict(actor='test', ssh='local', wrapper='/bin/test', bucket='/tmp/test', key='ranking',
           origin='https://test.invalid', targets=[TARGET], judge=PIN, scorer='v1', references='ref',
           referenceCount=3, maxJudgeTokens=1024, maxJudgeTimeout=60000, strictPilotRecord='failed',
           source=dict(type='coding', ref='session'), execution={'on': dict(force_num_ctx=1024, think=True,
                                                                          repeats=1, early_stop_enabled=False)})
STRICT = dict(_id='math', level=1, category='math', evaluation_authority='deterministic', expected_answer='1',
              deterministic_scoring=dict(type='numeric', strict=True))
CATALOG = dict(prompts=[STRICT, dict(STRICT, _id='next', level=2),
                        dict(STRICT, _id='other', evaluation_authority='judge')],
               prompt_suites=[dict(id='ranking-v2', prompt_ids=['other'], available=True)])
OLD = {'old': dict(catalogProgress=dict(covered=16))}
ROW = dict(catalogProgress=dict(covered=1, canComplete=True))
RUN = dict(target='a', count=1, seconds=6, hold=False, cohort='new', strict=True,
           judgeKey='contract', prompts=['math'], covered=1)


def record(**changes):
    return dict(dict(id='failed', qualified=False, failed=['attention'], metrics=dict(scored=3),
                     current=dict(status='unqualified', decisive_record_id='failed'), scorer_version='v1',
                     reference_fingerprint='ref', reference_count=3, reference_source='authored_calibration_set',
                     qualification_contract_fingerprint='contract', qualification_contract=QUALIFICATION,
                     judge_config=dict(SETTINGS, execution_contract=CONTRACT)), **changes)


def registry(*items):
    return dict(scorer_version='v1', reference_fingerprint='ref', criteria={'mae_max': 0.8}, records=list(items))


def preview(path):
    from urllib.parse import parse_qsl, urlsplit
    data = dict(parse_qsl(urlsplit(path).query))
    size = int(data.pop('limit'))
    return dict(data, limit=size, token='exact', testCount=size, covered=1, total=3)


@patch('ranking_plan.ready', return_value=None)
def propose(_, rows=OLD, runs=(), judge=JUDGE, get=preview, target=TARGET):
    return plan.propose(CFG, target, judge, CATALOG, rows, runs, get)


class PolicyTests(unittest.TestCase):
    def test_regraded_answers_never_change_generation_progress(self):
        def group(cohort, covered):
            head = dict(reasoningMode=TARGET['mode'], catalogProgress=dict(covered=covered, canComplete=True))
            return dict(qualityCohortFingerprint=cohort, groups=[
                dict(model=TARGET['model'], host=TARGET['host'], headline=head)])

        def get(path):
            from urllib.parse import parse_qs, urlsplit
            if parse_qs(urlsplit(path).query).get('evidence') == ['generations']:
                return dict(series=[group('old', 16), group('new', 1)])
            return dict(series=[group('regraded', 2), group('new', 1)])

        for cloud in (False, True):
            rows = plan.rows_for(plan.leaderboard(get, cloud), TARGET)
            self.assertEqual(set(rows), {'old', 'new'})
            line = propose(rows=rows, runs=[RUN], judge=GOOD)
            self.assertEqual(line['status'], 'ready')
            self.assertEqual(line['covered'], 1)
            self.assertEqual(line['body']['completion']['cohort'], 'new')

    def test_attention_failure_can_only_seed_strict_checks(self):
        self.assertEqual(plan.choose_judge(CFG, registry(record())), JUDGE)
        row = propose()
        self.assertEqual(row['body']['prompt_ids'], ['math'])
        self.assertIs(row['body']['execution_config']['think'], True)
        self.assertIs(row['body']['judge_config']['think'], False)
        self.assertEqual(row['covered'], 0)
        self.assertEqual(row['body']['multi_judge'], 'off')

    def test_stale_settings_failed_and_partial_verdicts(self):
        passed = record(id='good', qualified=True, failed=[],
                        current=dict(status='qualified', decisive_record_id='good'))
        self.assertTrue(plan.choose_judge(CFG, registry(record(), passed))['qualified'])
        for overrides in (dict(current={'status': 'qualified', 'decisive_record_id': 'different'}),
                          dict(reference_count=2), dict(metrics=dict(scored=2)), dict(scorer_version='v0'),
                          dict(judge_config=dict(passed['judge_config'], num_ctx=512)),
                          dict(judge_config=dict(passed['judge_config'], voting_count=3)),
                          dict(judge_config=dict(passed['judge_config'], num_predict=4096)),
                          dict(judge_config=dict(passed['judge_config'], execution_contract=dict(
                              CONTRACT, artifact=dict(CONTRACT['artifact'], runtimeFingerprint='stale'))))):
            self.assertIsNone(plan.choose_judge(CFG, registry(dict(passed, **overrides))))
        with self.assertRaises(ValueError):
            plan.choose_judge(CFG, dict(registry(passed), scorer_version='v2'))

    def test_excludes_semantic_abstention_and_fallback(self):
        for extra in (dict(strict=False), dict(semantic_validator='numeric_answer'), dict(validator='other'),
                      dict(type='none')):
            item = dict(STRICT, deterministic_scoring=dict(STRICT['deterministic_scoring'], **extra))
            self.assertEqual(plan.strict_questions({'prompts': [item]}), [])
        for extra in (dict(scoring_plan='hybrid'), dict(scoring_plan='llm_judge'),
                      dict(validator='semantic'), dict(semantic_validator='other'), dict(expected_answer=0)):
            self.assertFalse(plan.strict_question(dict(STRICT, **extra)))
        self.assertTrue(plan.strict_question(dict(STRICT, scoring_plan='deterministic', expected_answer='0')))

    def test_exact_approved_contract_only(self):
        cfg = dict(CFG, judge=dict(PIN, qualificationContract='contract'))
        good = record(id='passed', qualified=True, failed=[],
                      current=dict(status='qualified', decisive_record_id='passed'))
        self.assertTrue(plan.choose_judge(cfg, registry(good))['qualified'])
        for changes in (dict(qualification_contract_fingerprint='other'),
                        dict(judge_config=dict(good['judge_config'], temperature=0)),
                        dict(qualification_contract=dict(QUALIFICATION, artifact=dict(CONTRACT['artifact'], digest='other')))):
            self.assertIsNone(plan.choose_judge(cfg, registry(dict(good, **changes))))

    def test_category_decision_uses_selected_record_and_current_threshold(self):
        good = record(id='passed', qualified=True, failed=[],
                      current=dict(status='qualified', decisive_record_id='passed'))
        listed = registry(record(), good)
        first = dict(id='a', category='math', abs_diff=0.6, scoring_method='decomposed')
        second = dict(first, id='b', abs_diff=1.0)
        third = dict(first, id='c', category='coding', scoring_method='executable')
        detail = dict(good, cases=[first, second, third])
        del detail['current']
        get = Mock(return_value=detail)
        self.assertEqual(plan.validated_categories(get, listed, GOOD), ['math'])
        get.assert_called_once_with(plan.API+'judge/qualifications/passed')
        for diff in (dict(abs_diff=1.1), dict(abs_diff=None), dict(attention_passed=False),
                     dict(identity_case=True, identity_full_marks=False), dict(error='interrupted')):
            get.return_value = dict(detail, cases=[first, dict(second, **diff), third])
            self.assertEqual(plan.validated_categories(get, listed, GOOD), [])
        for stale in (dict(id='other'), dict(cases=[first, first, third]), dict(cases=[first]),
                      dict(qualification_contract_fingerprint='other')):
            get.return_value = dict(detail, **stale)
            with self.assertRaisesRegex(ValueError, 'qualification detail'):
                plan.validated_categories(get, listed, GOOD)

    def test_only_independent_judge_for_the_entire_series(self):
        related = dict(TARGET, model='org/Resident2:latest')
        self.assertEqual(propose(target=related, judge=GOOD)['status'], 'same judge family')
        self.assertEqual(propose(target=related)['body']['prompt_ids'], ['math'])
        self.assertEqual(propose(target=dict(TARGET, model='org/3b'), judge=GOOD)['status'], 'unknown model family')
        get = Mock(side_effect=AssertionError('do not request a token'))
        self.assertEqual(propose(rows=dict(OLD, new=ROW), runs=[RUN], get=get,
                                 judge=dict(GOOD, categories=['coding']))['status'], 'judge category unvalidated')
        self.assertEqual(propose(rows=dict(OLD, new=ROW), runs=[dict(RUN, strict=False)], get=get)['status'],
                         'judge qualification lost')
        self.assertEqual(propose(rows=dict(OLD, new=ROW), runs=[dict(RUN, strict=False)],
                                 judge=dict(GOOD, key='other'), get=get)['status'], 'judge changed')

    @patch('ranking_plan.ready', return_value=None)
    def test_inspection_rechecks_one_decisive_record_for_all_targets(self, _):
        good = record(id='passed', qualified=True, failed=[],
                      current=dict(status='qualified', decisive_record_id='passed'))
        cases = [dict(id=str(i), category='math', abs_diff=0.2, scoring_method='decomposed') for i in range(3)]
        prompts = dict(CATALOG, ranking_level_version=1, ranking_levels=[])
        prefs = [dict(hostUrl=host, pinnedModels=[dict(model=model, contextSize=8192)])
                 for host, model in [(SHARED, 'resident'), (HOST, 'candidate')]]
        cfg = dict(CFG, catalog=plan.catalog_hash(prompts), scoringProfile=plan.fingerprint({}),
                   pins={p['hostUrl']: plan.pins_of(p) for p in prefs},
                   targets=[dict(TARGET, id=k, model='candidate:' + k, prior={}) for k in ('a', 'b')])
        detail = plan.API + 'judge/qualifications/passed'
        replies = {plan.API+'prompts': prompts, plan.API+'scoring-profile': {}, plan.PINS: prefs,
                   plan.API+'judge/qualifications': registry(good), detail: dict(good, cases=cases),
                   plan.API+'generalist-leaderboard?axis=quality&series=all&reasoningMode=all&evidence=generations': dict(series=[])}
        get = Mock(side_effect=replies.__getitem__)
        def inspect():
            return [row['status'] for row in plan.inspect(cfg, get, [])]
        self.assertEqual(inspect(), ['ready', 'ready'])
        cases[0]['abs_diff'] = 9.0
        self.assertEqual(inspect(), ['judge category unvalidated'] * 2)
        replies[plan.API+'judge/qualifications'] = registry(record())
        self.assertEqual(inspect(), ['ready', 'ready'])
        self.assertEqual([c.args[0] for c in get.call_args_list].count(detail), 2)

    def test_strict_next_uses_exact_ids_then_yields(self):
        row = propose(rows=dict(OLD, new=ROW), runs=[RUN])
        self.assertEqual(row['body']['prompt_ids'], ['next'])
        self.assertNotIn('completion', row['body'])
        all_strict = dict(RUN, prompts=['math', 'next'], covered=2, count=2)
        def after_two(path):
            return dict(preview(path), covered=2)
        line = propose(rows=dict(OLD, new={'catalogProgress': dict(covered=2, canComplete=True)}),
                       runs=[all_strict], get=after_two)
        self.assertEqual(line['status'], 'awaiting qualification')

    def test_only_native_resume_when_qualified(self):
        good = GOOD
        row = propose(rows=dict(OLD, new=ROW), runs=[RUN], judge=good)
        self.assertEqual(row['body'], dict(completion=dict(model='candidate', host=HOST,
                                                           limit=2, token='exact', cohort='new')))
        row = propose(rows=dict(OLD, new=ROW), runs=[RUN], judge=dict(good, key='another'))
        self.assertIsNone(row['cohort'])
        self.assertEqual(row['covered'], 0)
        self.assertEqual(row['count'], 1)
        row = propose(rows=dict(OLD, new=ROW), runs=[dict(RUN, strict=False)], judge=dict(good, key='another'))
        self.assertEqual(row['status'], 'judge changed')

    def test_pending_or_changed_never_resubmitted(self):
        error = HTTPError('read', 409, 'pending', {}, None)
        row = propose(rows=dict(OLD, new=ROW), runs=[RUN], get=Mock(side_effect=error))
        self.assertIn('pending', row['status'])
        self.assertEqual(propose(rows=dict(OLD, other=ROW))['status'], 'ranking changed')
        self.assertEqual(propose(rows={'done': dict(catalogProgress=dict(covered=3))})['status'], 'complete')

    def test_series_holds_are_local_and_protected_host_never_runs(self):
        held = [dict(RUN, hold=True)]
        self.assertEqual(propose(runs=held)['status'], 'review receipt')
        self.assertEqual(propose(runs=held, target=dict(TARGET, id='b'))['status'], 'ready')
        self.assertEqual(propose(target=dict(TARGET, host=SHARED))['status'], 'protected')
        self.assertEqual(propose(target=dict(TARGET, model=PIN['model']))['status'], 'self-judging')

    def test_reservation_and_uncertainty(self):
        at = op.now()
        line = dict(hosts=[SHARED, HOST])
        job = dict(id='busy', state='reserved', hosts=[SHARED],
                   reservation=dict(start=op.iso(at), end=op.iso(at + op.timedelta(minutes=5))))
        self.assertEqual(op.conflicts(line, [job], at, 12), 'busy')
        later = at + op.timedelta(hours=1)
        self.assertIsNone(op.conflicts(line, [job], later, 12))
        self.assertEqual(op.conflicts(line, [dict(job, state='uncertain')], later, 12), 'busy')
        self.assertIsNone(op.conflicts(line, [dict(job, hosts=['http://free.invalid'])], at, 12))


class OperatorTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        directory = Path(temp.name)
        (directory / 'receipts').mkdir()
        op.write(directory / 'plan.json', CFG)
        self.o = op.Operator(directory)
        self.o.report = Mock()
        self.o.tag = 'ranking-' + 'b' * 32
        self.o.queue = Mock()
        self.o.queue.receipt_ref.side_effect = lambda name: '/tmp/test/' + name
        self.line = propose()
        self.job = dict(key=self.o.tag, id='request', dispatchId='dispatch', state='dispatching',
                        hosts=self.line['hosts'], dispatchedAt=op.iso(),
                        executor=dict(receiptRef=self.o.queue.receipt_ref(self.o.path('receipt').name)))
        self.snapshot = patch('ranking_operator.snapshot', return_value=dict(clear=True)).start()
        self.addCleanup(patch.stopall)

    def test_immutable_fence(self):
        path = self.o.path('sent')
        op.write(path, {'dispatchId': 'first'})
        with self.assertRaises(FileExistsError):
            op.write(path, {'dispatchId': 'second'})
        self.assertEqual(op.read(path)['dispatchId'], 'first')

    def test_stop_after_reservation_withdraws_without_dispatch(self):
        def call(action, job=None, **kwargs):
            entry = op.read(self.o.path('request'))
            positions = dict(submit='requested', reserve='reserved', show='reserved', cancel='cancelled')
            if action == 'reserve':
                self.o.stop.touch()
            return dict(entry, id='queued', state=positions[action])
        self.o.queue.call.side_effect = call
        self.o.api = Mock()
        with patch('ranking_operator.inspect', return_value=[self.line]):
            self.o.start(self.line, [])
        self.assertEqual([c.args[0] for c in self.o.queue.call.call_args_list],
                         ['submit', 'reserve', 'show', 'cancel'])
        self.assertEqual(self.o.ledger(), ([], []))
        self.o.api.assert_not_called()

    def test_lost_launch_read_only_even_with_stop(self):
        for part, obj in [('request', self.job), ('queue', self.job), ('intent', self.line),
                          ('sent', dict(dispatchId='dispatch', at=op.iso()))]:
            op.write(self.o.path(part), obj)
        self.o.stop.touch()
        self.o.queue.call.return_value = self.job
        self.o.api = Mock(return_value=dict(batches=[]))
        with self.assertRaisesRegex(ValueError, 'uncertain'):
            self.o.tick()
        self.assertTrue(all(len(c.args) == 1 for c in self.o.api.call_args_list))
        self.assertLessEqual(len(self.o.native_tag()), 50)
        self.o.api.return_value = dict(batches=[dict(_id='native', control_caller='test', host=HOST,
            models=['candidate'], total_tests=1, started_at=op.iso(), tags=[self.o.native_tag()], prompt_ids=['math'])])
        self.o.collect = Mock()
        self.o.tick()
        self.o.collect.assert_called_once_with(self.job, self.line, 'native')
        self.assertEqual([c.args[0] for c in self.o.queue.call.call_args_list], ['show', 'show'])

    def test_receipt_hash_and_latest_release_order(self):
        for letter, when in [('b', '01'), ('a', '02')]:
            self.o.tag = 'ranking-' + letter * 32
            job = dict(self.job, key=self.o.tag, state='completed', finishedAt=f'2026-01-01T00:00:{when}Z')
            op.write(self.o.path('receipt'), dict(state='completed', queueRequestId='request', dispatchId='dispatch',
                     runtimeReleased=True, receiptRef=job['executor']['receiptRef'], after=dict(clear=True),
                     progress=dict(RUN, covered=int(when))))
            job['releaseReceipt'] = dict(receiptSha256=op.digest(self.o.path('receipt')), operationId='dispatch',
                                         receiptRef=job['executor']['receiptRef'])
            for part in ('request', 'queue', 'final'):
                op.write(self.o.path(part), job)
        self.assertEqual([r['covered'] for r in self.o.ledger()[0]], [1, 2])
        with self.o.path('receipt').open('a') as f:
            f.write(' ')
        with self.assertRaisesRegex(ValueError, 'release'):
            self.o.ledger()

    def test_native_release_and_strict_violations(self):
        batch = dict(_id='native', control_caller='test', models=['candidate'], host=HOST, total_tests=1,
                     status='completed', judge_status='completed', authority_state='authoritative',
                     quality_cohort_fingerprint='new', prompt_ids=['math'], failed=0, judge_failed=0,
                     execution_config=dict(think=True), judge_config=dict(SETTINGS, execution_contract=CONTRACT),
                     inference_contract_campaign=dict(candidates=[dict(artifactDigest=TARGET['digest'])]))
        head = dict(reasoningMode='on', catalogProgress=dict(covered=1, total=3, graded=1, budgetOnly=0))
        series = [dict(qualityCohortFingerprint='new', groups=[dict(host=HOST, model='candidate', headline=head)])]
        self.o.receipt = Mock()
        for held, scoring, violation in [([HOST], 'deterministic', False), ([HOST], 'decomposed', True),
                                         ([HOST, SHARED], 'deterministic', True)]:
            events = [dict(event='benchmark_claim_' + status, batchId='native',
                           details=dict(hosts=held, requested=[HOST, SHARED])) for status in ('acquired', 'released')]
            self.o.api = Mock(side_effect=[dict(batch, results=[dict(scoring_method=scoring)]),
                                           dict(timeline=events), dict(series=series)])
            self.o.collect(self.job, self.line, 'native')
            self.assertEqual(self.o.receipt.call_args.kwargs['violation'], violation)
            self.assertEqual(self.o.receipt.call_args.kwargs['progress']['hold'], violation)

    def test_ambiguous_error_never_proves_non_dispatch(self):
        path = self.o.path('http')
        for code, msg, expected in [
                (409, '{"status":"error","error":"Another batch is already running"}', False),
                (503, '{"status":"error","code":"EXECUTION_HOST_PROFILING"}', False),
                (409, '{"status":"error","error":"Another batch is already running","active_batch":{"id":"x"}}', True)]:
            op.write(path, dict(status=code, detail=msg), replace=True)
            self.assertEqual(bool(self.o.known_conflict(self.line)), expected)

    def test_external_stop_prevents_arming(self):
        old = self.o.root / 'existing-stop'
        self.o.config['stopFile'] = str(old)
        old.touch()
        self.o.tick()
        self.o.report.assert_called_once_with('stopped')
        self.o.queue.call.assert_not_called()

    def test_budget_only_strict_pilot_does_not_repeat(self):
        row = dict(catalogProgress=dict(covered=1, budgetOnly=1, canComplete=False))
        get = Mock(side_effect=AssertionError('no native preview for an ungraded series'))
        proposal = propose(rows=dict(OLD, new=row), runs=[RUN], get=get)
        self.assertEqual(proposal['body']['prompt_ids'], ['next'])
        proposal = propose(rows=dict(OLD, new=row), runs=[RUN], get=get, judge=GOOD)
        self.assertEqual(proposal['status'], 'series not resumable')
        row['catalogProgress']['canComplete'] = True
        proposal = propose(rows=dict(OLD, new=row), runs=[RUN], judge=GOOD)
        self.assertEqual(proposal['body']['completion']['token'], 'exact')

    def test_one_dispatch_and_recovery_after_lost_finish(self):
        calls = []
        live = {}

        def queue(action, job=None, **kwargs):
            calls.append(action)
            if action == 'submit':
                live.update(op.read(kwargs['file']), id='request', state='requested')
            if action == 'reserve':
                live.update(state='reserved', reservation={'end': op.iso(op.now() + op.timedelta(minutes=5))})
            if action == 'begin-operator':
                live.update(state='dispatching', dispatchId='dispatch', dispatchedAt=op.iso())
            if action == 'finish-operator':
                live.update(state='completed', finishedAt=op.iso(), releaseReceipt=dict(
                    operationId='dispatch', receiptSha256=op.digest(kwargs['file']),
                    receiptRef=live['executor']['receiptRef']))
                raise TimeoutError('lost response')
            return dict(live)

        def collect(job, line, batch_id):
            self.assertEqual(batch_id, 'native')
            self.assertTrue(self.o.path('sent').exists())
            self.o.receipt(job, 'completed', {'clear': True}, progress=RUN, batch=batch_id)

        self.o.queue.call.side_effect = queue
        self.o.queue.jobs.return_value = []
        self.o.api = Mock(return_value=dict(batch_id='native'))
        self.o.collect = collect
        with patch('ranking_operator.inspect', return_value=[self.line]):
            with self.assertRaises(TimeoutError):
                self.o.tick()
            self.o.tick()
            self.o.tick()
        self.o.api.assert_called_once()
        self.assertLessEqual(len(self.o.api.call_args.args[1]['tags'][1]), 50)
        self.assertEqual(calls, ['submit', 'reserve', 'begin-operator', 'finish-operator', 'show'])
        self.assertEqual(self.o.ledger()[0][0]['covered'], 1)
        self.assertEqual(self.o.report.call_args.args[0], 'cooldown')


    def test_previous_pilot_duration_is_optional_and_cached_by_batch(self):
        pilot = dict(RUN, tag=self.o.tag, seconds=120, batch='native')
        events = [dict(batchId='native', event=kind, time_since_start_ms=at)
                  for kind, at in [('test_start', 40000), ('test_complete', 40500),
                                   ('judge_complete', 41000), ('benchmark_claim_released', 95000)]]
        self.o.api = Mock(side_effect=[TimeoutError('read failed'), {'timeline': events}, {'timeline': events}])
        sample = dict(pilot)
        self.o.recover_timing(sample, preview=True)
        self.assertEqual(plan.batch_size([sample]), 1)
        self.o.recover_timing(sample, preview=True)
        self.assertEqual(plan.batch_size([sample]), 4)
        self.assertFalse(self.o.path('timing').exists())
        self.o.recover_timing(dict(pilot), preview=False)
        self.o.recover_timing(pilot, preview=False)
        self.assertEqual(self.o.api.call_count, 3)
        self.assertEqual(pilot['activeSeconds'], 1)
        self.assertFalse(self.o.path('receipt').exists())


class SizingTests(unittest.TestCase):
    def test_fixed_cost_only_once(self):
        self.assertEqual(plan.batch_size([]), 1)
        self.assertEqual(plan.batch_size([dict(RUN, seconds=110)]), 1)
        self.assertEqual(plan.batch_size([dict(RUN, seconds=110, activeSeconds=2)]), 4)
        self.assertEqual(plan.batch_size([dict(RUN, seconds=230, activeSeconds=10)]), 2)
        self.assertEqual(plan.batch_size([dict(RUN, seconds=250, activeSeconds=2)]), 1)
        self.assertEqual(plan.batch_size([dict(RUN, seconds=150, activeSeconds=140)]), 1)

    def test_incomplete_or_foreign_timeline_never_accelerates(self):
        events = [dict(batchId='test', event=event, time_since_start_ms=at)
                  for event, at in [('test_start', 40000), ('test_complete', 40500),
                                    ('judge_complete', 41000), ('benchmark_claim_released', 95000)]]
        self.assertEqual(plan.active_seconds(events, 'test', 1), 1)
        self.assertIsNone(plan.active_seconds(events, 'other', 1))
        self.assertIsNone(plan.active_seconds(events, 'test', 2))
        self.assertIsNone(plan.active_seconds(events[:-1], 'test', 1))
        self.assertIsNone(plan.active_seconds(events + events, 'test', 1))
