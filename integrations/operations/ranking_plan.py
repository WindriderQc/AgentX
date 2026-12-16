"""Read-side of the small ranking batch operator. No launch or model preflight."""
import hashlib
import json
from urllib.error import HTTPError
from urllib.parse import quote, urlencode

API = '/benchmark/api/benchmark/'
PINS = '/api/nerve-center/host-preferences'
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


def choose_judge(config, registry):
    """Only accept a current, complete, exact qualification on the approved resident pin."""
    pin = config['judge']
    require(registry['scorer_version'] == config['scorer'] and
            registry['reference_fingerprint'] == config['references'], 'scoring protocol changed')
    allowed = []
    pilot = next((r.get('qualification_contract_fingerprint') for r in registry['records']
                  if r['id'] == config.get('strictPilotRecord')), None)
    for record in registry['records']:
        cfg = record.get('judge_config') or {}
        contract = cfg.get('execution_contract') or {}
        a = contract.get('artifact') or {}
        current = record.get('current') or {}
        if not (current.get('decisive_record_id') == record['id']
                and record['scorer_version'] == config['scorer']
                and record['reference_fingerprint'] == config['references']
                and record['reference_count'] == config['referenceCount']
                and record['metrics']['scored'] == record['reference_count']
                and record.get('reference_source') == 'authored_calibration_set'
                and record.get('qualification_contract_fingerprint')
                and cfg.get('host') == a.get('host') == pin['host']
                and cfg.get('model') == a.get('model') == pin['model']
                and a.get('digest') == pin['digest'] and a.get('hostId') == pin['hostId']
                and a.get('runtimeFingerprint') == pin['runtime']
                and cfg.get('num_ctx') == contract.get('num_ctx') == pin['context']
                and cfg.get('voting_count', 1) == 1 and not cfg.get('response_char_budget')
                and not record['qualification_contract'].get('escalation')
                and not (cfg.get('multi_judge') or {}).get('enabled')
                and 0 < cfg['num_predict'] <= config['maxJudgeTokens']
                and 0 < cfg['timeout'] <= config['maxJudgeTimeout']):
            continue
        passed = current['status'] == 'qualified' and record['qualified'] is True and not record['failed']
        if not passed and record['qualification_contract_fingerprint'] != pilot:
            continue
        allowed.append(dict(qualified=passed, record=record['id'],
                            key=record['qualification_contract_fingerprint'],
                            contract=contract, settings={k: cfg[k] for k in SETTINGS}))
    # Prefer a passing configuration. Never quietly trade a qualifying contract
    # for a cheaper one on a started ranking.
    return max(allowed, default=None, key=lambda j: (j['qualified'], not j['settings']['think']))


def rows_for(series, target):
    return {s['qualityCohortFingerprint']: g['headline']
            for s in series if s.get('qualityCohortFingerprint')
            for g in s['groups'] if g['model'] == target['model'] and g['host'] == target['host']
            and g['headline']['reasoningMode'] == target['mode'] and g['headline'].get('catalogProgress')}


def strict_questions(catalog):
    def strict(prompt):
        d = prompt.get('deterministic_scoring') or {}
        return (prompt['evaluation_authority'] == 'deterministic' and d.get('strict') is True
                and d.get('type') in ('numeric', 'json') and prompt.get('expected_answer') not in (None, '')
                and not (d.get('semantic_validator') or d.get('validator') or prompt.get('semantic_validator')))
    return sorted((p for p in catalog['prompts'] if strict(p)), key=lambda p: (p['level'], p['_id']))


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


def propose(config, target, judge, catalog, rows, history, get):
    """Each release can park its own target. A series always resumes by its native token."""
    key = target['id']
    total = len(catalog['prompts'])
    info = dict(id=key, mode=target['mode'], model=target['model'], host=target['host'],
                priority=target['priority'], total=total, covered=0)

    def skip(reason):
        return dict(info, status=reason)

    existing = {c: h['catalogProgress']['covered'] for c, h in rows.items()}
    if any(v == total and not rows[k].get('promptContentStale') for k, v in existing.items()):
        return dict(info, status='complete', covered=total)
    if target['host'] == config['judge']['host'] or target.get('protected'):
        return skip('protected')
    if target['model'].casefold() == config['judge']['model'].casefold():
        return skip('self-judging')
    previous = [r for r in history if r['target'] == key]
    if any(r['hold'] for r in previous):
        return skip('review receipt')
    if not judge:
        return skip('judge unavailable')
    runs = [r for r in previous if r['judgeKey'] == judge['key']]
    if len(runs) < len(previous) and any(not r['strict'] for r in previous if r not in runs):
        return skip('judge changed')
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
    budget_only = co and rows[co]['catalogProgress'].get('budgetOnly') == before
    if co and (rows[co].get('promptContentStale') or
               not (rows[co]['catalogProgress']['canComplete'] or (strict and budget_only))):
        return skip('series not resumable')
    mode = target['mode']
    execution = config['execution'][mode]
    blocked = ready(get, target, mode == 'on', execution['force_num_ctx'])
    if blocked:
        return skip(blocked)
    limit = min(total - before, 1 if judge['settings']['think'] or target.get('cpu') else batch_size(runs))
    selection = dict(host=target['host'], model=target['model'], cohort=co)
    if co and not budget_only:
        try:
            confirmed = preview(get, selection, limit, before, total)
        except HTTPError as e:
            if e.code != 409:
                raise
            return skip('pending grading or stale series')
    if co and not strict:
        body = dict(completion=confirmed)
    else:
        # A strict pilot never confirms an unrestricted completion: the next
        # prompt chosen by the general ranking may require a model verdict.
        done = {pid for r in runs for pid in r['prompts']}
        if strict:
            choices = [p for p in strict_questions(catalog) if p['_id'] not in done]
            if not choices:
                return skip('awaiting qualification')
        else:
            suite, = [s for s in catalog['prompt_suites'] if s['id'] == 'ranking-v2' and s['available']]
            by_id = {p['_id']: p for p in catalog['prompts']}
            choices = [by_id[pid] for pid in suite['prompt_ids']]
        prompts = choices[:limit]
        limit = len(prompts)
        body = dict(targets=[dict(host=target['host'], model=target['model'])],
                    levels=sorted({p['level'] for p in prompts}), prompt_ids=[p['_id'] for p in prompts],
                    judge_config=judge['settings'], execution_config=execution,
                    execution_mode='latency', multi_judge='off')
    require(1 <= limit <= 4, 'invalid size')
    return dict(info, status='ready', body=body, judge=judge, count=limit, strict=strict,
                hosts=sorted([target['host'], judge['settings']['host']]))


def inspect(config, get, history):
    catalog = get(API + 'prompts')
    require(catalog_hash(catalog) == config['catalog'] and
            fingerprint(get(API + 'scoring-profile')) == config['scoringProfile'], 'catalog or scoring drift')
    judge = choose_judge(config, get(API + 'judge/qualifications'))
    if judge and ready(get, config['judge'], judge['settings']['think'], config['judge']['context']):
        judge = None
    prefs = {p['hostUrl']: pins_of(p) for p in get(PINS)}
    host = config['judge']['host']
    require(prefs.get(host) == config['pins'][host] and any(
        p['model'] == config['judge']['model'] and p['contextSize'] == config['judge']['context']
        for p in prefs[host]), 'judge pin changed')
    series = get(API + 'generalist-leaderboard?axis=quality&series=all&reasoningMode=all')['series']
    lines = []
    for t in sorted(config['targets'], key=lambda target: target['priority']):
        if not prefs.get(t['host']) or prefs[t['host']] != config['pins'][t['host']]:
            lines.append(dict(id=t['id'], status='pin changed'))
            continue
        try:
            lines.append(propose(config, t, judge, catalog, rows_for(series, t), history, get))
        except HTTPError as exc:
            if exc.code not in (404, 409, 422):
                raise
            lines.append(dict(id=t['id'], status='profile or ranking unavailable'))
    return lines
