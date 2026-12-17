"""Closed question lists run on a separate ledger, using the existing operator."""
from copy import deepcopy
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_ranking_replay import GOOD, HOST, PIN, SHARED, TARGET, catalog, config, op, plan, prompt_id, source

BOARD = plan.API + 'generalist-leaderboard?axis=quality&series=all&reasoningMode=all&evidence=generations'
RESULT = '9' * 24


def series(target, cohort, covered):
    counts = dict(covered=covered, total=165, canComplete=covered < 165, graded=covered, budgetOnly=0)
    head = dict(reasoningMode=target['mode'], catalogProgress=counts)
    return dict(qualityCohortFingerprint=cohort, groups=[dict(model=target['model'], host=HOST, headline=head)])


class Repair(unittest.TestCase):
    def setUp(self):
        self.prompts = catalog(165)
        prefs = [dict(hostUrl=h, pinnedModels=[dict(model=m, contextSize=8192)])
                 for h, m in [(SHARED, PIN['model']), (HOST, TARGET['model'])]]
        self.responses = {plan.PINS: prefs, plan.API+'prompts': self.prompts, plan.API+'scoring-profile': {},
                          plan.API+'judge/qualifications': {}, BOARD: dict(series=[])}
        self.cfg = dict(config([source(i) for i in range(4)]), targets=[], key='repair',
                        pins={p['hostUrl']: plan.pins_of(p) for p in prefs}, catalog=plan.catalog_hash(self.prompts),
                        scoringProfile=plan.fingerprint({}), repair={}, execution={})
        for mode, prompts, budget in [('off', [91, 43, 6], 4096), ('on', [1, 44], 8192)]:
            entry = dict(TARGET, id=mode, model='other:'+mode, mode=mode, runtime='test', hostId='secondary',
                         prior={'original': 165})
            self.cfg['targets'].append(entry)
            self.cfg['repair'][mode] = list(map(prompt_id, prompts))
            self.cfg['execution'][mode] = dict(think=mode == 'on', repeats=1, early_stop_enabled=False,
                sampling_profile='production', force_num_ctx=16384, response_max_tokens=budget, per_test_timeout_ms=180000)
            self.responses[BOARD]['series'].append(series(entry, 'original', 165))

        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        (root / 'receipts').mkdir()
        op.write(root / 'plan.json', self.cfg)
        self.o = op.Operator(root)
        self.o.tag = 'repair-' + 'b'*32
        self.o.receipt, self.o.report = Mock(), Mock()
        self.job = dict(id='job', dispatchedAt=op.iso(), dispatchId='dispatch')
        self.previous = []

    def inspect(self, judge=GOOD, blocked=None):
        with patch('ranking_plan.ready', side_effect=lambda get, entry, *_: blocked if 'id' in entry else None), \
                patch('ranking_plan.choose_judge', return_value=dict(judge)), \
                patch('ranking_plan.validated_categories', return_value=judge['categories']):
            return {r['id']: r for r in plan.inspect(self.cfg, self.responses.__getitem__, self.previous)}

    def prepare(self, line):
        target, = [t for t in self.cfg['targets'] if t['id'] == line['id']]
        cfg = line['body']['execution_config']
        think, budget, window = cfg['think'], cfg['response_max_tokens'], cfg['force_num_ctx']
        mode = 'explicit_thinking' if think else 'final_only'
        cohort = 'new-'+line['id']
        contract = dict(artifact=dict(runtimeFingerprint=target['runtime'], digest=target['digest']),
                        snapshot=dict(fingerprint='c'*64),
                        contextBudget=dict(windowTokens=window, output=dict(reservedTokens=budget)))
        candidate = dict(host=HOST, model=target['model'], contract=contract, contractFingerprint='c'*64,
                         mode=dict(think=think, name=mode, sendThink=True, rankable=True),
                         artifactDigest=target['digest'], execution=dict(num_ctx=window, num_predict=budget,
                            num_predict_source='caller', sampling=dict(profile='production')))
        batch = dict(deepcopy(line['body']), _id='native', control_caller=self.cfg['actor'], host=HOST,
                     status='completed', judge_status='completed', models=[target['model']], total_tests=1,
                     quality_cohort_fingerprint=cohort, authority_state='authoritative', failed=0, judge_failed=0,
                     results=[dict(id=RESULT, scoring_method='decomposed')],
                     judge_config=dict(GOOD['settings'], execution_contract=GOOD['contract']),
                     execution_config=dict(cfg, response_max_tokens_source='caller'),
                     inference_contract_campaign=dict(candidates=[candidate], requestFingerprint='d'*64))
        settings = dict(think=think, think_mode=mode, rankable_mode=True, sampling_profile='production',
                        num_ctx=window, num_predict=budget, inference_contract_fingerprint='c'*64,
                        inference_contract_request_fingerprint='d'*64, artifact_digest=target['digest'])
        detail = dict(_id=RESULT, batch_id='native', model=target['model'], host=HOST, model_digest=target['digest'],
                      prompt_id=batch['prompt_ids'][0], prompt_fingerprint='e'*64, quality_cohort_fingerprint=cohort,
                      execution_settings=settings, truncation=dict(response_limit=budget), scorer_version=self.cfg['scorer'],
                      success=True, quality_score=6.5, response='Visible answer')
        rows = self.responses[BOARD]['series']
        rows[:] = [r for r in rows if r['qualityCohortFingerprint'] != cohort]
        rows.append(series(target, cohort, line['covered'] + 1))
        return batch, detail

    def collect(self, line, batch, detail):
        events = [dict(event='benchmark_claim_'+phase, batchId='native', details=dict(hosts=[HOST],
                       requested=[HOST, SHARED])) for phase in ('acquired', 'released')]
        self.o.api = Mock(side_effect=[batch, dict(timeline=events), self.responses[BOARD], detail])
        with patch('ranking_operator.snapshot', return_value=dict(clear=True)):
            self.o.collect(self.job, line, 'native')
        receipt = self.o.receipt.call_args.kwargs
        self.assertFalse(receipt['violation'])
        self.assertTrue(receipt['shared'])
        return receipt['progress']

    def replay(self, line):
        body = line['body']
        ids = [s['resultId'] for s in body['sources']]
        grades = [dict(resultId=s['resultId'], promptId=s['promptId'], responseSha256=s['responseSha256'],
                       quality_score=8, scoring_method='decomposed') for s in body['sources']]
        outcome = dict(body, requestId=self.o.tag, dispatchId='dispatch', queueRequestId='job',
                       workloadId='grade-replay:'+self.o.tag, sourceIds=ids, state='completed',
                       runtimeReleased=True, grades=grades)
        with patch('ranking_operator.snapshot', return_value=dict(clear=True)):
            self.o.collect_replay(self.job, line, outcome)
        return self.o.receipt.call_args.kwargs['progress']

    def test_exact_five_and_four_despite_prior_complete_cohorts(self):
        generated, reviewed, turns = {'on': [], 'off': []}, [], []
        for _ in range(7):
            line = next(r for r in self.inspect().values() if r['status'] == 'ready')
            turns.append(line['id'])
            if line['id'] == plan.REPLAY:
                item = self.replay(line)
                reviewed.extend(item['sourceIds'])
            else:
                self.assertNotIn('completion', line['body'])
                self.assertEqual(line['count'], 1)
                self.assertEqual(line['total'], len(self.cfg['repair'][line['id']]))
                item = self.collect(line, *self.prepare(line))
                self.assertEqual(item['budget'], self.cfg['execution'][line['mode']]['response_max_tokens'])
                self.assertEqual(item['resultId'], RESULT)
                self.assertNotIn('Visible answer', str(item))
                generated[line['id']].extend(item['prompts'])
            self.assertFalse(item['hold'])
            self.assertEqual(item['repairFingerprint'], line['repairFingerprint'])
            self.previous.append(item)
        self.assertEqual(turns, [plan.REPLAY, 'off', plan.REPLAY, 'off', 'off', 'on', 'on'])
        self.assertEqual(generated, self.cfg['repair'])
        self.assertEqual(reviewed, [s['resultId'] for s in self.cfg['replay']['sources']])
        self.assertEqual({r['status'] for r in self.inspect().values()}, {'complete'})

    def test_protected_or_unqualified_never_uses_pilot(self):
        self.assertEqual(self.inspect(blocked='context')['off']['status'], 'context')
        for judge in (dict(GOOD, qualified=False), dict(GOOD, key='changed'), dict(GOOD, categories=[])):
            self.assertNotEqual(self.inspect(judge)['on']['status'], 'ready')
        self.cfg['targets'][0]['protected'] = True
        self.assertEqual(self.inspect()['off']['status'], 'protected')
        self.assertEqual(self.inspect()[plan.REPLAY]['status'], 'ready')

    def test_closed_plan_and_separate_receipts(self):
        for invalid in ({}, {'off': [prompt_id(2)]}, None,
                        *[dict(self.cfg['repair'], on=items) for items in (
                            [], [prompt_id(165)], [prompt_id(2)]*2, ['unknown'])]):
            with self.assertRaisesRegex(ValueError, 'repair'):
                plan.repair_plan(dict(self.cfg, repair=invalid), self.prompts, [])
        for change in (dict(force_num_ctx=9000), dict(response_max_tokens=0), dict(response_max_tokens_source='default'),
                       dict(per_test_timeout_ms=1000), dict(think=False), dict(response_mode='best_qualified')):
            invalid = deepcopy(self.cfg)
            invalid['execution']['on'].update(change)
            with self.assertRaisesRegex(ValueError, 'contract'):
                plan.repair_plan(invalid, self.prompts, [])
        with self.assertRaisesRegex(ValueError, 'ledger'):
            plan.repair_plan(self.cfg, self.prompts, [dict(target=plan.REPLAY)])
        self.previous.append(self.replay(self.inspect()[plan.REPLAY]))
        self.cfg['execution']['on']['response_max_tokens'] += 1
        with self.assertRaisesRegex(ValueError, 'ledger'):
            self.inspect()
        del self.cfg['repair']
        with self.assertRaisesRegex(ValueError, 'removed'):
            self.inspect()

    def test_empty_answer_preserves_trace_and_does_not_block_other_targets(self):
        line = self.inspect()['off']
        batch, detail = self.prepare(line)
        item = self.collect(line, batch, dict(detail, response=''))
        self.assertTrue(item['hold'])
        self.assertFalse(item['visible'])
        self.assertEqual(item['resultId'], RESULT)
        self.previous.append(item)
        status = {k: r['status'] for k, r in self.inspect().items()}
        self.assertEqual(status, {'off': 'review receipt', 'on': 'ready', plan.REPLAY: 'ready'})

    def test_mode_budget_identity_or_cohort_drift_parks_only_one_target(self):
        line = self.inspect()['on']
        batch, detail = self.prepare(line)
        for target, changes in (
            (detail, dict(prompt_id=prompt_id(2))), (detail, dict(model_digest='replacement')),
            (detail, dict(scorer_version='old')), (detail, dict(quality_cohort_fingerprint='original')),
            (detail['execution_settings'], dict(think=False)), (detail['truncation'], dict(input_truncated=True)),
            (detail['truncation'], dict(response_truncated=True)), (detail['execution_settings'], dict(num_predict=42)),
            (batch['execution_config'], dict(per_test_timeout_ms=180001)),
            (batch['inference_contract_campaign']['candidates'][0]['execution'], dict(num_ctx=4096)),
            (batch['inference_contract_campaign'], dict(requestFingerprint='changed'))):
            with patch.dict(target, changes):
                self.assertTrue(self.collect(line, batch, detail)['hold'], changes)
        self.previous.append(dict(self.collect(line, batch, detail), prompts=[prompt_id(44)]))
        self.assertEqual(self.inspect()['on']['status'], 'repair receipt changed')
        self.assertEqual(self.inspect()['off']['status'], 'ready')

    def test_reviewed_output_limit_closes_only_the_released_attempt(self):
        line = self.inspect()['off']
        batch, detail = self.prepare(line)
        tag = self.o.tag
        limit = detail['truncation']
        limit.update(response_truncated=True, response_tokens=4096, done_reason='length',
                     truncation_invalidates_score=False, input_truncated=False, hidden_response_cap=False)
        detail.update(quality_score=0, attention_check={'passed': True}, scoring_method='decomposed')
        item = self.collect(line, batch, detail)
        self.assertTrue(item['hold'])
        batch_id = '6' * 24
        batch.update(_id=batch_id, tags=['rank-' + tag.rsplit('-', 1)[-1]])
        detail.update(batch_id=batch_id)
        self.responses[plan.API + 'batch/' + batch_id + '?include_all_results=true'] = batch
        self.responses[plan.API + 'results/' + RESULT] = detail
        item.update(batch=batch_id, tag=tag, receiptSha256='f' * 64)
        self.previous.append(item)
        self.assertEqual(self.inspect()['off']['status'], 'review receipt')
        self.cfg['reviewedLimits'] = {tag: '0' * 64}
        self.assertEqual(self.inspect()['off']['status'], 'review receipt')
        self.cfg['reviewedLimits'][tag] = item['receiptSha256']
        following = self.inspect()['off']
        self.assertEqual(following['status'], 'ready')
        self.assertEqual(following['body']['prompt_ids'], [prompt_id(43)])
        self.assertEqual(following['repairFingerprint'], line['repairFingerprint'])
        self.assertTrue(item['hold'])
        for where, change in [
            (item, dict(receiptSha256=None)), (item, dict(budgetOnly=1)), (item, dict(graded=0)),
            (batch, dict(tags=[])), (batch, dict(status='stopped')), (batch, dict(authority_state='stale')),
            (detail, dict(response='different')), (detail, dict(attention_check={'passed': False})),
            (detail, dict(success=False)), (detail, dict(human_score=1)), (detail, dict(quality_score=None)),
            (limit, dict(input_truncated=True)), (limit, dict(response_tokens=12)),
            (limit, dict(truncation_invalidates_score=True)), (limit, dict(done_reason='stop')),
            (limit, dict(hidden_response_cap=True)), (limit, dict(judge_truncated=True)),
        ]:
            with patch.dict(where, change):
                self.assertEqual(self.inspect()['off']['status'], 'review receipt', change)
                self.assertEqual(self.inspect()['on']['status'], 'ready')


if __name__ == '__main__':
    unittest.main()
