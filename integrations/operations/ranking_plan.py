"""Read-side of the small ranking batch operator. No launch or model preflight."""
import hashlib
import json
import math
import re
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from functools import cache
from urllib.error import HTTPError
from urllib.parse import quote, urlencode

from ranking_repairs import reviewed_limit

API = '/benchmark/api/benchmark/'
PINS = '/api/nerve-center/host-preferences'
REPLAY = 'grade-replay'
SETTINGS = ('host', 'model', 'num_ctx', 'num_predict', 'timeout', 'temperature',
            'seed', 'max_retries', 'think')


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def catalog_hash(catalog):
    # Ignore database timestamps. Freeze scoring content, suite membership and levels.
    prompts = {x['_id']: {k: v for k, v in x.items() if k not in ('created_at', 'updated_at', '__v')}
               for x in catalog['prompts']}
    return fingerprint([prompts, catalog['ranking_levels'], catalog['ranking_level_version'],
                        {s['id']: s['prompt_ids'] for s in catalog['prompt_suites'] if s['id'] == 'ranking-v2'}])


def pins_of(host):
    return [{k: pin.get(k) for k in ('model', 'contextSize', 'draftNumPredict', 'keepAlive', 'autoRestore')}
            for pin in host['pinnedModels']]


def ready(get, entry, think, context):
    model, host, ident = entry['model'], entry['host'], entry['hostId']
    path = '/benchmark/api/profiler/evidence/'
    name = quote(model, safe='')
    info = get(path + 'inference/' + name + '?' + urlencode({'hostUrl': host}))
    profile = info.get('modelProfile') or {}
    status = profile.get('readiness', {}).get(ident) or {}
    artifact, proof = status.get('artifact') or {}, status.get('authority') or {}
    if not (profile.get('name') == model and status.get('stage') in ('profiled', 'benchmarked')
            and status.get('authorityVerified') and status.get('benchmarkQualified') and not status.get('stale')
            and artifact.get('hostUrl') == host and artifact.get('digest') == entry['digest']
            and proof.get('liveArtifactDigest') == entry['digest'] and proof.get('liveRuntimeVersion')
            and proof.get('contract') == 'agentx.profiler-readiness/v2'
            and all(proof.get(k) is True for k in ('liveIdentityVerified', 'verified', 'receiptVerified'))):
        return 'profile'
    if think:
        t = profile.get('thinkingProfiles', {}).get(ident) or {}
        if not (t.get('supported') and t.get('recommendedPolicy') != 'disallowed'
                and t.get('visibleFinalAnswerOk') and t.get('finalAnswerContractOk')
                and t.get('thinkingOnlyResponse') is not True):
            return 'reasoning'
    d = get(path + name + '/' + quote(ident, safe=''))
    if not (d['active'] and d['authorityState'] == 'authoritative' and not d['stale']
            and d['profile']['benchmarkQualified'] and d['artifact']['digest'] == entry['digest']
            and d['artifact']['hostUrl'] == host and d['profile']['maxVerifiedContext'] >= context):
        return 'context'
    if entry.get('runtime') and entry['runtime'] != artifact.get('runtimeFingerprint'):
        return 'runtime'
    return None


def matching_pass(get, record_id, summary):
    """Verify an actual completed calibration against the exact listed contract."""
    if not isinstance(record_id, str) or not re.fullmatch('[0-9a-f]{24}', record_id):
        return None
    try:
        record = get(API + 'judge/qualifications/' + record_id)
    except (OSError, ValueError):
        return None
    fields = ('judge_model', 'judge_host', 'judge_digest', 'judge_config', 'qualification_contract',
              'qualification_contract_fingerprint', 'scorer_version', 'reference_source',
              'reference_fingerprint', 'reference_count')
    if (isinstance(record, dict) and record.get('id') == record_id
            and record.get('qualified') is True and record.get('failed') == []
            and (record.get('metrics') or {}).get('scored') == summary['reference_count']
            and all(record.get(k) == summary.get(k) for k in fields)):
        return record
    return None


def decisive_registry(config, registry, get):
    """An incomplete latest run can mask the record the server still considers decisive."""
    records = []
    for row in registry.get('records', []):
        current = row.get('current') or {}
        decisive = current.get('decisive_record_id')
        if (current.get('status') == 'qualified' and not current.get('causes') and decisive != row['id']
                and 'incomplete' in (row.get('failed') or []) and row.get('qualified') is False
                and row.get('scorer_version') == config['scorer']
                and row.get('reference_fingerprint') == config['references']
                and row.get('reference_count') == config['referenceCount']
                and row.get('qualification_contract_fingerprint') == config['judge'].get('qualificationContract')):
            detail = matching_pass(get, decisive, row)
            if detail:
                # Only the registry supplies current status. The detail endpoint
                # supplies the original metrics, scores and frozen settings.
                row = dict(detail, current=current)
        records.append(row)
    return dict(registry, records=records)


def choose_judge(config, registry):
    """Only accept a current, complete, exact qualification on the approved resident pin."""
    pin = config['judge']
    require(registry['scorer_version'] == config['scorer'] and
            registry['reference_fingerprint'] == config['references'], 'scoring protocol changed')
    allowed = []
    pilot = config.get('strictPilotRecord')
    for record in registry['records']:
        cfg = record.get('judge_config') or {}
        contract = cfg.get('execution_contract') or {}
        a = contract.get('artifact') or {}
        current = record.get('current') or {}
        qualification = record.get('qualification_contract') or {}
        if not (current.get('decisive_record_id') == record['id']
                and record['scorer_version'] == config['scorer']
                and record['reference_fingerprint'] == config['references']
                and record['reference_count'] == config['referenceCount']
                and record['metrics']['scored'] == record['reference_count']
                and record.get('reference_source') == 'authored_calibration_set'
                and record.get('qualification_contract_fingerprint')
                and ('qualificationContract' not in pin or
                     record['qualification_contract_fingerprint'] == pin['qualificationContract'])
                and record.get('judge_host', pin['host']) == cfg.get('host') == a.get('host') == pin['host']
                and record.get('judge_model', pin['model']) == cfg.get('model') == a.get('model') == pin['model']
                and record.get('judge_digest', pin['digest']) == a.get('digest') == pin['digest']
                and a.get('hostId') == pin['hostId']
                and a.get('runtimeFingerprint') == pin['runtime']
                and cfg.get('num_ctx') == contract.get('num_ctx') == pin['context']
                and cfg.get('voting_count', 1) == 1 and cfg.get('response_char_budget') is None
                and qualification.get('escalation') is None
                and qualification.get('artifact') == dict(a, model=pin['model'].lower().removesuffix(':latest'))
                and qualification.get('settings') == dict(numCtx=pin['context'], numPredict=cfg.get('num_predict'),
                    timeoutMs=cfg.get('timeout'), temperature=cfg.get('temperature'), seed=cfg.get('seed'),
                    maxRetries=cfg.get('max_retries'), think=cfg.get('think'), votingCount=1, responseCharBudget=None)
                and not (cfg.get('multi_judge') or {}).get('enabled')
                and 0 < cfg['num_predict'] <= config['maxJudgeTokens']
                and 0 < cfg['timeout'] <= config['maxJudgeTimeout']):
            continue
        passed = (current['status'] == 'qualified' and not current.get('causes')
                  and record['qualified'] is True and record['failed'] == [])
        if not passed and record['id'] != pilot:
            continue
        allowed.append(dict(qualified=passed, record=record['id'],
                            key=record['qualification_contract_fingerprint'],
                            contract=contract, settings={k: cfg[k] for k in SETTINGS}))
    # Prefer a passing configuration. Never quietly trade a qualifying contract
    # for a cheaper one on a started ranking.
    return max(allowed, default=None, key=lambda j: (j['qualified'], not j['settings']['think']))


def model_family(model):
    """Match Benchmark's judgeIndependence.modelFamily, including namespaced tags."""
    segment = model.strip().lower().rsplit('/', 1)[-1].split(':', 1)[0]
    prefix = re.match('[a-z]+', segment)
    return prefix.group() if prefix else None


def validated_categories(get, registry, judge):
    """Read one decisive record. No model probe or POST in the planning path."""
    summary, = [r for r in registry['records'] if r['id'] == judge['record']]
    record = get(API + 'judge/qualifications/' + quote(judge['record'], safe=''))
    require(all(record.get(k) == v for k, v in summary.items() if k != 'current'),
            'judge qualification detail changed')
    return record_categories(registry, record)


def record_categories(registry, record):
    cases = record.get('cases')
    require(isinstance(cases, list) and len(cases) == record['reference_count']
            and all(isinstance(c, dict) and c.get('id') for c in cases)
            and len({c['id'] for c in cases}) == len(cases),
            'judge qualification detail changed')
    # GET exposes the cases and current criteria. Follow judgeQualification.categoryValidation,
    # including its two-decimal MAE and exclusion of cases settled without the judge.
    maximum = registry['criteria']['mae_max']
    require(type(maximum) in (int, float) and math.isfinite(maximum), 'missing judge error limit')
    grouped = {}
    for case in cases:
        if case.get('scoring_method') in ('deterministic', 'quick', 'executable'):
            continue
        grouped.setdefault(case.get('category'), []).append(case)
    valid = []
    for category, rows in grouped.items():
        if not category or any(not row.get('scoring_method') or row.get('error')
                               or row.get('attention_passed') is False
                               or (row.get('identity_case') and row.get('identity_full_marks') is not True)
                               for row in rows):
            continue
        diffs = [row.get('abs_diff') for row in rows]
        if not all(type(d) in (int, float) and math.isfinite(d) and 0 <= d <= 10 for d in diffs):
            continue
        mean = Decimal(sum(diffs) / len(diffs)).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP)
        if float(mean) <= maximum:
            valid.append(category)
    return sorted(valid)


def leaderboard(get, cloud):
    # The plan and its receipts count original generations. Regrading a
    # saved answer must never add or remove a test from that ledger.
    query = 'generalist-leaderboard?axis=quality&series=all&reasoningMode=all&evidence=generations'
    return get(API + query + ('&includeCloud=true' if cloud else ''))['series']


def rows_for(series, target):
    # Benchmark conservatively labels harness reasoning as unknown. Never
    # infer a local mode from that label. Subscription batches separately
    # prove the reviewed execution contract and exact worker target.
    modes = ('on', 'unknown') if 'subscription' in target else (target['mode'],)
    return {s['qualityCohortFingerprint']: g['headline']
            for s in series if s.get('qualityCohortFingerprint')
            for g in s['groups'] if g['model'] == target['model'] and g['host'] == target['host']
            and g['headline']['reasoningMode'] in modes and g['headline'].get('catalogProgress')}


def subscription_target(profile):
    """Freeze a single, reviewed, subscription-only model from GET targets."""
    pricing = profile.get('pricing') or {}
    caps = profile.get('capabilities') or {}
    harness = profile.get('harness') or {}
    adapter = profile.get('adapter') or {}
    api = profile.get('api') or {}
    route = harness.get('name'), adapter.get('name'), api.get('name')
    legacy = route == ('openclaw', 'openclaw-subscription', 'openclaw-model-sdk')
    hermes = (route == ('hermes', 'hermes-subscription', 'hermes-codex-responses')
              and profile.get('provider') == 'openai' and caps.get('judge') is False
              and adapter.get('version') == '1.0.0' and api.get('version') == harness.get('version')
              and re.fullmatch('[a-f0-9]{40}', harness.get('version') or ''))
    require(profile.get('schema') == 'agentx.benchmark-target/v1'
            and profile.get('executionKind') == 'harness' and profile.get('mode') == 'isolated_model'
            and profile.get('available') is True and profile.get('tier') == 'free_cloud'
            and profile.get('billing') == 'included' and pricing.get('kind') == 'free'
            and all(pricing.get(k) == 0 for k in ('callNanodollars', 'inputNanodollarsPerMillion',
                'outputNanodollarsPerMillion', 'cacheReadNanodollarsPerMillion', 'cacheWriteNanodollarsPerMillion'))
            and caps.get('candidate') is True and caps.get('nativeAgent') is False
            and (legacy or hermes)
            and all(re.fullmatch('[a-f0-9]{64}', value or '') for value in
                    (profile.get('fingerprint'), profile.get('catalogFingerprint'),
                     (profile.get('profile') or {}).get('fingerprint'))), 'unapproved subscription target')
    return dict(id=profile['id'], priority=0, mode='on', host='harness:' + harness['name'], model=profile['model'],
                prior={}, subscription=profile,
                execution=dict(think=True, sampling_profile='production', repeats=1, early_stop_enabled=False,
                               response_max_tokens=16384, per_test_timeout_ms=180000))


def subscription_ready(get, profile):
    catalog = get(API + 'targets')
    matches = [t for t in catalog['targets'] if t['id'] == profile['id']]
    return (catalog.get('enabled') is True and matches == [profile]
            and datetime.fromisoformat(catalog['expiresAt']) > datetime.now(timezone.utc))


def subscription_questions(catalog, runs, covered):
    # Benchmark's completion token only authorizes local contenders. Freeze
    # explicit IDs just as for the first batch, retaining every prior answer.
    by_id = {p['_id']: p for p in catalog['prompts']}
    suite, = [s for s in catalog['prompt_suites'] if s['id'] == 'ranking-v2' and s['available']]
    core = suite['prompt_ids']
    ids = [pid for run in runs for pid in run['prompts']]
    seen = set(ids)
    require(len(core) == len(set(core)) and set(core) <= by_id.keys()
            and len(by_id) == len(catalog['prompts'])
            and len(seen) == len(ids) == covered and seen <= by_id.keys(), 'subscription prompt drift')
    order = core + sorted(by_id.keys() - set(core), key=lambda k: (by_id[k]['level'], k))
    return [by_id[pid] for pid in order if pid not in seen]


def strict_question(prompt):
    d = prompt.get('deterministic_scoring') or {}
    return (prompt.get('evaluation_authority') == 'deterministic' and d.get('strict') is True
            and prompt.get('scoring_plan') in (None, 'deterministic')
            and d.get('type') in ('numeric', 'json') and bool(prompt.get('expected_answer'))
            and not any(source.get(k) for source in (prompt, d) for k in ('semantic_validator', 'validator')))


def strict_questions(catalog):
    return sorted((p for p in catalog['prompts'] if strict_question(p)), key=lambda p: (p['level'], p['_id']))


def preview(get, selection, limit, covered, total):
    params = dict(selection, limit=limit)
    result = get(API + 'completion?' + urlencode(params))
    require(all(result[k] == v for k, v in params.items()) and result['covered'] == covered
            and result['total'] == total and result['testCount'] == min(limit, total - covered)
            and result['token'], 'ranking preview changed')
    return dict(params, token=result['token'])


def active_seconds(events, batch, count):
    # Use the whole interval, including any overlap between generating
    # the next answer and judging the previous one. Incomplete traces fall
    # back to the more conservative dispatch-to-receipt duration.
    def times(kind):
        return [e.get('time_since_start_ms') for e in events
                if e.get('batchId') == batch and e.get('event') == kind]

    starts, tests = times('test_start'), times('test_complete')
    judges, released = times('judge_complete'), times('benchmark_claim_released')
    if not (len(starts) == len(tests) == len(judges) == count and len(released) == 1
            and all(type(t) is int and t >= 0 for t in starts + tests + judges + released)
            and min(starts) <= min(tests) <= min(judges)
            and max(starts) <= max(tests) <= max(judges) <= released[0]):
        return None
    return (max(judges) - min(starts)) / 1000


def batch_size(runs):
    if not runs:
        return 1
    fixed = per_test = 0
    for run in runs:
        elapsed = run['seconds']
        active = run.get('activeSeconds')
        if active is None or not 0 < active <= elapsed:
            active = elapsed
        fixed = max(fixed, elapsed - active)
        per_test = max(per_test, active / run['count'])
    cap = 1 if per_test > 100 else 2 if per_test > 55 else 4
    # Account for the slowest observed setup and restoration once per
    # batch. Four minutes is a sizing target, never a release deadline.
    return max(1, min(cap, int((240 - fixed) / max(1, per_test))))


def repair_plan(config, catalog, history):
    """Bind a separate ledger to a closed list of one-shot local generations."""
    if 'repair' not in config:
        require(not any('repairFingerprint' in r for r in history), 'repair plan removed')
        return None
    selection, targets = config['repair'], config['targets']
    require(isinstance(selection, dict) and selection and set(selection) == {t['id'] for t in targets}
            and len({t['mode'] for t in targets}) == len(targets)
            and all('subscription' not in t and t['mode'] in ('off', 'on') for t in targets),
            'invalid repair targets')
    known = {p['_id'] for p in catalog['prompts']}
    for t in targets:
        ids = selection[t['id']]
        require(isinstance(ids, list) and ids and all(isinstance(p, str) and p in known
                and re.fullmatch('[0-9a-f]{24}', p) for p in ids) and len(ids) == len(set(ids)),
                'invalid repair prompts')
        settings = config['execution'][t['mode']]
        think = t['mode'] == 'on'
        context, budget = settings.get('force_num_ctx'), settings.get('response_max_tokens')
        minimum, timeout = settings.get('response_min_tokens', 100), settings.get('per_test_timeout_ms')
        require(t.get('digest') and t.get('runtime') and t.get('hostId')
                and settings.get('think') is think and settings.get('early_stop_enabled') is False
                and settings.get('repeats') == 1 and type(settings['repeats']) is int
                and settings.get('response_mode') in (None, 'explicit_thinking' if think else 'final_only')
                and settings.get('sampling_profile', 'controlled') in ('controlled', 'production')
                and settings.get('response_max_tokens_source', 'caller') == 'caller'
                and all(type(n) is int for n in (context, minimum, budget, timeout))
                and 1 <= minimum <= budget <= 50000 and context - budget >= 2048
                and 30000 <= timeout <= 3600000, 'invalid repair contract')
    binding = fingerprint({k: config.get(k) for k in ('repair', 'targets', 'execution', 'judge', 'scorer',
                                                     'catalog', 'scoringProfile', 'references', 'replay')})
    require(all(r.get('repairFingerprint') == binding for r in history), 'repair plan or ledger changed')
    return binding


def propose(config, target, judge, catalog, rows, history, get):
    """Park a target on failed receipts. Local series use native completion tokens."""
    key = target['id']
    subscription = target.get('subscription')
    total = len(catalog['prompts'])
    repair = config['repair'][key] if 'repair' in config else None
    info = dict(id=key, mode=target['mode'], model=target['model'], host=target['host'],
                priority=target['priority'], total=total, covered=0)
    if repair is not None:
        info.update(total=len(repair), catalogTotal=total)
    if 'subscription' in target:
        require(target == subscription_target(subscription) and [t for t in config['targets'] if 'subscription' in t] == [target]
                and config['judge'].get('qualificationContract'), 'subscription plan drift')
        info['batchHost'] = 'harness'

    def skip(reason):
        return dict(info, status=reason)

    existing = {c: h['catalogProgress']['covered'] for c, h in rows.items()}
    if repair is None and any(v == total and not rows[k].get('promptContentStale') for k, v in existing.items()):
        return dict(info, status='complete', covered=total)
    if target['host'] == config['judge']['host'] or target.get('protected'):
        return skip('protected')
    if target['model'].casefold() == config['judge']['model'].casefold():
        return skip('self-judging')
    previous = [r for r in history if r['target'] == key]
    # A reviewed, fully released failure can close only its own slot.
    # Re-read the evidence here and again in the post-reservation inspection.
    if any(r['hold'] and not (repair and judge and judge['qualified'] and
                              reviewed_limit(config, target, judge, r, get, API)) for r in previous):
        return skip('review receipt')
    if not judge:
        return skip('judge unavailable')
    runs = [r for r in previous if r['judgeKey'] == judge['key']]
    if len(runs) < len(previous) and any(not r['strict'] for r in previous if r not in runs):
        return skip('judge changed')
    if not judge['qualified'] and any(not r['strict'] for r in runs):
        return skip('judge qualification lost')
    co = runs[-1]['cohort'] if runs else None
    if runs and (not co or any(r['cohort'] != co for r in runs) or co in target['prior']):
        return skip('series changed')
    # A separately launched batch or other changes to the baseline need review.
    expected = dict(target['prior'])
    for r in previous:
        expected[r['cohort']] = r['covered']
    if existing != expected:
        return skip('ranking changed')
    before = existing[co] if co else 0
    info.update(covered=before, cohort=co)
    strict = not judge['qualified']
    if repair is not None:
        if strict or judge['key'] != config['judge'].get('qualificationContract'):
            return skip('repair judge unqualified')
        if (before != len(previous) or before > len(repair) or any(
                r['strict'] or r['count'] != 1 or r['covered'] != i + 1 or r['prompts'] != [repair[i]]
                for i, r in enumerate(previous))):
            return skip('repair receipt changed')
        if before == len(repair):
            return skip('complete')
    if subscription and (strict or judge['key'] != config['judge']['qualificationContract']):
        return skip('subscription judge unqualified')
    budget_only = co and rows[co]['catalogProgress'].get('budgetOnly') == before
    if co and (rows[co].get('promptContentStale') or
               not (subscription or rows[co]['catalogProgress']['canComplete'] or (strict and budget_only))):
        return skip('series not resumable')
    if not strict:
        candidate = model_family(target['model'])
        grader = model_family(judge['settings']['model'])
        if not candidate or not grader:
            return skip('unknown model family')
        if candidate == grader:
            return skip('same judge family')
        # A completion token can select any outstanding prompt. Check the full
        # catalog before opening or resuming a judge-dependent series.
        categories = {category for p in catalog['prompts'] if (repair is None or p['_id'] in repair)
                      and not strict_question(p)
                      for category in (p.get('category'), p.get('scoring_type') or p.get('category'))}
        if not categories.issubset(judge.get('categories', [])):
            return skip('judge category unvalidated')
    mode = target['mode']
    if subscription:
        if (co and rows[co].get('executionTarget') != subscription
                or any(r.get('subscriptionFingerprint') != subscription['fingerprint'] for r in runs)
                or not subscription_ready(get, subscription)):
            return skip('subscription target changed')
        execution = target['execution']
    else:
        execution = config['execution'][mode]
        blocked = ready(get, target, mode == 'on', execution['force_num_ctx'])
        if blocked:
            return skip(blocked)
    limit = min(total - before, 1 if judge['settings']['think'] or target.get('cpu') else batch_size(runs))
    selection = dict(host=target['host'], model=target['model'], cohort=co)
    if co and repair is None and not subscription and (not strict or not budget_only):
        try:
            confirmed = preview(get, selection, limit, before, total)
        except HTTPError as e:
            if e.code != 409:
                raise
            return skip('pending grading or stale series')
    if co and repair is None and not strict and not subscription:
        body = dict(completion=confirmed)
    else:
        # A strict pilot never confirms an unrestricted completion: the next
        # prompt chosen by the general ranking may require a model verdict.
        done = {pid for r in runs for pid in r['prompts']}
        if repair is not None:
            choices = [p for p in catalog['prompts'] if p['_id'] == repair[before]]
            require(len(choices) == 1, 'missing repair prompt')
        elif subscription:
            choices = subscription_questions(catalog, runs, before)
        elif strict:
            choices = [p for p in strict_questions(catalog) if p['_id'] not in done]
            if not choices:
                return skip('awaiting qualification')
        else:
            suite, = [s for s in catalog['prompt_suites'] if s['id'] == 'ranking-v2' and s['available']]
            by_id = {p['_id']: p for p in catalog['prompts']}
            choices = [by_id[pid] for pid in suite['prompt_ids']]
        prompts = choices[:limit]
        limit = len(prompts)
        body = dict(targets=[subscription or dict(host=target['host'], model=target['model'])],
                    levels=sorted({p['level'] for p in prompts}), prompt_ids=[p['_id'] for p in prompts],
                    judge_config=judge['settings'], execution_config=execution,
                    execution_mode='latency', multi_judge='off')
    require(1 <= limit <= 4, 'invalid size')
    hosts = [judge['settings']['host']] if subscription else sorted([target['host'], judge['settings']['host']])
    return dict(info, status='ready', body=body, judge=judge, count=limit, strict=strict, hosts=hosts)


def valid_replay_sources(sources, prompts):
    # One score per source and per question within an original series. The
    # service also checks all immutable bindings against the saved answer.
    ids = ('resultId', 'batchId', 'promptId')
    hashes = ('promptFingerprint', 'cohort', 'responseSha256')
    fields = set(ids + hashes + ('model', 'host', 'think'))
    return (isinstance(sources, list) and bool(sources)
            and all(isinstance(s, dict) and set(s) == fields and type(s['think']) is bool
                    and all(isinstance(s[k], str) and 0 < len(s[k]) <= 512 for k in fields - {'think'})
                    and s['promptId'] in prompts and all(re.fullmatch('[a-f0-9]{24}', s[k]) for k in ids)
                    and all(re.fullmatch('[a-f0-9]{64}', s[k]) for k in hashes) for s in sources)
            and len({s['resultId'] for s in sources}) == len(sources)
            and len({(s['cohort'], s['model'], s['host'], s['think'], s['promptId']) for s in sources}) == len(sources))


def replay_proposal(config, judge, catalog, history, *, get=None, registry=None):
    """Select saved answers, independently of generation hosts or any new tests."""
    policy = config['replay']
    sources = policy.get('sources') if isinstance(policy, dict) else None
    prompts = {p['_id']: p for p in catalog['prompts']}
    if not (valid_replay_sources(sources, prompts)
            and ('purpose' not in policy or policy['purpose'] == 'numeric-reasoning-v2')
            and re.fullmatch('[a-f0-9]{24}', str(policy.get('qualificationId')))
            and re.fullmatch('[a-f0-9]{64}', str(policy.get('qualificationFingerprint')))
            and re.fullmatch('[0-9]+[.][0-9]+[.][0-9]+', str(policy.get('scorerVersion')))):
        return dict(id=REPLAY, status='invalid replay sources')
    runs = [r for r in history if r['target'] == REPLAY]
    approved = fingerprint(policy)
    done = [key for run in runs if not run['hold'] for key in run['sourceIds']]
    seen = set(done)
    rejected = {key for run in runs for key in run.get('rejectedIds', [])}
    if not rejected.issubset(seen):
        return dict(id=REPLAY, status='invalid replay receipt')
    info = dict(id=REPLAY, total=len(sources), covered=len(seen - rejected), mode='replay')
    if rejected:
        info['rejected'] = len(rejected)
    if any(r['hold'] for r in runs):
        return dict(info, status='review replay receipt')
    if (any(run['replayFingerprint'] != approved for run in runs) or len(done) != len(seen)
            or not seen.issubset(source['resultId'] for source in sources)):
        return dict(info, status='replay plan changed')
    if len(sources) == len(seen):
        return dict(info, status='review rejected grades' if rejected else 'complete')
    # A repeated run of wholly unusable verdicts calls for checking
    # the grading system before spending more of the shared budget.
    if len(runs) >= 3 and all(len(r.get('rejectedIds', [])) == r['count'] for r in runs[-3:]):
        return dict(info, status='review repeated grading failures')
    if not (judge and judge['qualified']
            and judge['key'] == config['judge'].get('qualificationContract') == policy.get('qualificationFingerprint')
            and config['scorer'] == policy.get('scorerVersion')):
        return dict(info, status='replay judge unqualified')
    grader = model_family(judge['settings']['model'])
    if not grader or any(model_family(s['model']) in (None, grader) for s in sources):
        return dict(info, status='replay judge not independent')
    selected_prompts = (prompts[pid] for pid in {s['promptId'] for s in sources})
    categories = {cat for p in selected_prompts if policy.get('purpose') or not strict_question(p)
                  for cat in (p['category'], p.get('scoring_type') or p['category'])}
    if not categories.issubset(judge.get('categories', [])):
        return dict(info, status='replay judge category unvalidated')
    if judge['record'] != policy['qualificationId']:
        # Requalification must not rewrite the approved plan or its receipt
        # fingerprint. Prove the original approval before sending the new ID.
        current = next((r for r in (registry or {}).get('records', []) if r['id'] == judge['record']), None)
        old = matching_pass(get, policy['qualificationId'], current) if get and current else None
        try:
            valid = old and categories.issubset(record_categories(registry, old))
        except ValueError:
            valid = False
        if not valid:
            return dict(info, status='replay judge unqualified')

    if policy.get('purpose') == 'numeric-reasoning-v2':
        blind = get(API + 'judge/qualifications/' + judge['record'] + '/blind-reasoning') if get else None
        if not blind or blind.get('status') != 'qualified' or not blind.get('requestId'):
            return dict(info, status='blind reasoning judge unqualified')

    # Start with questions released by the subscription campaign in the
    # original order. Each question spans the reviewed series in plan order.
    common = [pid for r in history if r.get('subscriptionFingerprint') and not r['hold'] for pid in r['prompts']]
    order = list(dict.fromkeys(common + [s['promptId'] for s in sources]))
    rank = {pid: i for i, pid in enumerate(order)}
    remaining = sorted((s for s in sources if s['resultId'] not in seen), key=lambda s: rank[s['promptId']])
    selected = remaining[:1 if judge['settings']['think'] else batch_size(runs)]
    body = dict(scorerVersion=config['scorer'], qualificationId=judge['record'],
                qualificationFingerprint=judge['key'], sources=selected)
    if 'purpose' in policy:
        body['purpose'] = policy['purpose']
    return dict(info, status='ready', replayFingerprint=approved, count=len(selected), body=body, strict=False,
                hosts=[judge['settings']['host']], judge=judge)


def ordered_targets(targets, history):
    """Keep pinned local priority, alternating the remaining work by lane."""
    last = next((r['target'] for r in reversed(history) if r['target'] != REPLAY), None)
    after_subscription = any('subscription' in t and t['id'] == last for t in targets)
    def order(t):
        if 'subscription' in t:
            return (2 if after_subscription else 0, 0)
        return (-1 if t['priority'] == 0 else 1, t['priority'])
    return sorted(targets, key=order)


def inspect(config, get, history):
    catalog = get(API + 'prompts')
    require(catalog_hash(catalog) == config['catalog'] and
            fingerprint(get(API + 'scoring-profile')) == config['scoringProfile'], 'catalog or scoring drift')
    repair = repair_plan(config, catalog, history)
    # Read each detail once per inspection. The second inspection after
    # reservation always fetches fresh evidence.
    read_record = cache(get)
    registry = decisive_registry(config, get(API + 'judge/qualifications'), read_record)
    judge = choose_judge(config, registry)
    if judge and ready(get, config['judge'], judge['settings']['think'], config['judge']['context']):
        judge = None
    if judge and judge['qualified']:
        judge['categories'] = validated_categories(read_record, registry, judge)
    prefs = {p['hostUrl']: pins_of(p) for p in get(PINS)}
    host = config['judge']['host']
    require(prefs.get(host) == config['pins'][host] and any(
        p['model'] == config['judge']['model'] and p['contextSize'] == config['judge']['context']
        for p in prefs[host]), 'judge pin changed')
    series = leaderboard(get, any('subscription' in t for t in config['targets']))
    lines = []
    for t in ordered_targets(config['targets'], history):
        if 'subscription' not in t and (not prefs.get(t['host']) or prefs[t['host']] != config['pins'][t['host']]):
            lines.append(dict(id=t['id'], status='pin changed'))
            continue
        try:
            lines.append(propose(config, t, judge, catalog, rows_for(series, t), history, get))
        except HTTPError as exc:
            if 'subscription' in t and exc.code in (502, 503, 504):
                lines.append(dict(id=t['id'], status='subscription unavailable'))
                continue
            if exc.code not in (404, 409, 422):
                raise
            lines.append(dict(id=t['id'], status='profile or ranking unavailable'))
    if 'replay' in config:
        # A replay consumes one turn on the same timer. If one lane is
        # parked, use the other without losing local/subscription rotation.
        replay = replay_proposal(config, judge, catalog, history, get=read_record, registry=registry)
        lines.insert(len(lines) if history and history[-1]['target'] == REPLAY else 0, replay)
    if repair:
        for line in lines:
            line['repairFingerprint'] = repair
    return lines
