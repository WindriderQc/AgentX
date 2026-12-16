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

from ranking_plan import API, PINS, active_seconds, inspect, pins_of, require, rows_for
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
                    and batch['models'] == [line['model']] and batch['host'] == line['host']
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
        require(line['host'] in claimed, 'missing native release')
        sharing = (bool(acquired) and all(set(e['details']['requested']) == set(line['hosts'])
                                         and set(e['details']['hosts']) == {line['host']} for e in acquired)
                   and claimed == {line['host']})
        co = batch.get('quality_cohort_fingerprint')
        series = self.api(API + 'generalist-leaderboard?axis=quality&series=all&reasoningMode=all')['series']
        head = rows_for(series, line).get(co, {})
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
        target, = [t for t in self.config['targets'] if t['id'] == line['id']]
        candidates = (batch.get('inference_contract_campaign') or {}).get('candidates') or []
        correct = (len(candidates) == 1 and candidates[0]['artifactDigest'] == target['digest']
                   and batch['execution_config']['think'] is (target['mode'] == 'on') and match)
        hold = not (correct and not violation and status == 'completed' and batch['authority_state'] == 'authoritative'
                    and co and co not in target['prior'] and (not line['cohort'] or co == line['cohort'])
                    and covered == line['covered'] + line['count'] and counts['total'] == line['total']
                    and len(methods) == line['count'] and not {'pending', 'exec_failed'}.intersection(methods)
                    and counts['graded'] + counts['budgetOnly'] == covered)
        progress = dict(target=line['id'], judgeKey=line['judge']['key'], cohort=co, count=line['count'],
                        covered=covered, graded=counts.get('graded'), budgetOnly=counts.get('budgetOnly'),
                        strict=line['strict'], methods=methods, prompts=batch['prompt_ids'], hold=hold,
                        activeSeconds=active_seconds(events, batch_id, line['count']),
                        seconds=round((now() - datetime.fromisoformat(job['dispatchedAt'])).total_seconds()))
        self.receipt(job, status, after, batch=batch_id, nativeState=batch['status'], stop=batch.get('stop_request'),
                     acquired=acquired, shared=sharing, release=releases, progress=progress, violation=violation)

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
                   and b.get('host') == line['host'] and b.get('models') == [line['model']]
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
        request = dict(kind='diagnostic', key=self.tag, title=(f"Ranking {line['model']} ({line['mode']})"
                       f" · {line['covered']}/{line['total']} +{line['count']}")[:200],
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
        if 'completion' not in body:
            body.update(run_name='Ranking · ' + self.tag, tags=['small-batch', self.native_tag()])
        write(self.path('sent'), dict(dispatchId=job['dispatchId'], at=iso()))
        try:
            result = self.api(API + 'batch', body)
        except HTTPError as err:
            write(self.path('http'), dict(status=err.code, detail=err.read(4096).decode(errors='replace')))
            if self.known_conflict(line):
                return self.reconcile()
            raise
        write(self.path('launch'), result)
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
