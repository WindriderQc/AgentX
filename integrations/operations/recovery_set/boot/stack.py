"""Lifecycle of the disposable loopback namespace. No production mounts or ports."""
from contextlib import ExitStack
import json
from pathlib import Path
import re
import secrets
import subprocess
import time

from ..validate import POINT_DIGEST
from .prepare import APPS, HERE, read, require
from .settings import DB_NAME, PORTS, settings


def wait(check, seconds=120):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        try:
            value = check()
            if value:
                return value
        except (ValueError, RuntimeError, subprocess.TimeoutExpired):
            pass
        time.sleep(2)
    raise TimeoutError('Readiness deadline reached')


def health_ok(report, legacy=True):
    return (('openclaw' in report) == legacy
            and (not legacy or report['openclaw'].get('ok'))
            and all(item.get('http') == 200 for key, item in report.items() if key != 'runner')
            and all(report[key].get('ok') for key in
                    (*PORTS, 'runner', 'nestor', 'general', 'catalog'))
            and report['rag']['vector'] and report['web']['page']
            and report['catalog']['backend'] == 'hermes' and report['profile']['available']
            and report['ragStatus']['ready'] and report['ragProxy']['ready']
            and all(report['ragStatus'][k] == report['ragProxy'][k] > 0 for k in ('docs', 'chunks')))


def check_container(meta, uid, name, network, image):
    host = meta['HostConfig']
    require(meta['Name'] == '/' + name and meta['Config']['Labels']['agentx.recovery-request'] == uid
            and meta['Image'] == image and host['NetworkMode'] == network and not host['Privileged']
            and not host.get('PortBindings') and host['RestartPolicy']['Name'] == 'no',
            'Container ownership or isolation mismatch')


class Stack:
    def __init__(self, work, generation, info, fence):
        self.work = work
        self.generation = generation
        self.uid = info['dispatchId']
        self.images = info['images']
        self.fence = fence
        self.homes = work / 'homes'
        self.jobs = work / 'jobs'
        self.logs = work / 'commands.log'
        self.identity = {}
        self.shutdown = ExitStack()
        self.adapters_closed = True

    def docker(self, *args, timeout=60, body=None, log=None):
        with (log or self.logs).open('ab') as errors:
            cmd = ['docker', *args]
            result = subprocess.run(cmd, timeout=timeout, input=body, stderr=errors,
                                    stdout=subprocess.PIPE, stdin=subprocess.DEVNULL if body is None else None)
            require(result.returncode == 0, 'Docker failure during ' + args[0])
            return result.stdout.decode().strip()

    def name(self, key):
        return 'ax-boot-' + self.uid + '-' + key

    def inspect(self, key, live=True):
        cid, network = self.identity[key]
        meta = json.loads(self.docker('inspect', '--type=container', cid))[0]
        check_container(meta, self.uid, self.name(key), network, self.images[key])
        if live:
            require(meta['State']['Running'] and not meta['RestartCount'], 'Stopped service ' + key)
        return meta

    def stop(self, key):
        meta = self.inspect(key, False)
        if meta['State']['Running']:
            self.docker('stop', '-t', '35', meta['Id'])
        self.docker('rm', '-v', meta['Id'])

    def empty(self):
        return not self.docker('ps', '-aq', '--filter', 'label=agentx.recovery-request=' + self.uid)

    def start(self, key, opts, *command):
        net = 'none' if key in ('mongo', 'benchmark-runner') else 'container:' + self.inspect('mongo')['Id']
        cid = self.docker('create', '--pull=never', '--name', self.name(key), '--network', net,
                          '--restart=no', '--label', 'agentx.recovery-request=' + self.uid,
                          '--log-opt', 'max-size=10m', *opts, self.images[key], *command)
        self.identity[key] = (cid, net)
        self.shutdown.callback(self.stop, key)
        self.inspect(key, False)
        self.docker('start', cid)
        self.inspect(key)

    def mongo(self, script):
        return self.docker('exec', self.inspect('mongo')['Id'], 'mongosh', '--quiet',
                           DB_NAME, '--eval', script, timeout=180)

    def node(self, script, timeout=30):
        if 'benchmark' in self.identity:
            args = ['exec', '-i', self.inspect('benchmark')['Id'], 'node', '-']
        else:
            args = ['run', '-i', '--rm', '--pull=never', '--network', 'container:' + self.inspect('mongo')['Id'],
                    '--label', 'agentx.recovery-request=' + self.uid, '--entrypoint', 'node',
                    self.images['core'], '-']
        return self.docker(*args, body=script.encode(), timeout=timeout)

    def stores(self, expected):
        self.fence()
        def mount(name):
            return f'type=bind,src={self.generation / name},dst=/source/{name},readonly'
        self.start('mongo', ['--memory=4g', '--cpus=3', '--mount', mount('mongo.archive.gz')],
                   'mongod', '--bind_ip', '127.0.0.1', '--wiredTigerCacheSizeGB', '1',
                   '--setParameter', 'ttlMonitorEnabled=false')
        wait(lambda: self.mongo('print(db.runCommand({ping:1}).ok)') == '1')
        self.start('qdrant', ['--memory=2800m', '--cpus=2', '--mount', mount('qdrant-full-storage.snapshot'),
                              '-e', 'QDRANT__SERVICE__HOST=127.0.0.1'],
                   './qdrant', '--disable-telemetry', '--storage-snapshot', '/source/qdrant-full-storage.snapshot')
        wait(lambda: self.node("fetch('http://127.0.0.1:6333/readyz').then(x=>console.log(x.status))") == '200', 150)
        self.fence()
        print('Importing MongoDB', flush=True)
        log = self.work / 'mongorestore.log'
        self.docker('exec', self.inspect('mongo')['Id'], 'mongorestore', '--archive=/source/mongo.archive.gz',
                    '--gzip', '--stopOnError', '--numParallelCollections=3', timeout=1200, log=log)
        counts = re.search(r'(\d+) document\(s\) restored successfully. (\d+) document\(s\) failed', log.read_text())
        require(counts and int(counts[1]) > 0 and counts[2] == '0', 'MongoDB import incomplete')
        baseline = read(self.work / 'shared-before.private.ejson')
        keys = json.dumps(sorted(baseline))
        result = self.mongo('print(EJSON.stringify(Object.fromEntries(' + keys +
                            '.map(n=>[n,db.getCollection(n).find().sort({_id:1}).toArray()]))))')
        require(json.loads(result) == baseline and len(baseline) == expected['mongoCriticalCollections'] > 0,
                'Critical record mismatch')
        self.fence()
        print('Checking vectors', flush=True)
        vectors = json.loads(self.node(POINT_DIGEST + 'digestAll("http://127.0.0.1:6333")'
                                        '.then(x=>console.log(JSON.stringify(x))).catch(()=>process.exitCode=1)', 500))
        total = sum(x['points'] for x in vectors.values())
        require(vectors == read(self.work / 'qdrant-points-before.private.json')
                and total == expected['qdrantPoints'], 'Vector mismatch')
        return dict(mongoInserted=int(counts[1]), mongoRejected=0, vectors=total, critical=len(baseline))

    def adapters(self):
        self.fence()
        self.inspect('mongo')
        args = ['python3', '-IB', HERE / 'adapters.py', 'serve', '--work', self.homes,
                '--container', self.name('mongo'), '--dispatch-id', self.uid, '--ttl', '1200']
        with self.logs.open('ab') as log:
            child = subprocess.Popen(args, stdout=log, stderr=log, stdin=subprocess.DEVNULL)
        self.adapters_closed = False

        def close():
            (self.homes / 'stop').touch()
            code = child.wait(timeout=95)
            result = read(self.homes / 'result.json')
            self.adapters_closed = result['disconnected'] and result['portsClosed']
            require(code == 0 and self.adapters_closed, 'Adapter shutdown failed')

        self.shutdown.callback(close)
        deadline = time.monotonic() + 225
        while not (self.homes / 'ready.json').is_file():
            require(child.poll() is None and time.monotonic() < deadline, 'Adapter startup failed')
            time.sleep(1)
        ready = read(self.homes / 'ready.json')
        require(ready['simultaneous'] and ready['loopbackOnly'], 'Adapter readiness mismatch')
        return {key: value['reconciled'] for key, value in ready['adapters'].items()}

    def startup(self):
        self.fence()
        # The two unprivileged runner users share only a new empty tree under a 0700 parent.
        self.jobs.mkdir()
        self.jobs.chmod(0o777)
        for key in ('tmp', 'queue', 'running', 'done'):
            (self.jobs / key).mkdir()
            (self.jobs / key).chmod(0o777)
        tokens = {'HOUSEHOLD_HERMES_TOKEN': (self.homes / 'hermes.token').read_text(),
                  'OWNER_MAIL_RAG_TOKEN': secrets.token_urlsafe(40)}
        for key in APPS:
            opts = ['--security-opt=no-new-privileges:true']
            if key == 'benchmark-runner':
                opts += ['--read-only', '--tmpfs', '/work:size=256m,mode=0755', '--memory=512m',
                         '--cpus=1', '--pids-limit=128', '--cap-drop=ALL', '--cap-add=SETUID',
                         '--cap-add=SETGID', '--cap-add=CHOWN', '--cap-add=KILL']
            else:
                opts += ['--memory=1250m', '--cpus=2']
            if key in ('benchmark', 'benchmark-runner'):
                opts += ['--mount', f'type=bind,src={self.jobs},dst=/jobs']
            env = self.work / (key + '.env')
            env.write_text(''.join(k + '=' + v + '\n' for k, v in settings(key, tokens).items()))
            try:
                self.start(key, opts + ['--env-file', env])
            finally:
                env.unlink()

    def fingerprint(self):
        return json.loads(self.mongo("""
          const h = require('crypto').createHash('sha256'), counts = {};
          const selected = ['heavy_work_queue','judgequeueitems','embedding_builds','nas_scans',
            'janitor_runs','inference_logs','inferencelogs','benchmarkruns','benchmarkcampaigns'];
          for (const k of db.getCollectionNames().filter(k => selected.includes(k)).sort()) {
            const c = db.getCollection(k);
            counts[k] = c.countDocuments({});
            if (counts[k] < 20000) c.find().sort({_id:1}).forEach(doc => h.update(EJSON.stringify(doc)));
          }
          print(JSON.stringify({counts, sha:h.digest('hex')}));
        """))

    def probe(self):
        legacy = 'claw' in read(self.homes / 'mounts.json')
        script = ('const checkLegacy = ' + json.dumps(legacy) + ';\n' + (HERE / 'probe.js').read_text())

        def health():
            report = json.loads(self.node(script, 50))
            return report if health_ok(report, legacy) else None
        report = wait(health)
        for key in self.identity:
            meta = self.inspect(key)
            if key in PORTS:
                logs = subprocess.check_output(['docker', 'logs', meta['Id']], stderr=subprocess.STDOUT, timeout=15)
                require(('[isolated-boot] ' + key).encode() in logs, 'Missing startup guard ' + key)
        require(read(self.jobs / 'runner.json')['jobs_run'] == 0 and
                all(not any((self.jobs / k).iterdir()) for k in ('queue', 'running', 'done', 'tmp')),
                'Runner took work')
        return report
