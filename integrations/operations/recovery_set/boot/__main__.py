"""Prepare a spare host or rehearse an admitted operator dispatch there."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import time
import traceback
from urllib.request import Request, urlopen

from ..common import now, save
from .prepare import build, identity, inputs, prepare, read, require
from .stack import Stack, wait


def fence(config, job, uid):
    url = config['coreOrigin'].rstrip('/') + '/api/cluster/schedule/work-queue/' + identity(job)
    headers = {'Content-Type': 'application/json', 'X-Service-Caller': 'isolated-boot',
               'X-AgentX-Caller': 'operator'}

    def request(path='', body=None):
        with urlopen(Request(url + path, data=body, headers=headers), timeout=12) as response:
            return json.load(response)['data']

    current = request()
    require(current['id'] == job and current['dispatchId'] == uid
            and current['kind'] == 'diagnostic' and current['executor']['mode'] == 'operator'
            and config['resource'] in current['hosts'], 'Wrong host or operator dispatch')
    proof = request('/assert-dispatch', json.dumps({'dispatchId': identity(uid)}).encode())
    require(proof['admitted'] is True and proof['id'] == job and proof['dispatchId'] == uid,
            'No active operator window')


def session(stack, key=None):
    config = dict(headers={'Content-Type': 'application/json', 'X-Service-Caller': 'isolated-boot',
                           'X-AgentX-Caller': 'operator'})
    url = 'http://127.0.0.1:3080/api/voice-personas/private/sessions'
    if key is None:
        config.update(method='POST', body=json.dumps(dict(packId='personal_operator', personaId='nestor',
                      backend='hermes', language='fr', label='Isolated check ' + stack.uid)))
    else:
        url += '/' + key + '/history'
    # Select identifiers only. Never print or persist user turns.
    result = json.loads(stack.node("""
      fetch(%s,{...%s,signal:AbortSignal.timeout(9000)}).then(async r=>{
        const x=await r.json(), s=x?.data?.session||{};
        console.log(JSON.stringify({http:r.status,id:s.sessionId,backend:s.backend,
          turns:x?.data?.turns?.length,authority:x?.data?.policy?.historyAuthority}));
      }).catch(()=>process.exitCode=1);
    """ % (json.dumps(url), json.dumps(config))))
    if key is None:
        require(result['http'] == 201 and re.fullmatch('[a-zA-Z0-9_-]{5,64}', result['id']),
                'Failed to create a disposable personal session')
        return result['id']
    require(result == dict(http=200, id=key, backend='hermes', turns=0,
                           authority='agentx.core.conversations'), 'History identity mismatch')


def bounce(stack):
    stack.fence()
    key = session(stack)
    session(stack, key)
    before = stack.inspect('core')
    cid = before['Id']
    start = time.monotonic()
    stack.docker('kill', '--signal=KILL', cid)
    dead = stack.inspect('core', False)['State']
    require(dead['ExitCode'] == 137 and not dead['Running'] and not dead['OOMKilled'], 'Wrong exit')
    stack.docker('start', cid)
    wait(lambda: stack.node("fetch('http://127.0.0.1:3080/health').then(r=>r.json())"
                            ".then(x=>console.log(x.ok)).catch(()=>process.exitCode=1)") == 'true')
    require(stack.inspect('core')['State']['StartedAt'] != before['State']['StartedAt'], 'No restart')
    session(stack, key)
    return dict(coreRestartMs=round(1000 * (time.monotonic() - start)), emptySessionRecovered=True)


def exercise(stack, config, report):
    def phase(label):
        report['phase'] = label
        print(now(), label, flush=True)

    with stack.shutdown:
        phase('staging')
        counts = prepare(config, stack.generation, report, stack.work)
        phase('stores')
        report['stores'] = stack.stores(counts)
        phase('adapters')
        report['histories'] = stack.adapters()
        before = stack.fingerprint()
        phase('applications')
        stack.startup()
        report['health'] = stack.probe()
        phase('restart')
        report.update(bounce(stack))
        report['afterRestart'] = stack.probe()
        require(before['counts'] and before == stack.fingerprint(), 'Background work changed')
        report['jobsUnchanged'] = True
        stack.fence()
        phase('shutdown')
    report['verified'] = True


def discard(work):
    require(work.resolve() == work and work.stat().st_uid == os.getuid()
            and shutil.rmtree.avoids_symlink_attacks, 'Unsafe cleanup')
    for _, _, _, fd in os.fwalk(work, follow_symlinks=False):
        require(os.fstat(fd).st_uid == os.getuid(), 'Unexpected scratch owner')
        os.fchmod(fd, 0o700)
    shutil.rmtree(work)


def run(config, state, request, uid):
    def check():
        fence(config, request, uid)

    check()
    generation, info = inputs(config, state)
    require(info['fresh'], 'Replica exceeds the configured freshness limit')
    directory = state / 'dispatches' / identity(uid)
    directory.mkdir(parents=True, mode=0o700)
    work = directory / 'scratch'
    work.mkdir(mode=0o700)
    stack = Stack(work, generation, dict(info, dispatchId=uid), check)
    require(stack.empty(), 'Existing containers for this dispatch')
    report = dict(info, requestId=request, dispatchId=uid, startedAt=now(), modelCalls=0, verified=False, removed=False)
    save(directory / 'intent.json', report)

    def interrupted(*_):
        raise InterruptedError('Stop requested')

    for sig in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, interrupted)
    try:
        exercise(stack, config, report)
    except BaseException as error:
        report['error'] = type(error).__name__
        report['frames'] = [[Path(t.filename).name, t.lineno] for t in traceback.extract_tb(error.__traceback__)[-5:]]
        raise
    finally:
        try:
            if stack.empty() and stack.adapters_closed:
                if not report['verified']:
                    if (work / 'commands.log').exists():
                        shutil.copyfile(work / 'commands.log', directory / 'failure.log')
                    for path in (work / 'homes').glob('**/*error.json'):
                        shutil.copyfile(path, directory / path.name)
                    for path in (work / 'homes').glob('status-*/failure.json'):
                        shutil.copyfile(path, directory / (path.parent.name + '.json'))
                discard(work)
                report['removed'] = True
        finally:
            report['finishedAt'] = now()
            report['verified'] = report['verified'] and report['removed']
            save(directory / 'result.json', report)
    require(report['verified'], 'Unconfirmed isolation cleanup')
    save(state / 'last-passed.json', report)
    return report


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, required=True)
    commands = parser.add_subparsers(dest='action', required=True)
    commands.add_parser('status')
    commands.add_parser('build').add_argument('revision')
    exercise_parser = commands.add_parser('run')
    exercise_parser.add_argument('request')
    exercise_parser.add_argument('dispatch')
    args = parser.parse_args()
    config = read(args.config)
    require(socket.gethostname() == config['spareHost'] and os.getuid() != 0, 'Wrong spare host or user')
    endpoint = subprocess.check_output(['docker', 'context', 'inspect', '--format',
                                        '{{.Endpoints.docker.Host}}'], text=True, timeout=15).strip()
    require(endpoint == 'unix:///var/run/docker.sock' and not os.environ.get('DOCKER_HOST'),
            'Use the local Docker daemon')
    state = Path(config['state']).expanduser().absolute()
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(state.resolve() == state and state.stat().st_uid == os.getuid()
            and state.stat().st_mode & 0o077 == 0, 'Unsafe state directory')
    if args.action == 'build':
        build(state, args.revision)
        return
    if args.action == 'run':
        result = run(config, state, args.request, args.dispatch)
        print(json.dumps({key: result[key] for key in ('verified', 'removed', 'coreRestartMs')}))
    else:
        _, info = inputs(config, state)
        passed = state / 'last-passed.json'
        last = read(passed) if passed.is_file() else {}
        info.update(lastPassedAt=last.get('finishedAt'),
                    testedPair=all(last.get(k) == info[k] for k in ('manifestSha256', 'images')))
        print(json.dumps(info, indent=2))
        if not info['fresh']:
            raise SystemExit(2)


if __name__ == '__main__':
    main()
