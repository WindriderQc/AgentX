"""Run native conversation adapters only in the disposable database namespace."""
import argparse
import contextlib
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import traceback

HERE = Path(__file__).resolve().parent
NODE = Path('/usr/bin/node')
SOURCE = '/opt/hermes-source'
PORTS = {'nestor': 18801, 'default': 18802, 'openclaw': 18803}
RUNENV = {'PATH': '/usr/bin:/bin', 'HOME': '/home/operator', 'LANG': 'C.UTF-8'}
stage = 'init'


def check(value):
    if not value:
        raise RuntimeError(stage)


def sha(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def read(path):
    return json.loads(path.read_bytes())


def save(path, body):
    tmp = path.with_suffix('.new')
    with tmp.open('x') as out:
        json.dump(body, out, indent=2)
    tmp.replace(path)


def exclusive(path, value):
    with path.open('x') as out:
        out.write(value)


def sandbox(w, desc, label, mode, ns=0, scratch=None, archive=None):
    live = w / label
    b = ['/usr/bin/bwrap', '--unshare-all']
    if mode == 'run':
        check(ns > 0)
        b += ['--share-net']
    else:
        check(not ns)
    b += ['--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv']
    def ro(src, dest):
        b.extend(['--ro-bind', str(src), dest])
    for src in ('/usr/bin','/usr/lib','/usr/lib64','/usr/share','/etc/ld.so.cache'):
        ro(src, src)
    for name in ('bin','lib','lib64'):
        b += ['--symlink', 'usr/' + name, '/' + name]
    ro(w / 'passwd', '/etc/passwd')
    ro(w / 'group', '/etc/group')
    ro(w / 'hosts', '/etc/hosts')
    b += ['--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--dir', '/home/operator',
          '--chdir', '/tmp', '--bind', str(w / ('status-' + label)), '/status']
    ro(HERE / 'inside.py', '/inside.py')
    settings = dict(RUNENV, LC_ALL='C.UTF-8', TZ='UTC')
    interpreter = '/usr/bin/python3'
    if label == 'openclaw':
        ro(NODE, '/opt/bin/node')
        ro(Path(desc['claw']), '/opt/openclaw')
        ro(HERE / 'index.mjs', '/index.mjs')
        ro(w / 'index.json', '/index.json')
        settings.update(HOME='/tmp/home', PATH='/opt/bin:/usr/bin:/bin',
                        OPENCLAW_STATE_DIR='/tmp/home/.openclaw',
                        OPENCLAW_CONFIG_PATH='/tmp/home/.openclaw/openclaw.json')
        for key in ('DISABLE_BONJOUR', 'DISABLE_BUNDLED_PLUGINS', 'SKIP_CHANNELS',
                    'SKIP_PROVIDERS', 'SKIP_GMAIL_WATCHER', 'SKIP_CRON',
                    'SKIP_BROWSER_CONTROL_SERVER', 'SKIP_CANVAS_HOST',
                    'SKIP_STARTUP_MODEL_PREWARM', 'NO_AUTO_UPDATE', 'NO_RESPAWN'):
            settings['OPENCLAW_' + key] = '1'
    else:
        src = Path(desc['source'])
        check(src.is_dir() and not (src / '.env').exists())
        ro(src, SOURCE)
        if (src / '.git').is_dir():
            b += ['--tmpfs', SOURCE + '/.git']
        for directory in (desc['env'], desc['python']):
            restored = Path(desc['install']) / directory.lstrip('/')
            check(restored.is_dir() and restored.resolve() == restored)
            ro(restored, directory)
        interpreter = desc['env'] + '/bin/python'
        settings.update(HERMES_HOME='/tmp/home')
        if mode == 'import':
            ro(archive, '/native.zip')
            b += ['--bind', str(live), '/live']
        else:
            ro(w / 'hermes.token', '/hermes.token')
    b += ['--bind', str(scratch or live), '/tmp/home']
    for var, value in settings.items():
        b += ['--setenv', var, value]
    return [*b, '--', interpreter, '-B', '-I', '/inside.py', mode, label, str(ns)]


def isolated(w, name, command):
    # Only bwrap startup errors go here. inside.py discards every native log.
    with (w / (name + '.stderr')).open('xb') as err:
        subprocess.run(command, check=True, cwd=w, env=RUNENV, timeout=240, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=err)


def metadata(home):
    # The restored DB also holds credentials, workers and transcripts. It must
    # never be mounted into the SDK / gateway. Only allow UUIDs and timestamps.
    main = home / 'agents/main/agent/openclaw-agent.sqlite'
    check(not home.is_relative_to(Path.home() / '.openclaw'))
    if not main.exists():
        return [], 'absent'
    check(main.is_file() and main.resolve() == main)
    check(not Path(str(main) + '-wal').exists())
    with contextlib.closing(sqlite3.connect(main.as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
        db.execute('PRAGMA trusted_schema=OFF')
        records = []
        for uid, stamp in db.execute('SELECT current_session_id,updated_at FROM session_nodes '
                                     'WHERE length(current_session_id)=36 ORDER BY updated_at DESC LIMIT 64'):
            if (isinstance(uid, str) and re.fullmatch(
                    r'(?i)[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}', uid)
                    and isinstance(stamp, int) and 0 < stamp < 2**53
                    and all(r['sessionId'] != uid for r in records)):
                records.append(dict(sessionId=uid, updatedAt=stamp))
            if len(records) == 2:
                break
    return records, 'session_nodes' if records else 'no-eligible-UUIDs'


def adapter_ports(legacy):
    return {key: value for key, value in PORTS.items() if legacy or key != 'openclaw'}


def prepare(a):
    global stage
    stage = 'new-scratch'
    w = a.work
    w.mkdir(mode=0o700)
    check(bool(a.claw) == bool(a.openclaw_home))
    for label in adapter_ports(a.claw):
        (w / label).mkdir()
        (w / ('status-' + label)).mkdir()
    exclusive(w / 'passwd', f'operator:x:{os.getuid()}:{os.getgid()}::/home/operator:/bin/sh\n')
    exclusive(w / 'group', f'operator:x:{os.getgid()}:\n')
    exclusive(w / 'hosts', '127.0.0.1 localhost\n::1 localhost\n')
    stage = 'origin-check'
    g = a.generation.resolve(strict=True)
    source = a.source.resolve(strict=True)
    install = a.install.resolve(strict=True)
    check(source != Path(SOURCE) and install != Path('/'))
    manifest = read(g / 'manifest.private.json')
    hashes = {v['file']: v['sha256'] for v in manifest['artifacts']}
    profile = read(a.profile)
    for key in ('env', 'python'):
        directory = Path(profile[key])
        check(directory.is_absolute() and '..' not in directory.parts and len(directory.parts) > 3)
        check(directory.parts[1] in ('home', 'srv', 'opt'))
    config = g / 'recovery-config.private.json'
    check(sha(config) == hashes[config.name] and bool(read(config).get('openclaw')) == bool(a.claw))
    rev = subprocess.check_output(['/usr/bin/git', '-C', source, 'rev-parse', 'HEAD'],
                                  env=RUNENV, stderr=subprocess.DEVNULL, timeout=12).decode().strip()
    check(rev == manifest['sourceRevisions']['hermes-source'] == profile['source'])
    check(manifest['generation'] == g.name)
    desc = dict(source=str(source), install=str(install), env=profile['env'], python=profile['python'])
    result = dict(generation=manifest['generation'], sourceRevision=rev, profiles={},
                  hermesManifest=sha(g / 'manifest.private.json'))
    for label in ('nestor', 'default'):
        stage = 'native-import-' + label
        archive = g / ('hermes-' + label + '.zip')
        check(not archive.is_symlink() and hashes[archive.name] == sha(archive))
        with tempfile.TemporaryDirectory(prefix='offline-', dir=w) as scratch:
            isolated(w, stage, sandbox(w, desc, label, 'import', scratch=scratch, archive=archive))
        check({p.name for p in (w / label).iterdir()} <= {'state.db','state.db-wal','state.db-shm'})
        check((w / label / 'state.db').is_file())
        result['profiles'][label] = read(w / ('status-' + label) / 'import.json')
    if a.claw:
        prepare_legacy(a, w, install, g, desc, result)
    exclusive(w / 'hermes.token', secrets.token_hex(32))
    save(w / 'mounts.json', desc)
    save(w / 'prepared.json', result)
    print('adapters prepared', flush=True)


def prepare_legacy(a, w, install, g, desc, result):
    global stage
    claw = a.claw.resolve(strict=True)
    check(claw.is_relative_to(install.parent / 'runtime'))
    version = read(claw / 'package.json')['version']
    check(NODE.is_file() and version in (g / 'openclaw-version.txt').read_text().split())
    desc['claw'] = str(claw)
    result['openclawInstalled'] = version
    stage = 'openclaw-metadata'
    records, kind = metadata(a.openclaw_home.resolve())
    save(w / 'index.json', records)
    result['openclawIndex'] = dict(source=kind, identities=len(records))
    state = w / 'openclaw/.openclaw'
    state.mkdir()
    (state / 'workspace').mkdir()
    disabled = {'enabled': False}
    config = dict(
        gateway=dict(mode='local', port=PORTS['openclaw'], bind='loopback', auth={'mode': 'token'},
                     controlUi=disabled, terminal=disabled, cliAgents=disabled, reload={'mode': 'off'},
                     tools={'deny': ['*']}, tailscale={'mode':'off'},
                     http={'endpoints': {'chatCompletions':disabled, 'responses':disabled}}),
        agents=dict(defaults=dict(model={'primary':'agentx-primary'}, heartbeat={'every':'0m'},
                                  skipBootstrap=True, workspace='/tmp/home/.openclaw/workspace'),
                    list=[dict(id='main', default=True)]),
        tools=dict(deny=['*'], elevated=disabled, agentToAgent=disabled),
        channels={}, plugins=disabled, hooks=disabled, browser=disabled, cron=disabled,
        update=dict(checkOnStart=False, auto=disabled), discovery={'mdns': {'mode':'off'}},
        skills=dict(allowBundled=[], load={'watch': False}))
    save(state / 'openclaw.json', config)
    stage = 'openclaw-seed'
    isolated(w, stage, sandbox(w, desc, 'openclaw', 'seed'))


def inspect_base(name, dispatch):
    check(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}', name) and dispatch.strip())
    fmt = ('{{.Id}} {{.State.Pid}} {{.State.Running}} {{.HostConfig.NetworkMode}} '
           '{{index .Config.Labels "agentx.recovery-request"}} {{len .NetworkSettings.Networks}}')
    raw = subprocess.check_output(['/usr/bin/docker', 'inspect', '--type=container', '-f', fmt, name],
                                  env=RUNENV, stderr=subprocess.DEVNULL, timeout=12)
    ident, pid, live, net, tag, n = raw.decode().strip().split()
    check(live == 'true' and net == 'none' and n == '1' and dispatch == tag and int(pid) > 1)
    return ident, pid


def listener(port):
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=1):
            return True
    except ConnectionRefusedError:
        return False


def group(a):
    global stage
    w = a.work
    stage = 'private-namespace'
    ns = os.stat('/proc/self/ns/net').st_ino
    check(ns != a.host_inode and {n for _, n in socket.if_nameindex()} == {'lo'})
    desc = read(w / 'mounts.json')
    ports = adapter_ports('claw' in desc)
    check(not any(listener(p) for p in ports.values()))
    result = dict(read(w / 'prepared.json'), netns=ns, loopbackOnly=True, adapters={},
                  dispatchId=a.dispatch_id, simultaneous=False)
    start = time.monotonic()
    children = {}
    reason = 'error'
    try:
        for label in ports:
            stage = 'start-' + label
            cmd = sandbox(w, desc, label, 'run', ns)
            with (w / (label + '.stderr')).open('xb') as err:
                children[label] = subprocess.Popen(cmd, cwd=w, env=RUNENV, stdin=subprocess.DEVNULL,
                                                   stdout=subprocess.DEVNULL, stderr=err)
        stage = 'start-checks'
        while True:
            if (w / 'stop').exists():
                reason = 'stop'
                break
            if time.monotonic() - start >= a.ttl:
                reason = 'ttl'
                break
            for label, proc in children.items():
                check(proc.poll() is None)
                status = w / ('status-' + label) / 'ready.json'
                if status.is_file() and label not in result['adapters']:
                    result['adapters'][label] = read(status)
            if not result['simultaneous']:
                check(time.monotonic() - start < 200)
                if len(result['adapters']) == len(ports):
                    for label, port in ports.items():
                        check(result['adapters'][label]['netns'] == ns)
                        conn = http.client.HTTPConnection('127.0.0.1', port, timeout=4)
                        try:
                            conn.request('GET', '/health')
                            res = conn.getresponse()
                            check(res.status == 200)
                            expected = 'live' if label == 'openclaw' else 'ok'
                            check(json.loads(res.read())['status'] == expected)
                        finally:
                            conn.close()
                    result['simultaneous'] = True
                    save(w / 'ready.json', result)
                    stage = 'running'
                    print(len(ports), 'isolated adapters ready', flush=True)
            time.sleep(0.25)
    finally:
        for label in children:
            (w / ('status-' + label) / 'stop').touch()
        deadline = time.monotonic() + 35
        for proc in children.values():
            try:
                proc.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        result.update(stop=reason, exitCodes={name:p.returncode for name,p in children.items()},
                      disconnected=all((w/('status-' + label)/'closed.json').is_file() for label in ports),
                      portsClosed=all(not listener(port) for port in ports.values()))
        save(w / 'result.json', result)
    stage = 'shutdown'
    check(result['disconnected'] and result['portsClosed'] and result['simultaneous']
          and all(code == 0 for code in result['exitCodes'].values()))


def serve(a):
    global stage
    w = a.work
    stage = 'serve-preflight'
    check(60 <= a.ttl <= 3600 and (w / 'prepared.json').is_file() and not (w/'stop').exists())
    check(stat.S_IMODE((w / 'hermes.token').stat().st_mode) == 0o600)
    exclusive(w / 'started', '')
    ident, pid = inspect_base(a.container, a.dispatch_id)
    def stop(*_):
        (w / 'stop').touch(exist_ok=True)
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, stop)
    stage = 'enter-namespace'
    cmd = ['/usr/bin/sudo', '-n', '/usr/bin/nsenter', '-t', pid, '-n', '--',
           '/usr/bin/setpriv', f'--reuid={os.getuid()}', f'--regid={os.getgid()}', '--clear-groups',
           '--no-new-privs', '--', '/usr/bin/env', '-i', 'HOME=/home/operator', 'PATH=/usr/bin:/bin',
           '/usr/bin/python3', '-IB', str(HERE / 'adapters.py'), '_group', '--work', str(w),
           '--ttl', str(a.ttl), '--dispatch-id', a.dispatch_id,
           '--host-inode', str(os.stat('/proc/self/ns/net').st_ino)]
    with (w/'namespace.stderr').open('xb') as err:
        child = subprocess.Popen(cmd, cwd=w, env=RUNENV, stdin=subprocess.DEVNULL, stderr=err,
                                 start_new_session=True)
    try:
        stage = 'monitor'
        while child.poll() is None:
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                if not (w / 'stop').exists():
                    check(inspect_base(a.container, a.dispatch_id) == (ident, pid))
        check(child.returncode == 0)
    finally:
        if child.poll() is None:
            stop()
            child.wait(timeout=65)
    print('adapters closed', flush=True)


def cli():
    ap = argparse.ArgumentParser()
    subs = ap.add_subparsers(required=True, dest='action')
    for name in ('prepare', 'serve', '_group'):
        p = subs.add_parser(name)
        p.add_argument('--work', type=Path, required=True)
        if name == 'prepare':
            p.add_argument('--claw', type=Path)
            p.add_argument('--openclaw-home', type=Path)
            for k in ('generation', 'source', 'install', 'profile'):
                p.add_argument('--' + k, type=Path, required=True)
        else:
            p.add_argument('--ttl', type=int, default=1200)
            p.add_argument('--dispatch-id', required=True)
            if name == 'serve':
                p.add_argument('--container', required=True)
            else:
                p.add_argument('--host-inode', type=int, required=True)
    a = ap.parse_args()
    check(os.getuid() == os.geteuid() != 0 and os.getgid() != 0)
    a.work = a.work.absolute()
    check(a.work.resolve() == a.work)
    if a.action != 'prepare':
        check(stat.S_IMODE(a.work.stat().st_mode) == 0o700 and a.work.stat().st_uid == os.getuid())
    try:
        {'prepare': prepare, 'serve': serve, '_group': group}[a.action](a)
    except Exception as ex:
        report = dict(stage=stage, error=type(ex).__name__, returnCode=getattr(ex, 'returncode', None),
                      frames=[[Path(f.filename).name, f.lineno] for f in traceback.extract_tb(ex.__traceback__)[-4:]])
        print(json.dumps(report), file=sys.stderr, flush=True)
        if stage != 'new-scratch':
            save(a.work / (a.action + '-error.json'), report)
        sys.exit(1)


if __name__ == '__main__':
    os.umask(0o077)
    cli()
