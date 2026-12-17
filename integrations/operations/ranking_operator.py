#!/usr/bin/env python3
"""Run at most one approved ranking bite through the Core operator protocol."""
import argparse
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from uuid import uuid4

from ranking_plan import API, PINS, REPLAY, active_seconds, inspect, leaderboard, pins_of, require, rows_for
from ranking_queue import Queue


def now():
    return datetime.now(timezone.utc)


def iso(at=None):
    return (at or now()).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def read(path):
    return json.loads(path.read_text())


def write(path, obj, *, replace=False):
    """Atomic and durable. A dispatch marker must survive loss of the process."""
    tmp = path.with_name('.' + uuid4().hex)
    with tmp.open('x') as f:
        json.dump(obj, f, indent=2, ensure_ascii=False, allow_nan=False)
        f.flush()
        os.fsync(f.fileno())
    if replace:
        tmp.replace(path)
    else:
        os.link(tmp, path)
        tmp.unlink()
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def conflicts(line, jobs, at, minutes):
    hosts = {urlsplit(h).hostname for h in line['hosts']}
    for job in jobs:
        if job['state'] not in ('reserved', 'running', 'dispatching', 'uncertain'):
            continue
        if job['state'] == 'reserved':
            r = job['reservation']
            if r['end'] <= iso(at) or r['start'] >= iso(at + timedelta(minutes=minutes)):
                continue
        if hosts.intersection(urlsplit(h).hostname for h in job['hosts']):
            return job['id']
    return None


def snapshot(config, get, hosts):
    preferences = {h['hostUrl']: h for h in get(PINS)}
    runtime = get('/api/nerve-center/runtime-coordination/active')
    active = get(API + 'batches/active')
    observations = {}
    for host in hosts:
        entry = preferences[host]
        live, pins = entry['live'], pins_of(entry)
        running = live.get('runningModels') or []
        loaded = live.get('online') and live.get('allPinnedLoaded') and pins == config['pins'][host] and all(
            any(m['name'] == p['model'] and (not p['contextSize'] or m.get('contextLength') == p['contextSize'])
                for m in running) for p in pins)
        observations[host] = dict(pins=pins, loaded=bool(loaded),
                                  claim=(entry.get('benchmarkClaim') or {}).get('batchId'))
    topology = runtime['physicalResources']
    # Native admission (and operator finish) still checks all device aliases.
    busy = (active or runtime['maintenance'] or runtime['drain'] or runtime['coreWriters']
            or runtime['hostControls'] or not topology['configurationValid'] or topology['mappingChangeBlocked']
            or any(set(hosts).intersection(w['hosts']) for w in runtime['workloads'])
            or any(i.get('host') in hosts for i in runtime['inferences'])
            or any(not e['loaded'] or e['claim'] for e in observations.values()))
    return dict(at=iso(), hosts=observations, clear=not busy,
                workloads=[w['batchId'] for w in runtime['workloads'] if w.get('batchId')])


def check_release(job, receipt):
    rec = read(receipt)
    require(job['id'] == rec['queueRequestId'] and job['state'] == rec['state']
            and job['dispatchId'] == rec['dispatchId'] == job['releaseReceipt']['operationId']
            and job['releaseReceipt']['receiptSha256'] == digest(receipt)
            and job['releaseReceipt']['receiptRef'] == rec['receiptRef']
            and rec['runtimeReleased'] is True and rec['after']['clear'] is True, 'release not verified')
    return rec


def subscription_result(result, profile, execution, cohort):
    """A portable, isolated call must carry zero spend and no fallback."""
    receipt = result.get('execution_receipt') or {}
    identity = receipt.get('identity') or {}
    usage = receipt.get('usage') or {}
    proof = receipt.get('execution') or {}
    settings = result.get('execution_settings') or {}
    return (result.get('success') is True and result.get('execution_target') == profile
            and result.get('quality_cohort_fingerprint') == cohort
            and settings.get('think') is True and settings.get('sampling_profile') == 'production'
            and receipt.get('schema') == 'agentx.worker-receipt/v1'
            and receipt.get('executionProfile') == 'portable' and receipt.get('finalState') == 'succeeded'
            and (receipt.get('result') or {}).get('contractSatisfied') is True and not receipt.get('violations')
            and re.fullmatch('[a-f0-9]{64}', receipt.get('fingerprint') or '') is not None
            and (identity.get('provider') or {}).get('name') == profile['provider']
            and (identity.get('model') or {}).get('name') == profile['model']
            and identity.get('adapter') == profile['adapter']
            and (identity.get('environment') or {}).get('fingerprint') == profile['profile']['fingerprint']
            and proof.get('source') == 'openclaw' and proof.get('mode') == 'model'
            and proof.get('targetFingerprint') == profile['catalogFingerprint']
            and proof.get('modelCalls') == 1 and proof.get('toolsExecuted') == 0
            and all(proof.get(k) is True for k in ('noMemory', 'noAgentPrompt', 'noTools',
                                                   'noRuntimeFallback', 'providerRoutingPinned'))
            and proof.get('reasoningEffort') == 'low'
            and proof.get('outputLimitMode') == 'verified-usage'
            and type(proof.get('providerMaxOutputTokens')) is int
            and proof['providerMaxOutputTokens'] >= execution['response_max_tokens']
            and usage.get('costNanodollars') == 0 and usage.get('turns') == 1 and usage.get('toolCalls') == 0
            and 0 < usage.get('outputTokens', 0) <= execution['response_max_tokens']
            and 0 <= usage.get('durationMs', -1) <= execution['per_test_timeout_ms'])


def subscription_batch(batch, line, head):
    intent = line['body']
    profile, = intent['targets']
    execution = intent['execution_config']
    actual = batch.get('execution_config') or {}
    return (batch.get('targets') == [profile] and not batch.get('spend_grant')
            and all(actual.get(k) == v for k, v in execution.items())
            and all(actual.get(k) is None for k in ('seed', 'temperature', 'top_p'))
            and head.get('executionTarget') == profile and head.get('rankable') is True
            and head.get('providerCostNanodollars') == 0
            and {result.get('prompt_id') for result in batch['results']} == set(intent['prompt_ids'])
            and all(subscription_result(r, profile, execution, batch['quality_cohort_fingerprint'])
                    for r in batch['results']))


def repair_result(config, target, line, batch, result):
    """Compare the single persisted answer with the approved and frozen budgets."""
    goal = line['body']['execution_config']
    actual = batch.get('execution_config') or {}
    campaign = batch.get('inference_contract_campaign') or {}
    candidates = campaign.get('candidates') or []
    if len(candidates) != 1:
        return False
    candidate = candidates[0]
    contract = candidate.get('contract') or {}
    artifact = contract.get('artifact') or {}
    context = contract.get('contextBudget') or {}
    mode = candidate.get('mode') or {}
    frozen = candidate.get('execution') or {}
    settings = result.get('execution_settings') or {}
    truncation = result.get('truncation') or {}
    think, budget, window = goal['think'], goal['response_max_tokens'], goal['force_num_ctx']
    profile = goal.get('sampling_profile', 'controlled')
    score = result.get('quality_score')
    return (batch.get('execution_mode') == 'latency' and not batch.get('catalog_completion')
            and batch['prompt_ids'] == line['body']['prompt_ids'] == [result.get('prompt_id')]
            and all(actual.get(k) == v for k, v in goal.items())
            and actual.get('response_max_tokens_source') == 'caller'
            and settings.get('sampling_profile') == (frozen.get('sampling') or {}).get('profile') == profile
            and settings.get('think') is mode.get('think') is think and mode.get('sendThink') is True
            and settings.get('think_mode') == mode.get('name') == ('explicit_thinking' if think else 'final_only')
            and settings.get('rankable_mode') is mode.get('rankable') is True
            and result.get('model') == candidate.get('model') == target['model']
            and result.get('host') == candidate.get('host') == target['host']
            and artifact.get('runtimeFingerprint') == target['runtime']
            and (result.get('model_digest') == settings.get('artifact_digest') == candidate.get('artifactDigest')
                 == artifact.get('digest') == target['digest'])
            and candidate.get('contractFingerprint') and campaign.get('requestFingerprint')
            and settings.get('inference_contract_fingerprint') == candidate['contractFingerprint']
            == (contract.get('snapshot') or {}).get('fingerprint')
            and settings.get('inference_contract_request_fingerprint') == campaign['requestFingerprint']
            and context.get('windowTokens') == frozen.get('num_ctx') == settings.get('num_ctx') == window
            and frozen.get('num_predict_source') == 'caller'
            and (context.get('output') or {}).get('reservedTokens') == frozen.get('num_predict')
            == settings.get('num_predict') == truncation.get('response_limit') == budget
            and result.get('quality_cohort_fingerprint') == batch.get('quality_cohort_fingerprint')
            and result.get('scorer_version') == config['scorer'] and result.get('success') is True
            and not result.get('excluded_from_leaderboard') and not result.get('judge_error')
            and type(score) in (int, float) and 0 <= score <= 10
            and not result.get('response_truncated') and not any(truncation.get(k) for k in (
                'response_truncated', 'input_truncated', 'hidden_response_cap', 'thinking_only_response'))
            and isinstance(result.get('response'), str) and bool(result['response'].strip()))


class Operator:
    def __init__(self, directory):
        self.root = directory
        self.log = directory / 'receipts'
        self.config = read(directory / 'plan.json')
        self.queue = Queue(self.config)
        self.actor = self.config['actor']
        self.stop = directory / 'STOP'
        self.minutes = 12
        require(re.fullmatch('[a-z0-9-]{1,48}', self.config['key']), 'invalid campaign key')
        require(len({t['id'] for t in self.config['targets']}) == len(self.config['targets']), 'duplicate id')
        require(all(t['id'] != REPLAY for t in self.config['targets']), 'reserved target id')
        for mode, cfg in self.config['execution'].items():
            require(mode in ('on', 'off') and cfg['think'] is (mode == 'on')
                    and cfg['repeats'] == 1 and cfg['early_stop_enabled'] is False, 'generation contract')

    def stopped(self):
        extra = self.config.get('stopFile')
        return self.stop.exists() or (bool(extra) and Path(extra).exists())

    def api(self, path, body=None):
        req = Request(self.config['origin'] + path,
                      headers={'X-Service-Caller': self.actor, 'Content-Type': 'application/json',
                               'Origin': self.config['origin']},
                      data=json.dumps(body).encode() if body is not None else None)
        with urlopen(req, timeout=300 if body else 45) as res:
            result = json.load(res)
        require(result.get('status') in ('ok', 'success') or result.get('ok') is True, 'unexpected API response')
        return result.get('data', result)

    def report(self, state, **details):
        result = dict(at=iso(), state=state, **details)
        write(self.root / 'status.json', result, replace=True)
        print(json.dumps(result), flush=True)

    def path(self, name):
        return self.log / (self.tag + '-' + name + '.json')

    def ledger(self):
        history, pending = [], []
        for path in sorted(self.log.glob('*-request.json')):
            self.tag = path.name.removesuffix('-request.json')
            request = read(path)
            require(request['key'] == self.tag and self.tag.startswith(self.config['key'] + '-'), 'wrong ledger')
            if not self.path('final').exists():
                pending.append(self.tag)
                continue
            final = read(self.path('final'))
            require(final['key'] == self.tag, 'wrong final key')
            require(final['id'] == read(self.path('queue'))['id'] and
                    final['executor']['receiptRef'] == request['executor']['receiptRef'], 'changed request')
            if not final.get('dispatchId'):
                require(final['state'] == 'cancelled' and not self.path('sent').exists(), 'ambiguous cancellation')
                continue
            rec = check_release(final, self.path('receipt'))
            if rec.get('violation'):
                raise ValueError('shared judge or strict scoring violation: ' + self.tag)
            if rec.get('progress'):
                history.append(dict(rec['progress'], finished=final['finishedAt'], job=final['id'],
                                    batch=rec.get('batch'), tag=self.tag))
        require(len(pending) <= 1, 'multiple unresolved requests')
        history.sort(key=lambda r: datetime.fromisoformat(r['finished']))
        return history, pending

    def finish(self, job, receipt):
        if job['state'] in ('running', 'dispatching', 'uncertain'):
            job = self.queue.call('finish-operator', job, file=receipt)
        record = check_release(job, receipt)
        write(self.path('final'), job)
        self.report('released', job=job['id'], batch=record.get('batch'), outcome=job['state'],
                    progress=record.get('progress'), violation=record.get('violation'))

    def collect(self, job, line, batch_id):
        judge_host = line['judge']['settings']['host']
        self.report('observing', batch=batch_id, job=job['id'], target=line['id'], before=line['covered'],
                    count=line['count'], strict=line['strict'])
        while True:
            batch = self.api(API + 'batch/' + batch_id + '?include_all_results=true')
            require(batch['_id'] == batch_id and batch['control_caller'] == self.actor
                    and batch['models'] == [line['model']] and batch['host'] == line.get('batchHost', line['host'])
                    and batch['total_tests'] == line['count'], 'native identity mismatch')
            if batch['status'] in ('completed', 'stopped', 'interrupted', 'failed') and (
                    batch['judge_status'] not in ('running', 'queued', 'pending')):
                break
            if not self.path('during').exists():
                during = snapshot(self.config, self.api, line['hosts'])
                if batch_id in during['workloads']:
                    write(self.path('during'), during)
            time.sleep(8)
        after = snapshot(self.config, self.api, line['hosts'])
        if not after['clear']:
            self.report('waiting for release', job=job['id'], batch=batch_id)
            return
        events = self.api(API + 'batch/' + batch_id + '/timeline')['timeline']
        acquired = [e for e in events if e['event'] == 'benchmark_claim_acquired' and e['batchId'] == batch_id]
        releases = [e for e in events if e['event'] == 'benchmark_claim_released' and e['batchId'] == batch_id]
        claimed = {h for event in releases for h in event['details']['hosts']}
        # A cloud contender requests the shared judge alone. Native admission
        # still emits acquisition and release, both without exclusive claims.
        cloud = line.get('batchHost') == 'harness'
        expected_claims = set() if cloud else {line['host']}
        require(releases and expected_claims <= claimed, 'missing native release')
        sharing = (bool(acquired) and all(set(e['details']['requested']) == set(line['hosts'])
                                         and set(e['details']['hosts']) == expected_claims for e in acquired)
                   and claimed == expected_claims)
        co = batch.get('quality_cohort_fingerprint')
        target, = [t for t in self.config['targets'] if t['id'] == line['id']]
        head = rows_for(leaderboard(self.api, cloud), target).get(co, {})
        counts = head.get('catalogProgress', {})
        covered = counts.get('covered')
        methods = [r.get('scoring_method') for r in batch['results']]
        judge = batch.get('judge_config') or {}
        intent = line['body']
        during = read(self.path('during')) if self.path('during').exists() else None
        violation = (not sharing or (judge.get('multi_judge') or {}).get('enabled') is True
                     or judge.get('voting_count', 1) != 1 or judge_host in claimed or bool(during and (during['hosts'][judge_host]['claim']
                     or not during['hosts'][judge_host]['loaded']))
                     or judge.get('execution_contract') != line['judge']['contract']
                     or any(judge.get(k) != v for k, v in line['judge']['settings'].items())
                     or (line['strict'] and any(m not in ('deterministic', 'empty_response', 'response_contract_failed', 'exec_failed',
                                                          'pending') for m in methods)))
        match = (batch.get('catalog_completion') or {}).get('token') == intent['completion']['token'] \
            if 'completion' in intent else set(batch['prompt_ids']) == set(intent['prompt_ids'])
        status = ('cancelled' if batch['status'] == 'stopped' else 'completed' if batch['status'] == 'completed'
                  and not batch['failed'] and not batch['judge_failed'] else 'failed')
        candidates = (batch.get('inference_contract_campaign') or {}).get('candidates') or []
        repair = 'repairFingerprint' in line
        if cloud or repair:
            # The batch summary omits worker receipts. Read the individual
            # records without storing answer text in the operator ledger.
            details = []
            for row in batch['results']:
                require(re.fullmatch('[0-9a-f]{24}', row['id']), 'invalid result identity')
                result = self.api(API + 'results/' + row['id'])
                require(result['_id'] == row['id'] and result['batch_id'] == batch_id, 'changed result identity')
                details.append(result)
            batch = dict(batch, results=details)
            if repair:
                correct = len(details) == 1 and repair_result(self.config, target, line, batch, details[0])
            else:
                correct = target.get('subscription') == intent['targets'][0] and subscription_batch(batch, line, head)
        else:
            correct = len(candidates) == 1 and candidates[0]['artifactDigest'] == target['digest']
        correct = correct and batch['execution_config']['think'] is (target['mode'] == 'on') and match
        hold = not (correct and not violation and status == 'completed' and batch['authority_state'] == 'authoritative'
                    and co and co not in target['prior'] and (not line['cohort'] or co == line['cohort'])
                    and covered == line['covered'] + line['count'] and counts['total'] == line.get('catalogTotal', line['total'])
                    and len(methods) == line['count'] and not {'pending', 'exec_failed'}.intersection(methods)
                    and counts['graded'] + counts['budgetOnly'] == covered)
        progress = dict(target=line['id'], judgeKey=line['judge']['key'], cohort=co, count=line['count'],
                        covered=covered, graded=counts.get('graded'), budgetOnly=counts.get('budgetOnly'),
                        strict=line['strict'], methods=methods, prompts=batch['prompt_ids'], hold=hold,
                        activeSeconds=active_seconds(events, batch_id, line['count']),
                        seconds=round((now() - datetime.fromisoformat(job['dispatchedAt'])).total_seconds()))
        if repair:
            proof = details[0] if len(details) == 1 else {}
            settings = proof.get('execution_settings') or {}
            answer = proof.get('response')
            progress.update(repairFingerprint=line['repairFingerprint'], total=line['total'],
                            resultId=proof.get('_id'), promptFingerprint=proof.get('prompt_fingerprint'),
                            contract=settings.get('inference_contract_fingerprint'),
                            responseSha256=hashlib.sha256(answer.encode()).hexdigest() if isinstance(answer, str) else None,
                            visible=isinstance(answer, str) and bool(answer.strip()),
                            budget=settings.get('num_predict'), context=settings.get('num_ctx'),
                            timeout=batch['execution_config'].get('per_test_timeout_ms'))
        if cloud:
            progress.update(subscriptionFingerprint=intent['targets'][0]['fingerprint'],
                            workerReceipts=[(r.get('execution_receipt') or {}).get('fingerprint')
                                            for r in batch['results']])
        self.receipt(job, status, after, batch=batch_id, nativeState=batch['status'], stop=batch.get('stop_request'),
                     acquired=acquired, shared=sharing, release=releases, progress=progress, violation=violation)

    def collect_replay(self, job, line, result=None):
        # The durable sent fence precedes the sole POST. Every subsequent
        # observation uses the original key, even after a lost response.
        if result is None:
            result = self.api(API + 'grade-replays/' + self.tag)
        body = line['body']
        sources = body['sources']
        ids = [s['resultId'] for s in sources]
        require(result['requestId'] == self.tag and result['queueRequestId'] == job['id']
                and result['dispatchId'] == job['dispatchId']
                and result['workloadId'] == 'grade-replay:' + self.tag
                and result['sourceIds'] == ids and len(ids) == line['count']
                and all(result[k] == body[k] for k in ('scorerVersion', 'qualificationId', 'qualificationFingerprint')),
                'replay identity mismatch')
        state = result['state']
        require(state in ('running', 'completed', 'partial', 'failed', 'refused'), 'uncertain replay, reconcile ' + self.tag)
        if state == 'running' or result.get('runtimeReleased') is not True:
            self.report('observing', job=job['id'], replay=self.tag, target=REPLAY,
                        before=line['covered'], count=line['count'])
            return
        after = snapshot(self.config, self.api, line['hosts'])
        if not after['clear']:
            self.report('waiting for release', job=job['id'], replay=self.tag)
            return

        grades = result.get('grades') or []
        methods = ('deterministic', 'quick', 'reference', 'decomposed', 'llm_judge')
        def rejected(g):
            return (isinstance(g, dict) and g.get('rejected') == 'GRADE_REPLAY_SCORE'
                    and 'quality_score' not in g and 'scoring_method' not in g)
        skips = [g.get('resultId') for g in grades if rejected(g)] if isinstance(grades, list) else []
        verified = (state == ('partial' if skips else 'completed')
                    and not result.get('errorCode') and isinstance(grades, list)
                    and len(grades) == len(ids) and all(
                        isinstance(g, dict) and all(g.get(k) == s[k] for k in ('resultId', 'promptId', 'responseSha256'))
                        and (rejected(g) or ('rejected' not in g and type(g.get('quality_score')) in (int, float)
                                            and 0 <= g['quality_score'] <= 10 and g.get('scoring_method') in methods))
                        for s, g in zip(sources, grades)))
        covered = line['covered'] + (len(ids) - len(skips) if verified else 0)
        progress = dict(target=REPLAY, count=len(ids), covered=covered, total=line['total'],
                        judgeKey=body['qualificationFingerprint'], sourceIds=ids, hold=not verified,
                        rejectedIds=skips if verified else [],
                        replayFingerprint=line['replayFingerprint'], prompts=[s['promptId'] for s in sources],
                        seconds=round((now() - datetime.fromisoformat(job['dispatchedAt'])).total_seconds()))
        if 'repairFingerprint' in line:
            progress['repairFingerprint'] = line['repairFingerprint']
        self.receipt(job, 'completed' if verified else 'failed', after, nativeState=state, replay=result,
                     progress=progress, shared=True, violation=False)

    def receipt(self, job, state, after, **evidence):
        path = self.path('receipt')
        rec = dict(contract='agentx.operator-heavy-work/v1', queueRequestId=job['id'], dispatchId=job['dispatchId'],
                   actor=self.actor, receiptRef=self.queue.receipt_ref(path.name), state=state,
                   runtimeReleased=True, after=after, issuedAt=iso(), **evidence)
        write(path, rec)
        self.finish(job, path)

    def native_tag(self):
        return 'rank-' + self.tag.rsplit('-', 1)[1]

    def recover_launch(self, line, natively_sent):
        # Only the single writer can produce this tag. A completion is tied to
        # its exact server-generated token, caller and dispatch time. Unknown
        # or ambiguous identities stay fenced, even after the window expires.
        body = line['body']
        token = body.get('completion', {}).get('token')
        query = 'limit=50' if token else 'tag=' + self.native_tag()
        result = self.api(API + 'batches?' + query)
        matches = [b for b in result['batches'] if b.get('control_caller') == self.actor
                   and b.get('host') == line.get('batchHost', line['host']) and b.get('models') == [line['model']]
                   and ('batchHost' not in line or b.get('targets') == body['targets'])
                   and b.get('total_tests') == line['count'] and b['started_at'] >= natively_sent['at']
                   and ((token and (b.get('catalog_completion') or {}).get('token') == token)
                        or (not token and self.native_tag() in b['tags']
                            and set(b['prompt_ids']) == set(body['prompt_ids'])))]
        require(len(matches) == 1, 'uncertain native response, reconcile ' + self.tag)
        write(self.path('launch'), dict(batch_id=matches[0]['_id'], recovered=True))

    def known_conflict(self, line):
        # Only the structured, pre-admission conflicts. A generic 409, a
        # timeout or an admission error can never prove absence of effects.
        path = self.path('http')
        if not path.exists():
            return None
        response = read(path)
        if response['status'] != 409:
            return None
        try:
            detail = json.loads(response['detail'])
        except ValueError:
            return None
        if detail.get('status') == 'error' and (
            (detail.get('error') == 'Another batch is already running' and
             (detail.get('active_batch') or {}).get('id')) or
            (detail.get('code') == 'EXECUTION_HOST_PROFILING' and detail.get('host') == line['host']
             and detail.get('active_profiling'))):
            return detail['error']
        return None

    def reconcile(self):
        # This path is also used after a restart. It never posts a batch.
        request = read(self.path('request'))
        line = read(self.path('intent'))
        if self.path('queue').exists():
            job = self.queue.call('show', read(self.path('queue')))
        else:
            matches = [j for j in self.queue.jobs() if j['key'] == request['key']]
            require(len(matches) == 1, 'submit response missing, check original key ' + request['key'])
            job = self.queue.call('show', matches[0])
            write(self.path('queue'), job)
        require(job['key'] == self.tag and job['executor']['receiptRef'] == request['executor']['receiptRef']
                and set(job['hosts']) == set(line['hosts']), 'wrong queue job')
        if not job.get('dispatchId'):
            require(not self.path('sent').exists(), 'lost dispatch')
            if job['state'] in ('requested', 'reserved'):
                job = self.queue.call('cancel', job)
            require(job['state'] == 'cancelled' and not job.get('dispatchId'), 'withdrawal not confirmed')
            write(self.path('final'), job)
            self.report('withdrawn', job=job['id'])
        elif self.path('receipt').exists():
            self.finish(job, self.path('receipt'))
        elif not self.path('sent').exists():
            # The sole writer always fsyncs the sent fence before the POST.
            after = snapshot(self.config, self.api, line['hosts'])
            if after['clear']:
                self.receipt(job, 'cancelled', after, notSent=True)
        else:
            require(read(self.path('sent'))['dispatchId'] == job['dispatchId'], 'dispatch changed')
            if line['id'] == REPLAY:
                return self.collect_replay(job, line)
            if not self.path('launch').exists():
                conflict = self.known_conflict(line)
                if conflict:
                    after = snapshot(self.config, self.api, line['hosts'])
                    if after['clear']:
                        self.receipt(job, 'cancelled', after, refusal=conflict)
                    return
                self.recover_launch(line, read(self.path('sent')))
            self.collect(job, line, read(self.path('launch'))['batch_id'])

    def start(self, line, history):
        self.tag = self.config['key'] + '-' + uuid4().hex
        ref = self.queue.receipt_ref(self.path('receipt').name)
        at = now()
        if line['id'] == REPLAY:
            binding = json.dumps(line['body'], sort_keys=True, ensure_ascii=False,
                                 separators=(',', ':'), allow_nan=False).encode()
            label = 'Replay ' + hashlib.sha256(binding).hexdigest() + ' · Ranking regrade'
        elif 'repairFingerprint' in line:
            label = f"Repair {line['model']} ({line['mode']}) · {line['body']['prompt_ids'][0]}"
        else:
            label = f"Ranking {line['model']} ({line['mode']})"
        request = dict(kind='diagnostic', key=self.tag, title=(
                       f"{label} · {line['covered']}/{line['total']} +{line['count']}")[:200],
                       hosts=line['hosts'], estimatedMinutes=self.minutes, source=self.config['source'],
                       notBefore=iso(at - timedelta(seconds=10)), startBefore=iso(at + timedelta(minutes=4)),
                       executor=dict(mode='operator', receiptRef=ref))
        if self.stopped():
            return
        write(self.path('intent'), line)
        write(self.path('request'), request)
        job = self.queue.call('submit', file=self.path('request'))
        require(job['key'] == self.tag and set(job['hosts']) == set(line['hosts'])
                and job['executor']['receiptRef'] == ref and job['state'] == 'requested', 'request mismatch')
        write(self.path('queue'), job)
        if self.stopped():
            return self.reconcile()
        job = self.queue.call('reserve', job, start=iso())
        require(job['state'] == 'reserved', 'Core did not reserve')
        # Recheck the native preview, qualification, roster and exact scoring
        # content after reservation. A changed selection cannot be widened.
        fresh = next(r for r in inspect(self.config, self.api, history) if r['id'] == line['id'])
        before = snapshot(self.config, self.api, line['hosts'])
        if self.stopped() or fresh != line or not before['clear'] or iso() >= request['startBefore']:
            return self.reconcile()
        write(self.path('before'), before)
        job = self.queue.call('begin-operator', job)
        require(job['dispatchId'] and job['state'] in ('dispatching', 'running'), 'missing dispatch')
        write(self.path('begin'), job)
        if self.stopped() or iso() >= min(job['reservation']['end'], request['startBefore']):
            return self.reconcile()
        body = dict(line['body'])
        replay = line['id'] == REPLAY
        if replay:
            body.update(requestId=self.tag, queueRequestId=job['id'], dispatchId=job['dispatchId'])
        elif 'completion' not in body:
            body.update(run_name='Ranking · ' + self.tag, tags=['small-batch', self.native_tag()])
        write(self.path('sent'), dict(dispatchId=job['dispatchId'], at=iso()))
        try:
            result = self.api(API + ('grade-replays' if replay else 'batch'), body)
        except HTTPError as err:
            write(self.path('http'), dict(status=err.code, detail=err.read(4096).decode(errors='replace')))
            if replay or self.known_conflict(line):
                return self.reconcile()
            raise
        write(self.path('launch'), result)
        if replay:
            return self.collect_replay(job, line, result)
        self.collect(job, line, result['batch_id'])

    def recover_timing(self, item, preview):
        # Reading old timing is optional and can never block receipt
        # reconciliation or amend the release evidence.
        if (item['hold'] or 'activeSeconds' in item or item['seconds'] <= 55
                or item['count'] != 1 or not item['batch']):
            return
        path = self.log / (item['tag'] + '-timing.json')
        if path.exists():
            saved = read(path)
            if saved['batch'] == item['batch']:
                item['activeSeconds'] = saved['active']
            return
        try:
            events = self.api(API + 'batch/' + item['batch'] + '/timeline')['timeline']
        except (OSError, ValueError, KeyError):
            return
        item['activeSeconds'] = active_seconds(events, item['batch'], 1)
        if not preview:
            write(path, dict(batch=item['batch'], active=item['activeSeconds']))

    def tick(self, preview=False):
        history, pending = self.ledger()
        if pending:
            self.tag = pending[0]
            if preview:
                return print('Reconciliation pending', self.tag)
            return self.reconcile()
        if not preview and self.stopped():
            return self.report('stopped')
        if history and not preview:
            last = max(datetime.fromisoformat(r['finished']) for r in history)
            if now() < last + timedelta(seconds=120):
                return self.report('cooldown', until=iso(last + timedelta(seconds=120)))
        if not preview and (self.root / 'status.json').exists():
            status = read(self.root / 'status.json')
            if status['state'] == 'waiting' and status.get('nextRead', '') > iso():
                return
        for item in history:
            self.recover_timing(item, preview)
        lines = inspect(self.config, self.api, history)
        jobs = self.queue.jobs()
        selected = None
        for row in lines:
            if row['status'] == 'ready':
                overlap = conflicts(row, jobs, now(), self.minutes)
                if overlap:
                    row.update(status='reserved', conflict=overlap)
                elif not snapshot(self.config, self.api, row['hosts'])['clear']:
                    row.update(status='occupied')
                elif not selected:
                    selected = row
        view = [{k: v for k, v in r.items() if k not in ('body', 'judge')} for r in lines]
        if preview:
            return print(json.dumps(view, indent=2))
        write(self.root / 'series.json', dict(at=iso(), series=view), replace=True)
        if selected:
            self.report('selected', target=selected['id'], count=selected['count'], strict=selected['strict'],
                        qualificationRecord=selected['judge']['record'])
            self.start(selected, history)
        else:
            reasons = {r['status'] for r in lines}
            delay = 2 if reasons.intersection({'reserved', 'occupied'}) else 15
            self.report('waiting', reasons=sorted(reasons), nextRead=iso(now() + timedelta(minutes=delay)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--tick', action='store_true', help='operate the approved plan once, including live dispatch')
    args = parser.parse_args()
    os.umask(0o077)
    operator = Operator(args.directory.resolve())
    with (operator.root / '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_NB | fcntl.LOCK_EX)
        try:
            operator.tick(preview=not args.tick)
        except Exception as exc:
            if args.tick:
                operator.report('review', reason=str(exc)[:220], tag=getattr(operator, 'tag', None))
            raise


if __name__ == '__main__':
    main()
