"""Run only in the namespace and filesystem created by adapters.py."""
import asyncio
import contextlib
import http.client
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import sqlite3
import subprocess
import sys
import time
import traceback
import types

HOME = Path('/tmp/home')
STATUS = Path('/status')
HERMES = '/opt/hermes-source'
PORTS = {'nestor': 18801, 'default': 18802, 'openclaw': 18803}
stage = 'isolation'


def require(ok):
    if not ok:
        raise RuntimeError(stage)


def note(label, data):
    tmp = STATUS / (label + '.tmp')
    tmp.write_text(json.dumps(data))
    tmp.replace(STATUS / (label + '.json'))


def check_net(inode):
    require(os.geteuid() != 0 and {i for _, i in socket.if_nameindex()} == {'lo'})
    if inode:
        require(os.stat('/proc/self/ns/net').st_ino == inode)
    require(not any(Path(p).exists() for p in (
        '/run/docker.sock', '/run/dbus/system_bus_socket', '/home/operator/.ssh',
        '/home/operator/.openclaw', '/home/operator/.hermes/.env', '/etc/environment')))


def restore():
    # Only the offline sandbox has the archive. Never attempt the service revival.
    global stage
    stage = 'native-import'
    from hermes_cli import backup
    from unittest.mock import patch
    require(backup.get_hermes_home() == HOME and not any(HOME.iterdir()))
    args = types.SimpleNamespace(zipfile='/native.zip', force=True)
    with patch.object(backup, '_revive_gateway_after_import', return_value=None) as blocked:
        require(backup.run_import(args) in (0, None))
        require(blocked.call_count == 1)
    stage = 'copy-store'
    source = HOME / 'state.db'
    require(source.is_file() and not source.is_symlink() and not any(Path('/live').iterdir()))
    with contextlib.closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as src, \
            contextlib.closing(sqlite3.connect('/live/state.db')) as dst:
        src.backup(dst)
        def sizes(db):
            return [db.execute('SELECT count(*) FROM ' + t).fetchone()[0]
                    for t in ('sessions', 'messages')]
        before = sizes(src)
        require(before[0] > 0 and before == sizes(dst))
        # No activation state or outbound destinations in the disposable copy.
        # Preserve the original session and message rows, including closed history.
        stage = 'neutralize'
        with dst:
            for table in ('gateway_routing', 'gateway_heartbeats', 'session_turn_leases',
                          'compression_locks', 'async_delegations'):
                dst.execute('DELETE FROM ' + table)
            dst.execute("DELETE FROM worker_receipts WHERE execution_id IN "
                        "(SELECT execution_id FROM worker_executions WHERE status <> 'terminal')")
            dst.execute("DELETE FROM worker_executions WHERE status <> 'terminal'")
            dst.execute("DELETE FROM session_admissions WHERE status <> 'terminal'")
        require(before == sizes(dst))
        require(dst.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0] == 0)
    note('import', dict(nativeImport=True, revivalBlocked=True, store='state.db',
                        sessions=before[0], messages=before[1], activationDataRemoved=True))


async def hermes(label, inode):
    global stage
    stage = 'hermes-imports'
    from gateway.platforms.api_server import APIServerAdapter, PlatformConfig
    from aiohttp import web, ClientSession, ClientTimeout
    from hermes_constants import get_hermes_home

    paths = {'/health', '/v1/health', '/v1/models', '/api/sessions','/api/model/options'}

    # Use native connect, native auth and native GET handlers. Reject all profile
    # ingress before its scope resolution and omit plugin, job and turn routes.
    class ReadOnlyAPI(APIServerAdapter):
        def _http_route_table(self):
            routes = [r for r in super()._http_route_table() if r[0] == 'GET' and r[1] in paths]
            require({r[1] for r in routes} == paths)
            return routes

        def _wire_plugin_handlers(self, native=None):
            return None

        def _make_profile_prefix_middleware(self):
            native = super()._make_profile_prefix_middleware()
            @web.middleware
            async def readonly(request, handler):
                if request.method != 'GET' or request.path not in paths:
                    raise web.HTTPNotFound()
                if request.query_string and request.path != '/api/sessions':
                    raise web.HTTPBadRequest()
                if any(k not in ('limit', 'offset') for k in request.query):
                    raise web.HTTPBadRequest()
                return await native(request, handler)
            return readonly

    require(get_hermes_home() == HOME and (HOME / 'state.db').is_file())
    require(not any((HOME / name).exists() for name in (
        '.env', 'auth.json', 'cron/jobs.json', 'plugins', 'config.yaml', 'gateway.pid')))
    (HOME/'config.yaml').write_text('model: {provider: custom, default: agentx-primary, base_url: http://127.0.0.1:3080/v1}\n')
    token = Path('/hermes.token').read_text()
    require(len(token) == 64)
    port = PORTS[label]
    server = ReadOnlyAPI(PlatformConfig(enabled=True, extra=dict(
        host='127.0.0.1', port=port, key=token, model_name='agentx-primary')))
    try:
        stage = 'hermes-connect'
        require(server.gateway_runner is None and await server.connect())
        stage = 'hermes-check'
        async with ClientSession(base_url=f'http://127.0.0.1:{port}',
                                 timeout=ClientTimeout(total=15), trust_env=False) as client:
            auth = {'Authorization': 'Bearer ' + token}
            async def get(path, expected=200, authenticated=True):
                async with client.get(path, headers=auth if authenticated else {},
                                      allow_redirects=False) as response:
                    require(response.status == expected)
                    if expected == 200:
                        return await response.json()

            require((await get('/health'))['status'] == 'ok')
            await get('/v1/models', 401, False)
            require((await get('/v1/models'))['data'][0]['id'] == 'agentx-primary')
            await get('/api/sessions?limit=2', 401, False)
            stage = 'hermes-reconcile'
            page = (await get('/api/sessions?limit=2'))['data']
            with contextlib.closing(sqlite3.connect(
                    'file:/tmp/home/state.db?mode=ro', uri=True)) as db:
                found = sum(db.execute('SELECT 1 FROM sessions WHERE id=?',
                            (row.get('id') or row.get('session_id'),)).fetchone() is not None
                            for row in page)
            require(len(page) > 0 and found == len(page))
            del page
        stage = 'hermes-running'
        note('ready', dict(port=port, health=200, catalog=200, noToken=401, history=200,
                           listed=found, reconciled=found, getOnly=True, netns=inode))
        while not (STATUS / 'stop').exists():
            await asyncio.sleep(0.25)
    finally:
        await asyncio.wait_for(server.disconnect(), timeout=15)
    note('closed', {'disconnected': True})


def seed_main(mode):
    subprocess.run(['/opt/bin/node', '/index.mjs', mode], check=True, timeout=45,
                   stdin=subprocess.DEVNULL)


def openclaw(inode):
    global stage
    stage = 'openclaw-start'
    port = PORTS['openclaw']
    cmd = ['/opt/bin/node', '/opt/openclaw/openclaw.mjs', 'gateway', 'run',
           '--bind', 'loopback', '--port', str(port)]
    env = dict(os.environ, OPENCLAW_GATEWAY_TOKEN=secrets.token_hex(32))
    child = subprocess.Popen(cmd, env=env, stdin=subprocess.DEVNULL)
    try:
        stage = 'openclaw-probes'
        deadline = time.monotonic() + 120
        def probe(path, field, expected):
            c = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
            try:
                c.request('GET', path)
                r = c.getresponse()
                return r.status == 200 and json.loads(r.read())[field] == expected
            except (OSError, http.client.HTTPException):
                return False
            finally:
                c.close()
        while not (STATUS / 'stop').exists():
            require(child.poll() is None and time.monotonic() < deadline)
            if (probe('/health', 'status', 'live') and probe('/startupz', 'ok', True)
                    and probe('/readyz', 'ready', True)):
                stage = 'openclaw-verify-index'
                seed_main('verify')
                require(child.poll() is None and probe('/health', 'status', 'live'))
                note('ready', dict(port=port, health=200, startup=200, ready=200, netns=inode,
                                   reconciled=len(json.loads(Path('/index.json').read_bytes()))))
                break
            time.sleep(0.4)
        stage = 'openclaw-running'
        while not (STATUS / 'stop').exists():
            require(child.poll() is None)
            time.sleep(0.25)
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=22)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
                raise
    require(child.returncode in (0, -signal.SIGTERM, 128 + signal.SIGTERM))
    note('closed', dict(disconnected=True, exitCode=child.returncode))


if __name__ == '__main__':
    os.umask(0o077)
    # Discard all product output, even during native import and on exceptions.
    with open(os.devnull, 'w') as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    try:
        mode, name, ns = sys.argv[1:]
        inode = int(ns)
        check_net(inode)
        if name != 'openclaw':
            sys.path.insert(0, HERMES)
        if mode == 'import' and inode == 0:
            restore()
        elif mode == 'seed' and inode == 0:
            stage = 'openclaw-seed'
            seed_main('seed')
        elif mode == 'run' and inode:
            if name == 'openclaw':
                openclaw(inode)
            else:
                asyncio.run(hermes(name, inode))
        else:
            raise ValueError()
    except BaseException as ex:
        frames = traceback.extract_tb(ex.__traceback__)[-4:]
        note('failure', dict(stage=stage, error=type(ex).__name__,
                             frames=[[Path(t.filename).name, t.lineno] for t in frames],
                             returnCode=getattr(ex, 'returncode', None)))
        sys.exit(1)
