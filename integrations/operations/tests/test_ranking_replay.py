"""Offline historical grading tests. No live judge or native scheduler."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_ranking_operator import CFG as BASE, GOOD as QUALIFIED, HOST, PIN, SHARED, STRICT, TARGET, op, plan
from test_ranking_operator import record, registry
from test_ranking_subscription import BROKER, ENTRY

CFG = dict(BASE, scorer='3.0.0')
GOOD = dict(QUALIFIED, record='1'*24, key='b'*64)


def prompt_id(i):
    return f'{i:024x}'


def source(i, lane=0):
    return dict(resultId=prompt_id(i + 1000 * lane), batchId='b' * 24, promptId=prompt_id(i),
                promptFingerprint=f'{i:064x}', cohort=f'{lane:064x}', host=HOST,
                model='candidate:é' if not lane else 'alternate', think=lane == 2,
                responseSha256=f'{i + 1000 * lane:064x}')


def cloud(*questions, hold=False):
    return dict(target=ENTRY['id'], subscriptionFingerprint=ENTRY['subscription']['fingerprint'],
                prompts=list(map(prompt_id, questions)), hold=hold)


def released(line, seconds=15):
    return dict(target=plan.REPLAY, hold=False, replayFingerprint=line['replayFingerprint'],
                sourceIds=[s['resultId'] for s in line['body']['sources']], count=line['count'], seconds=seconds)


def config(sources):
    policy = dict(scorerVersion=CFG['scorer'], qualificationId=GOOD['record'],
                  qualificationFingerprint=GOOD['key'], sources=sources)
    return dict(CFG, replay=policy, judge=dict(PIN, qualificationContract=GOOD['key']))


def catalog(n):
    prompts = [dict(STRICT, _id=prompt_id(i), evaluation_authority='judge') for i in range(n)]
    return dict(prompts=prompts, ranking_level_version=1, ranking_levels=[],
                prompt_suites=[dict(id='ranking-v2', available=True, prompt_ids=[p['_id'] for p in prompts])])


class ReplaySelection(unittest.TestCase):
    def test_anchor_order_three_series_no_duplicates_and_no_regeneration(self):
        sources = [source(i, lane) for lane in range(3) for i in range(165) if lane < 2 or i < 163]
        cfg, prompts = config(sources), catalog(165)
        history = [cloud(i, hold=True) for i in range(48)] + [cloud(8, 3)]
        ids = []
        while True:
            line = plan.replay_proposal(cfg, GOOD, prompts, history)
            self.assertEqual(line['covered'], len(ids))
            if line['status'] == 'complete':
                break
            self.assertEqual(line['status'], 'ready')
            self.assertEqual(line['hosts'], [SHARED])
            self.assertEqual(set(line['body']), set(cfg['replay']))
            self.assertEqual(line['count'], min(4 if ids else 1, 493 - len(ids)))
            ids.extend(s['resultId'] for s in line['body']['sources'])
            history.append(released(line))
            if len(ids) == 1:
                history.append(cloud(12))
        self.assertEqual(ids[:9], [source(i, lane)['resultId'] for i in (8, 3, 12) for lane in range(3)])
        self.assertEqual(len(ids), 493)
        self.assertEqual(set(ids), {s['resultId'] for s in sources})

    def test_reasoning_is_explicit_sealed_and_requires_judge_coverage(self):
        cfg, prompts = config([source(0), source(1)]), catalog(2)
        initial = plan.replay_proposal(cfg, GOOD, prompts, [])
        cfg['replay']['purpose'] = 'numeric-reasoning-v2'
        self.assertEqual(plan.replay_proposal(cfg, GOOD, prompts, [])['status'], 'blind reasoning judge unqualified')
        probe = Mock(return_value={'status': 'qualified', 'requestId': 'qualified'})
        line = plan.replay_proposal(cfg, GOOD, prompts, [], get=probe)
        probe.assert_called_once_with(plan.API + 'judge/qualifications/' + GOOD['record'] + '/blind-reasoning')
        self.assertEqual(line['body']['purpose'], 'numeric-reasoning-v2')
        self.assertNotEqual(line['replayFingerprint'], initial['replayFingerprint'])
        self.assertEqual(plan.replay_proposal(cfg, GOOD, prompts, [released(initial)])['status'], 'replay plan changed')
        with patch('ranking_plan.strict_question', return_value=True):
            refused = plan.replay_proposal(cfg, dict(GOOD, categories=[]), prompts, [])
            self.assertEqual(refused['status'], 'replay judge category unvalidated')
        for value in ('', None, 'unknown'):
            cfg['replay']['purpose'] = value
            self.assertEqual(plan.replay_proposal(cfg, GOOD, prompts, [])['status'], 'invalid replay sources')

    def test_reject_drift_and_slow_judge(self):
        cfg, prompts = config([source(i) for i in range(4)]), catalog(4)
        line = plan.replay_proposal(cfg, GOOD, prompts, [])
        run = released(line, 110)
        self.assertEqual(plan.replay_proposal(cfg, GOOD, prompts, [run])['count'], 1)
        for judge in (None, dict(GOOD, record='other'), dict(GOOD, key='other'), dict(GOOD, qualified=False),
                      dict(GOOD, categories=[])):
            self.assertNotEqual(plan.replay_proposal(cfg, judge, prompts, [])['status'], 'ready')
        for changes in (dict(responseSha256='bad'), dict(model='Resident4'), dict(think=1), dict(host='x' * 513),
                        dict(promptId=prompt_id(8)), dict(resultId=source(1)['resultId']), dict(payload='extra')):
            altered = config([dict(source(0), **changes), source(1)])
            self.assertNotEqual(plan.replay_proposal(altered, GOOD, prompts, [])['status'], 'ready')
        for history in ([run, run], [dict(run, sourceIds=['unknown'])], [dict(run, replayFingerprint='changed')],
                        [dict(run, hold=True)]):
            self.assertNotEqual(plan.replay_proposal(cfg, GOOD, prompts, history)['status'], 'ready')

    def test_replay_turn_preserves_existing_subscription_and_local_rotation(self):
        prefs = [dict(hostUrl=h, pinnedModels=[dict(model=m, contextSize=8192)])
                 for h, m in [(SHARED, PIN['model']), (HOST, TARGET['model'])]]
        prompts = catalog(3)
        local = dict(TARGET, prior={}, priority=1)
        cfg = dict(config([source(i) for i in range(3)]), targets=[ENTRY, local], pins={
            p['hostUrl']: plan.pins_of(p) for p in prefs}, catalog=plan.catalog_hash(prompts),
            scoringProfile=plan.fingerprint({}))
        responses = {plan.PINS: prefs, plan.API+'prompts': prompts, plan.API+'scoring-profile': {},
                     plan.API+'judge/qualifications': {}, plan.API+'targets': BROKER,
                     plan.API+'generalist-leaderboard?axis=quality&series=all&reasoningMode=all&evidence=generations&includeCloud=true':
                         dict(series=[])}
        with patch('ranking_plan.ready', return_value=None), patch('ranking_plan.choose_judge', return_value=dict(GOOD)), \
                patch('ranking_plan.validated_categories', return_value=['math']):
            replay, subscription, candidate = plan.inspect(cfg, responses.__getitem__, [])
            self.assertEqual([r['id'] for r in (replay, subscription, candidate)],
                             [plan.REPLAY, ENTRY['id'], local['id']])
            run = released(replay)
            self.assertEqual([r['id'] for r in plan.inspect(cfg, responses.__getitem__, [run])],
                             [ENTRY['id'], local['id'], plan.REPLAY])
            self.assertEqual(plan.ordered_targets(cfg['targets'], [cloud(1), run]), [local, ENTRY])
            failed = dict(run, hold=True)
            rows = plan.inspect(cfg, responses.__getitem__, [failed, dict(target='earlier')])
            self.assertEqual([r['status'] for r in rows], ['review replay receipt', 'ready', 'ready'])


class ReplayQualification(unittest.TestCase):
    def setUp(self):
        prefs = [dict(hostUrl=SHARED, pinnedModels=[dict(model=PIN['model'], contextSize=PIN['context'])])]
        prompts = catalog(3)
        self.cfg = dict(config([source(i) for i in range(3)]), targets=[ENTRY],
                        pins={SHARED: plan.pins_of(prefs[0])}, catalog=plan.catalog_hash(prompts),
                        scoringProfile=plan.fingerprint({}))
        self.old = GOOD['record']
        self.new = '2' * 24
        self.latest = '3' * 24
        self.base = plan.API + 'judge/qualifications'
        self.detail = record(id=self.old, judge_host=SHARED, judge_model=PIN['model'], judge_digest=PIN['digest'],
                             scorer_version=CFG['scorer'], qualification_contract_fingerprint=GOOD['key'],
                             qualified=True, failed=[], cases=[dict(id=str(i), category='math',
                             abs_diff=0.2, scoring_method='decomposed') for i in range(3)])
        del self.detail['current']
        self.summary = dict(self.detail, id=self.new, current=dict(status='qualified', decisive_record_id=self.new))
        del self.summary['cases']
        self.replies = {plan.PINS: prefs, plan.API+'prompts': prompts, plan.API+'scoring-profile': {},
                        plan.API+'targets': BROKER, self.base+'/'+self.old: self.detail,
                        self.base+'/'+self.new: dict(self.detail, id=self.new),
                        plan.API+'generalist-leaderboard?axis=quality&series=all&reasoningMode=all&evidence=generations&includeCloud=true':
                            dict(series=[])}
        self.get = Mock(side_effect=self.replies.__getitem__)

    def inspect(self, summary, history=()):
        self.replies[self.base] = dict(registry(summary), scorer_version=CFG['scorer'])
        with patch('ranking_plan.ready', return_value=None):
            return {line['id']: line for line in plan.inspect(self.cfg, self.get, history)}

    def incomplete(self, decisive):
        return dict(self.summary, id=self.latest, qualified=False, failed=['incomplete'], metrics=dict(scored=2),
                    current=dict(status='qualified', decisive_record_id=decisive))

    def test_incomplete_run_uses_the_registrys_decisive_pass(self):
        row = self.inspect(self.incomplete(self.old))[plan.REPLAY]
        self.assertEqual(row['body']['qualificationId'], self.old)
        self.assertEqual(row['judge']['record'], self.old)
        self.assertEqual([c.args[0] for c in self.get.call_args_list if c.args[0].startswith(self.base+'/')],
                         [self.base+'/'+self.old])
        self.replies[self.base+'/'+self.old] = dict(self.detail, failed=['attention'], qualified=False)
        self.assertNotEqual(self.inspect(self.incomplete(self.old))[plan.REPLAY]['status'], 'ready')

    def test_new_pass_uses_new_dispatch_id_and_keeps_prior_approval_and_progress(self):
        previous = released(plan.replay_proposal(self.cfg, GOOD, catalog(3), []))
        for summary in (self.summary, self.incomplete(self.new)):
            self.get.reset_mock()
            row = self.inspect(summary, [previous])[plan.REPLAY]
            self.assertEqual(row['status'], 'ready')
            self.assertEqual(row['body']['qualificationId'], self.new)
            self.assertEqual(row['body']['sources'], [source(1), source(2)])
            self.assertEqual(row['replayFingerprint'], previous['replayFingerprint'])
            self.assertEqual(self.cfg['replay']['qualificationId'], self.old)
            self.assertEqual([c.args[0] for c in self.get.call_args_list if c.args[0].startswith(self.base+'/')],
                             [self.base+'/'+self.new, self.base+'/'+self.old])

    def test_no_fallback_from_a_failed_unknown_or_contradictory_record(self):
        for summary in (dict(self.summary, failed=['attention'], qualified=False,
                             current=dict(status='unqualified', decisive_record_id=self.new)),
                        dict(self.incomplete(self.old), current=dict(status='unknown', decisive_record_id=self.old)),
                        dict(self.incomplete(self.old), failed=['attention']),
                        dict(self.incomplete(self.old), reference_fingerprint='changed'),
                        dict(self.summary, judge_host=HOST),
                        dict(self.incomplete(self.old), judge_digest='changed')):
            self.assertNotEqual(self.inspect(summary)[plan.REPLAY]['status'], 'ready')

    def test_changed_or_missing_historical_evidence_parks_only_replays(self):
        cases = self.detail['cases']
        for change in (dict(id=self.new), dict(scorer_version='changed'), dict(reference_fingerprint='changed'),
                       dict(qualification_contract_fingerprint='d' * 64), dict(qualified=False),
                       dict(failed=['incomplete']), dict(metrics=dict(scored=2)), dict(judge_host=HOST),
                       dict(judge_config=dict(self.detail['judge_config'], timeout=111)),
                       dict(cases=cases[:-1]), dict(cases=[dict(cases[0], attention_passed=False), *cases[1:]])):
            self.replies[self.base+'/'+self.old] = dict(self.detail, **change)
            rows = self.inspect(self.summary)
            self.assertEqual(rows[plan.REPLAY]['status'], 'replay judge unqualified')
            self.assertEqual(rows[ENTRY['id']]['status'], 'ready')
        def missing_old(path):
            if path == self.base+'/'+self.old:
                raise TimeoutError()
            return self.replies[path]
        self.get.side_effect = missing_old
        self.assertNotEqual(self.inspect(self.summary)[plan.REPLAY]['status'], 'ready')


class ReplayDispatch(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        (root / 'receipts').mkdir()
        self.cfg = config([source(i) for i in range(3)])
        op.write(root / 'plan.json', self.cfg)
        self.o = op.Operator(root)
        self.o.report = Mock()
        self.line = plan.replay_proposal(self.cfg, GOOD, catalog(3), [])
        self.job = {}
        self.o.queue = Mock()
        self.o.queue.jobs.return_value = []
        self.o.queue.call.side_effect = self.queue
        self.o.queue.receipt_ref.side_effect = lambda name: '/tmp/test/' + name
        self.o.api = Mock(side_effect=self.api)
        self.snapshot = patch('ranking_operator.snapshot', return_value=dict(clear=True)).start()
        self.inspect = patch('ranking_operator.inspect', return_value=[self.line]).start()
        self.addCleanup(patch.stopall)
        self.lost = False
        self.reply = {}

    def queue(self, action, job=None, **options):
        if action == 'submit':
            self.job.update(op.read(options['file']), id='job', state='requested')
        elif action == 'reserve':
            self.job.update(state='reserved', reservation=dict(end=op.iso(op.now() + op.timedelta(minutes=12))))
        elif action == 'begin-operator':
            self.job.update(state='dispatching', dispatchId='attempt', dispatchedAt=op.iso())
        elif action == 'finish-operator':
            receipt = op.read(options['file'])
            self.job.update(state=receipt['state'], finishedAt=op.iso(), releaseReceipt=dict(
                operationId='attempt', receiptSha256=op.digest(options['file']), receiptRef=receipt['receiptRef']))
        elif action == 'cancel':
            self.job.update(state='cancelled')
        else:
            self.assertEqual(action, 'show')
        return dict(self.job)

    def api(self, path, body=None):
        if body is not None:
            self.assertEqual(path, op.API+'grade-replays')
            self.assertTrue(self.o.path('sent').exists())
            self.assertEqual(body, dict(self.line['body'], requestId=self.o.tag, queueRequestId='job', dispatchId='attempt'))
            source_id = source(0)['resultId']
            self.reply = dict(requestId=self.o.tag, queueRequestId='job', dispatchId='attempt',
                              workloadId='grade-replay:'+self.o.tag, sourceIds=[source_id], grades=[],
                              scorerVersion=CFG['scorer'], qualificationId=GOOD['record'],
                              qualificationFingerprint=GOOD['key'], state='running', runtimeReleased=False)
            if self.lost:
                raise TimeoutError('lost reply')
        else:
            self.assertEqual(path, op.API+'grade-replays/'+self.o.tag)
        return dict(self.reply)

    def completed(self):
        self.reply.update(state='completed', runtimeReleased=True, grades=[
            dict(resultId=source(0)['resultId'], promptId=source(0)['promptId'],
                 responseSha256=source(0)['responseSha256'], quality_score=0, scoring_method='decomposed')])

    def test_shared_queue_exact_dispatch_and_cooldown(self):
        self.o.tick()
        key = self.o.tag
        canonical = json.dumps(self.line['body'], sort_keys=True, separators=(',', ':'), ensure_ascii=False)
        self.assertTrue(self.job['title'].startswith('Replay '+hashlib.sha256(canonical.encode()).hexdigest()+' '))
        self.assertEqual(self.job['hosts'], [SHARED])
        self.assertEqual(self.job['source'], CFG['source'])
        self.assertEqual(self.o.ledger(), ([], [key]))
        self.completed()
        self.snapshot.return_value = dict(clear=False)
        self.o.tick()
        self.assertFalse(self.o.path('receipt').exists())
        self.snapshot.return_value = dict(clear=True)
        self.o.tick()
        history, pending = self.o.ledger()
        self.assertEqual(pending, [])
        self.assertFalse(history[0]['hold'])
        self.assertEqual(history[0]['sourceIds'], [source(0)['resultId']])
        self.assertEqual(op.read(self.o.path('receipt'))['replay'], self.reply)
        self.o.tick()
        self.assertEqual(self.o.report.call_args.args[0], 'cooldown')
        self.assertEqual([c.args[0] for c in self.o.queue.call.call_args_list],
                         ['submit', 'reserve', 'begin-operator', 'show', 'show', 'finish-operator'])

    def test_lost_launch_and_mismatched_identity_only_read_even_with_stop(self):
        self.lost = True
        with self.assertRaises(TimeoutError):
            self.o.tick()
        self.o.stop.touch()
        self.completed()
        expected = self.reply
        for field in ('queueRequestId', 'dispatchId', 'sourceIds', 'requestId', 'workloadId', 'scorerVersion',
                      'qualificationFingerprint', 'qualificationId', 'purpose'):
            self.reply = dict(expected, **{field: 'changed'})
            with self.assertRaisesRegex(ValueError, 'identity'):
                self.o.tick()
        self.reply = dict(expected, state='uncertain', runtimeReleased=False)
        with self.assertRaisesRegex(ValueError, 'uncertain replay'):
            self.o.tick()
        self.reply = dict(expected, runtimeReleased=False)
        self.o.tick()
        self.assertFalse(self.o.path('receipt').exists())
        self.reply = expected
        self.o.tick()
        self.assertEqual(self.job['state'], 'completed')
        self.assertEqual(sum(len(c.args) == 2 for c in self.o.api.call_args_list), 1)

    def test_bad_grades_cannot_advance(self):
        self.o.tick()
        self.completed()
        self.o.receipt = Mock()
        grade, = self.reply['grades']
        for grades in ([], [grade, grade], [dict(grade, quality_score=True)], [dict(grade, responseSha256='other')],
                       [dict(grade, promptId='other')], [dict(grade, resultId='other')], [dict(grade, quality_score=11)],
                       [dict(grade, scoring_method='llm_failed')]):
            self.reply['grades'] = grades
            self.o.tick()
            self.assertEqual(self.o.receipt.call_args.args[1], 'failed')
            self.assertTrue(self.o.receipt.call_args.kwargs['progress']['hold'])

    def test_unusable_single_grade_is_parked_without_losing_the_remaining_work(self):
        self.o.tick()
        self.completed()
        self.reply.update(state='partial')
        grade, = self.reply['grades']
        self.reply['grades'] = [dict(resultId=grade['resultId'], promptId=grade['promptId'],
                                     responseSha256=grade['responseSha256'], rejected='GRADE_REPLAY_SCORE')]
        self.o.tick()
        history, pending = self.o.ledger()
        self.assertFalse(pending)
        self.assertEqual(history[0]['covered'], 0)
        self.assertEqual(history[0]['rejectedIds'], [source(0)['resultId']])
        line = plan.replay_proposal(self.cfg, GOOD, catalog(3), history)
        self.assertEqual(line['status'], 'ready')
        self.assertEqual(line['covered'], 0)
        self.assertEqual(line['rejected'], 1)
        self.assertNotIn(source(0), line['body']['sources'])

    def test_verified_failure_parks_replays_only(self):
        self.o.tick()
        self.reply.update(state='refused', runtimeReleased=True, errorCode='SOURCE_CHANGED')
        self.o.tick()
        history, pending = self.o.ledger()
        self.assertEqual(pending, [])
        self.assertEqual(self.job['state'], 'failed')
        self.assertEqual(plan.replay_proposal(self.cfg, GOOD, catalog(3), history)['status'], 'review replay receipt')

    def test_selection_must_still_match_after_reservation(self):
        self.inspect.side_effect = [[self.line], [dict(self.line, body={'sources': [source(1)]})]]
        self.o.tick()
        self.o.api.assert_not_called()
        self.assertEqual(self.job['state'], 'cancelled')
        self.assertEqual(self.o.ledger(), ([], []))
