"""Offline subscription campaign and receipt tests. All API data is synthetic."""
from copy import deepcopy
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_ranking_operator import CFG, CATALOG, GOOD, JUDGE, PIN, SHARED, STRICT, op, plan, record, registry


PROFILE = dict(
    schema='agentx.benchmark-target/v1', id='reviewed', model='candidate', provider='example',
    executionKind='harness', mode='isolated_model', available=True, tier='free_cloud',
    billing='included', pricing=dict(kind='free', inputNanodollarsPerMillion=0,
        outputNanodollarsPerMillion=0, cacheReadNanodollarsPerMillion=0,
        cacheWriteNanodollarsPerMillion=0, callNanodollars=0),
    adapter=dict(name='openclaw-subscription', version='1'), api=dict(name='openclaw-model-sdk'),
    harness=dict(name='openclaw'), capabilities=dict(candidate=True, nativeAgent=False),
    profile=dict(fingerprint='a' * 64), fingerprint='b' * 64, catalogFingerprint='c' * 64)
HERMES = dict(PROFILE, id='hermes-subscription-' + 'f' * 20, provider='openai',
              adapter=dict(name='hermes-subscription', version='1.0.0'),
              harness=dict(name='hermes', version='a' * 40),
              api=dict(name='hermes-codex-responses', version='a' * 40),
              capabilities=dict(candidate=True, nativeAgent=False, judge=False),
              fingerprint='d' * 64, catalogFingerprint='e' * 64)
ENTRY = plan.subscription_target(PROFILE)
CONFIG = dict(CFG, targets=[ENTRY], execution={}, judge=dict(PIN, qualificationContract='contract'))
BROKER = dict(enabled=True, targets=[PROFILE], expiresAt='2099-01-01T00:00:00Z')
RESULT = 'a' * 24
COHORT = 'series'


def headline(covered, total, mode='unknown'):
    return dict(reasoningMode=mode, rankable=True, executionTarget=PROFILE, providerCostNanodollars=0,
                catalogProgress=dict(covered=covered, total=total, graded=covered, budgetOnly=0, canComplete=False))


def series(head):
    return [dict(qualityCohortFingerprint=COHORT,
                 groups=[dict(host=ENTRY['host'], model=ENTRY['model'], headline=head)])]


def propose(history=(), rows=None, *, broker=BROKER, judge=GOOD, entry=ENTRY, catalog=CATALOG):
    def get(path):
        if path != plan.API + 'targets':
            raise AssertionError('unexpected native call: ' + path)
        return broker
    return plan.propose(CONFIG, entry, judge, catalog, rows or {}, history, get)


def released(line):
    return dict(target=ENTRY['id'], count=line['count'], covered=line['covered'] + line['count'], seconds=15,
                hold=False, cohort=COHORT, strict=False, prompts=line['body']['prompt_ids'],
                judgeKey='contract', subscriptionFingerprint=PROFILE['fingerprint'])


class SubscriptionSelectionTests(unittest.TestCase):
    def test_hermes_is_a_separate_frozen_selection(self):
        hermes = plan.subscription_target(HERMES)
        self.assertEqual(hermes['host'], 'harness:hermes')
        self.assertEqual(plan.rows_for(series(headline(1, 3)), hermes), {})
        mixed = dict(CONFIG, targets=[hermes])
        old = plan.propose(mixed, hermes, GOOD, CATALOG, {}, [], lambda _: BROKER)
        self.assertEqual(old['status'], 'subscription target changed')
        row = plan.propose(mixed, hermes, GOOD, CATALOG, {}, [], lambda _: dict(BROKER, targets=[HERMES]))
        self.assertEqual(row['status'], 'ready')
        self.assertEqual(row['body']['targets'], [HERMES])
        self.assertNotIn('paid_approval', row['body'])
        for change in (dict(adapter=PROFILE['adapter']), dict(api=PROFILE['api']), dict(harness=PROFILE['harness']),
                       dict(provider='other'), dict(api=dict(HERMES['api'], version='b' * 40)),
                       dict(capabilities=dict(HERMES['capabilities'], judge=True))):
            with self.subTest(change=change), self.assertRaises(ValueError):
                plan.subscription_target(dict(HERMES, **change))

    def test_shared_timer_alternates_with_eligible_local_contenders(self):
        local = dict(id='local', priority=1)
        pinned = dict(id='pin', priority=0)
        other = dict(id='other', priority=2)
        targets = [other, ENTRY, local, pinned]
        self.assertEqual(plan.ordered_targets(targets, []), [pinned, ENTRY, local, other])
        self.assertEqual(plan.ordered_targets(targets, [dict(target=ENTRY['id'])]), [pinned, local, other, ENTRY])
        self.assertEqual(plan.ordered_targets(targets, [dict(target='local')]), [pinned, ENTRY, local, other])
        mixed = dict(CONFIG, targets=[local, ENTRY])
        line = plan.propose(mixed, ENTRY, GOOD, CATALOG, {}, [], lambda _: BROKER)
        self.assertEqual(line['status'], 'ready')
        self.assertEqual(line['body']['targets'], [PROFILE])
        with self.assertRaisesRegex(ValueError, 'plan drift'):
            plan.propose(dict(CONFIG, targets=[ENTRY, ENTRY]), ENTRY, GOOD, CATALOG, {}, [], Mock())

    def test_only_reviewed_subscription_and_single_plan(self):
        for change in (dict(available=False), dict(mode='native_agent'), dict(tier='paid_cloud'),
                       dict(billing='paid'), dict(billing='free'), dict(adapter=dict(name='other')),
                       dict(pricing=dict(PROFILE['pricing'], callNanodollars=1)), dict(api=None),
                       dict(capabilities=dict(candidate=False)), dict(fingerprint='absent')):
            with self.subTest(change=change), self.assertRaises(ValueError):
                plan.subscription_target(dict(PROFILE, **change))
        with self.assertRaisesRegex(ValueError, 'plan drift'):
            propose(entry=dict(ENTRY, execution=dict(ENTRY['execution'], repeats=2)))
        with self.assertRaisesRegex(ValueError, 'plan drift'):
            plan.propose(CFG, ENTRY, GOOD, CATALOG, {}, [], Mock())

    def test_native_catalog_change_or_unqualified_judge_prevents_launch(self):
        for change in (dict(expiresAt='2020-01-01T00:00:00Z'), dict(enabled=False), dict(targets=[]),
                       dict(targets=[PROFILE, PROFILE]), dict(targets=[dict(PROFILE, fingerprint='d' * 64)])):
            self.assertEqual(propose(broker=dict(BROKER, **change))['status'], 'subscription target changed')
        for judge in (JUDGE, dict(GOOD, key='unapproved')):
            self.assertEqual(propose(judge=judge)['status'], 'subscription judge unqualified')
        self.assertEqual(propose(judge=dict(GOOD, categories=[]))['status'], 'judge category unvalidated')

    def test_inspect_uses_only_judge_pin_and_rechecks_target(self):
        catalog = dict(CATALOG, ranking_level_version=1, ranking_levels=[])
        prefs = [dict(hostUrl=SHARED, pinnedModels=[dict(model=PIN['model'], contextSize=8192)])]
        cfg = dict(CONFIG, pins={SHARED: plan.pins_of(prefs[0])}, catalog=plan.catalog_hash(catalog),
                   scoringProfile=plan.fingerprint({}))
        good = record(id='passed', qualified=True, failed=[],
                      current=dict(status='qualified', decisive_record_id='passed'))
        cases = [dict(id=str(i), category='math', abs_diff=0.2, scoring_method='decomposed') for i in range(3)]
        replies = {plan.API+'prompts': catalog, plan.API+'scoring-profile': {}, plan.PINS: prefs,
                   plan.API+'judge/qualifications': registry(good), plan.API+'targets': BROKER,
                   plan.API+'judge/qualifications/passed': dict(good, cases=cases),
                   plan.API+'generalist-leaderboard?axis=quality&series=all&reasoningMode=all&evidence=generations&includeCloud=true':
                       dict(series=[])}
        with patch('ranking_plan.ready', return_value=None) as ready:
            row, = plan.inspect(cfg, replies.__getitem__, [])
            self.assertEqual(row['status'], 'ready')
            self.assertEqual(row['hosts'], [SHARED])
            self.assertEqual(row['batchHost'], 'harness')
            self.assertEqual(ready.call_count, 1)
            self.assertEqual(ready.call_args.args[1], cfg['judge'])
            replies[plan.API+'targets'] = dict(BROKER, targets=[])
            self.assertEqual(plan.inspect(cfg, replies.__getitem__, [])[0]['status'], 'subscription target changed')

    def test_165_questions_in_short_batches_without_replay(self):
        prompts = [dict(STRICT, _id=str(i), level=i % 5 + 1, evaluation_authority='judge') for i in range(165)]
        core = [p['_id'] for p in prompts[-64:]]
        catalog = dict(prompts=prompts, prompt_suites=[dict(id='ranking-v2', prompt_ids=core, available=True)])
        history, ids, rows = [], [], {}
        for n in range(42):
            row = propose(history, rows, catalog=catalog)
            self.assertEqual(row['status'], 'ready')
            self.assertEqual(row['count'], 1 if n == 0 else 4)
            body = row['body']
            self.assertNotIn('completion', body)
            self.assertNotIn('paid_approval', body)
            self.assertEqual(body['targets'], [PROFILE])
            self.assertEqual(body['execution_config'], ENTRY['execution'])
            self.assertEqual(len(body['prompt_ids']), row['count'])
            ids.extend(body['prompt_ids'])
            history.append(released(row))
            rows = plan.rows_for(series(headline(len(ids), len(prompts), mode='on' if n % 2 else 'unknown')), ENTRY)
        self.assertEqual(ids[:64], core)
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(set(ids), {p['_id'] for p in prompts})
        self.assertEqual(propose(history, rows, catalog=catalog)['status'], 'complete')

    def test_changes_to_binding_or_history_prevent_resume(self):
        run = released(propose())
        rows = {COHORT: headline(1, 3)}
        for change in (dict(subscriptionFingerprint='other'), dict(hold=True), dict(covered=2), dict(judgeKey='new')):
            self.assertNotEqual(propose([dict(run, **change)], rows)['status'], 'ready')
        with self.assertRaisesRegex(ValueError, 'prompt drift'):
            propose([dict(run, prompts=['other', 'other'])], rows)
        changed = {COHORT: dict(rows[COHORT], executionTarget=dict(PROFILE, model='different'))}
        self.assertEqual(propose([run], changed)['status'], 'subscription target changed')


class SubscriptionEvidenceTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        (root / 'receipts').mkdir()
        op.write(root / 'plan.json', CONFIG)
        self.o = op.Operator(root)
        self.o.tag = 'ranking-' + 'b' * 32
        self.o.receipt = Mock()
        self.o.report = Mock()
        self.line = propose()
        self.job = dict(id='request', dispatchedAt=op.iso())
        self.batch = dict(_id='native', host='harness', control_caller='test', models=[ENTRY['model']],
            total_tests=1, status='completed', judge_status='completed', authority_state='authoritative',
            quality_cohort_fingerprint=COHORT, failed=0, judge_failed=0, results=[dict(id=RESULT, scoring_method='quick')],
            **self.line['body'])
        self.batch['judge_config'] = dict(GOOD['settings'], execution_contract=GOOD['contract'])
        self.events = [dict(event='benchmark_claim_' + phase, batchId='native', details=dict(hosts=[], requested=[SHARED]))
                       for phase in ('acquired', 'released')]
        self.detail = dict(_id=RESULT, prompt_id='other', batch_id='native', success=True,
            quality_cohort_fingerprint=COHORT, execution_target=PROFILE, execution_settings=ENTRY['execution'],
            execution_receipt=dict(schema='agentx.worker-receipt/v1', executionProfile='portable', finalState='succeeded',
                result=dict(contractSatisfied=True), fingerprint='d' * 64,
                identity=dict(provider=dict(name='example'), model=dict(name=ENTRY['model']),
                              environment=PROFILE['profile'], adapter=PROFILE['adapter']),
                execution=dict(source='openclaw', mode='model', targetFingerprint=PROFILE['catalogFingerprint'],
                    noMemory=True, noAgentPrompt=True, noTools=True, noRuntimeFallback=True,
                    providerRoutingPinned=True, modelCalls=1, toolsExecuted=0, outputLimitMode='verified-usage',
                    reasoningEffort='low', providerMaxOutputTokens=128000),
                usage=dict(outputTokens=9, costNanodollars=0, durationMs=100, turns=1, toolCalls=0)))

    def collect(self):
        self.o.api = Mock(side_effect=[self.batch, dict(timeline=self.events), dict(series=series(headline(1, 3))),
                                       self.detail])
        with patch('ranking_operator.snapshot', return_value=dict(clear=True)):
            self.o.collect(self.job, self.line, 'native')
        self.assertIn('&includeCloud=true', self.o.api.call_args_list[2].args[0])
        self.assertIn('&evidence=generations', self.o.api.call_args_list[2].args[0])
        self.assertEqual(self.o.api.call_args.args[0], plan.API+'results/'+RESULT)
        return self.o.receipt.call_args.kwargs

    def test_hermes_requires_matching_worker_source_api_and_harness(self):
        detail = deepcopy(self.detail)
        detail['execution_target'] = HERMES
        rec = detail['execution_receipt']
        rec['identity'].update(provider=dict(name='openai'), adapter=HERMES['adapter'],
                               api=HERMES['api'], harness=HERMES['harness'])
        rec['execution']['targetFingerprint'] = HERMES['catalogFingerprint']
        def accepted():
            return op.subscription_result(detail, HERMES, ENTRY['execution'], COHORT)
        self.assertFalse(accepted())
        rec['execution']['source'] = 'hermes'
        self.assertTrue(accepted())
        for key in ('api', 'harness', 'adapter'):
            with self.subTest(key=key):
                rec['identity'][key] = PROFILE[key]
                self.assertFalse(accepted())
                rec['identity'][key] = HERMES[key]
        rec['usage']['costNanodollars'] = 1
        self.assertFalse(accepted())

    def test_batch_details_bind_each_worker_and_empty_exclusive_claims_to_ledger(self):
        item = self.collect()
        self.assertFalse(item['violation'])
        self.assertTrue(item['shared'])
        progress = item['progress']
        self.assertFalse(progress['hold'])
        self.assertEqual(progress['subscriptionFingerprint'], PROFILE['fingerprint'])
        self.assertEqual(progress['workerReceipts'], ['d' * 64])

    def test_isolation_identity_and_post_call_limits(self):
        baseline = deepcopy(self.detail)
        for absent in ('reasoningEffort', 'outputLimitMode', 'providerMaxOutputTokens'):
            self.detail = deepcopy(baseline)
            del self.detail['execution_receipt']['execution'][absent]
            self.assertTrue(self.collect()['progress']['hold'])
        for field, change in (('execution', dict(noRuntimeFallback=False)), ('execution', dict(modelCalls=2)),
                              ('execution', dict(reasoningEffort='other')), ('execution', dict(outputLimitMode='other')),
                              ('execution', dict(providerMaxOutputTokens=555)),
                              ('execution', dict(providerMaxOutputTokens=16384.5)), ('usage', dict(outputTokens=16385)),
                              ('usage', dict(costNanodollars=1)), ('usage', dict(durationMs=180001)),
                              ('execution', dict(targetFingerprint='different'))):
            self.detail = deepcopy(baseline)
            self.detail['execution_receipt'][field].update(change)
            self.assertTrue(self.collect()['progress']['hold'])
        self.detail = dict(baseline, prompt_id='different')
        self.assertTrue(self.collect()['progress']['hold'])
        self.detail = baseline
        self.batch['spend_grant'] = dict(id='unexpected')
        self.assertTrue(self.collect()['progress']['hold'])

    def test_missing_release_and_exclusive_claims_are_not_accepted(self):
        self.events[0]['details']['hosts'] = [SHARED]
        self.assertTrue(self.collect()['violation'])
        self.events.pop()
        with self.assertRaisesRegex(ValueError, 'missing native release'):
            self.collect()

    def test_recovery_rechecks_tag_and_full_selection(self):
        sent = dict(at=op.iso())
        target = dict(self.batch, started_at=op.iso(), tags=[self.o.native_tag()])
        self.o.api = Mock(return_value=dict(batches=[dict(target, targets=[])]))
        with self.assertRaisesRegex(ValueError, 'uncertain'):
            self.o.recover_launch(self.line, sent)
        self.o.api.return_value = dict(batches=[target])
        self.o.recover_launch(self.line, sent)
        self.assertEqual(op.read(self.o.path('launch')), dict(batch_id='native', recovered=True))
        self.assertTrue(all(len(c.args) == 1 for c in self.o.api.call_args_list))
