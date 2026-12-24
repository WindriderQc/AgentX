#!/usr/bin/env python3
"""Read-only inventory of what runs on each host: names and states only.

Hosts and units belong to a private instance manifest. Never reads container
environments, command lines, ports, mounts, volumes or labels other than the
Compose project, and never reports a transport error or an address.
"""
import argparse
import concurrent.futures
import hashlib
import json
import pathlib
import re
import subprocess
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from observe import ID, TARGET, prom_vector, stamp  # noqa: E402

STACK = re.compile(r'^[a-z0-9][a-z0-9._-]{0,60}$')
LABEL = re.compile(r'^[^\x00-\x1f\x7f]{1,48}$')
IMAGE = re.compile(r'^[a-z0-9][a-zA-Z0-9._:/-]{0,127}$')
DIGEST = re.compile(r'^(?:sha256:)?[a-f0-9]{12,64}$')
MEMBER_STATES = {'running', 'exited', 'paused', 'restarting', 'created'}
# One field per column: no label dump, ports, mounts or command line is asked for.
DOCKER = '{{.Label "com.docker.compose.project"}}\t{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Image}}'
MAX_STACKS = MAX_MEMBERS = 64


def names(value, pattern=STACK):
    return isinstance(value, list) and len(value) <= 64 and all(isinstance(v, str) and pattern.fullmatch(v) for v in value)


def validate(raw):
    if set(raw) != {'version', 'observer', 'hosts'} or raw['version'] != 1 or not isinstance(raw['hosts'], list) or not 1 <= len(raw['hosts']) <= 8:
        raise ValueError('Invalid inventory manifest')
    hosts = set()
    for host in raw['hosts']:
        if not isinstance(host, dict) or not ID.fullmatch(host.get('id', '')) or host['id'] in hosts:
            raise ValueError('Invalid inventory host')
        hosts.add(host['id'])
        if set(host) - {'id', 'ssh', 'docker', 'units', 'vms'} or not set(host) & {'docker', 'units', 'vms'}:
            raise ValueError('Invalid inventory host')
        # A name from the observer's own SSH configuration, never an option or an address.
        if 'ssh' in host and not ID.fullmatch(host['ssh']):
            raise ValueError('Invalid inventory transport')
        docker = host.get('docker')
        if docker is not None:
            labels = docker.get('names', {})
            if (set(docker) - {'names', 'hide', 'ignore'} or not names(docker.get('hide', [])) or not names(docker.get('ignore', []), TARGET)
                    or not isinstance(labels, dict) or not names(list(labels)) or any(not isinstance(v, str) or not LABEL.fullmatch(v) for v in labels.values())):
                raise ValueError('Invalid Docker selection')
        seen = set()
        units = host.get('units', [])
        if not isinstance(units, list) or len(units) > 32:
            raise ValueError('Invalid units')
        for unit in units:
            targets = unit.get('targets')
            if (set(unit) != {'id', 'name', 'scope', 'targets'} or not STACK.fullmatch(unit['id']) or unit['id'] in seen or not LABEL.fullmatch(unit['name'])
                    or unit['scope'] not in ('user', 'system') or not names(targets, TARGET) or not 1 <= len(targets) <= 16
                    or len(set(targets)) != len(targets) or any(not t.endswith('.service') for t in targets)):
                raise ValueError('Invalid units')
            seen.add(unit['id'])
        # The label selects the machine in the metrics already collected from it.
        if 'vms' in host and (set(host['vms']) != {'host'} or not TARGET.fullmatch(host['vms']['host'])):
            raise ValueError('Invalid virtual machine selection')
    return raw


def command(args, ssh=None):
    if ssh:
        # Every argument was matched against TARGET or is a constant without spaces.
        args = ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=2', ssh, ' '.join(args)]
    result = subprocess.run(args, capture_output=True, text=True, timeout=4, check=True)
    if len(result.stdout) > 262144:
        raise ValueError('Oversized native answer')
    return result.stdout


def stack_state(members):
    running = [m for m in members if m['state'] == 'running']
    if not members or any(m['state'] == 'unknown' for m in members):
        return 'unknown'
    if not running:
        return 'offline'
    return 'online' if len(running) == len(members) and all(m['health'] in (None, 'healthy') for m in members) else 'degraded'


def stack(host, key, name, kind, members):
    members = sorted(members, key=lambda m: m['name'])[:MAX_MEMBERS]
    return {'id': host + '/' + key, 'name': name, 'kind': kind, 'state': stack_state(members), 'members': members}


def docker_stacks(host, options):
    if host.get('ssh'):
        raise ValueError('Docker is read on the observer host only')
    groups = {}
    for line in command(['docker', 'ps', '--all', '--no-trunc', '--format', DOCKER]).splitlines():
        project, name, state, status, image = line.split('\t')
        key = (project or name).lower()
        if name in options.get('ignore', []) or key in options.get('hide', []) or not STACK.fullmatch(key) or not TARGET.fullmatch(name):
            continue
        health = re.search(r'\((?:health: )?(healthy|unhealthy|starting)\)', status)
        member = {'name': name, 'state': state if state in MEMBER_STATES else 'unknown', 'health': health.group(1) if health and state == 'running' else None}
        if IMAGE.fullmatch(image) and not DIGEST.fullmatch(image):
            member['image'] = image
        groups.setdefault(key, {'compose': bool(project), 'members': []})['members'].append(member)
    return [stack(host['id'], key, options.get('names', {}).get(key, key)[:48], 'compose' if group['compose'] else 'container', group['members'])
            for key, group in sorted(groups.items())]


def unit_stacks(host, units):
    states = {}
    for scope in sorted({u['scope'] for u in units}):
        targets = sorted({t for u in units if u['scope'] == scope for t in u['targets']})
        data = command(['systemctl', *(['--user'] if scope == 'user' else []), 'show', '--no-pager',
                        '--property=Id,LoadState,ActiveState,SubState', *targets], host.get('ssh'))
        for block in data.strip().split('\n\n'):
            row = dict(line.split('=', 1) for line in block.splitlines() if '=' in line)
            if row.get('LoadState') == 'loaded':
                states[(scope, row.get('Id'))] = ('running' if row.get('ActiveState') == 'active' and row.get('SubState') == 'running' else
                                                  'restarting' if row.get('ActiveState') in ('activating', 'reloading') else 'exited')
    return [stack(host['id'], u['id'], u['name'], 'native',
                  [{'name': t, 'state': states.get((u['scope'], t), 'unknown'), 'health': None} for t in u['targets']]) for u in units]


def vm_stacks(host, selection):
    """Hyper-V guests from the exporter Prometheus already scrapes, dated by that scrape."""
    selector = 'windows_hyperv_vm_state{host="%s"}' % selection['host']
    rows, times = prom_vector(selector + ' == 1'), prom_vector('timestamp(' + selector + ')')
    if not times:
        raise ValueError('No virtual machine reading')
    states = {'running': 'running', 'off': 'exited', 'saved': 'paused', 'paused': 'paused', 'starting': 'restarting', 'resuming': 'restarting', 'reset': 'restarting'}
    stacks = []
    for row in sorted(rows, key=lambda r: r['metric'].get('vm', '')):
        name = row['metric'].get('vm', '')
        if TARGET.fullmatch(name) and len(name) <= 48:
            stacks.append(stack(host['id'], name.lower(), name, 'vm', [{'name': name, 'state': states.get(row['metric'].get('state'), 'unknown'), 'health': None}]))
    return stacks, stamp(min(float(row['value'][1]) for row in times))


def host_inventory(host):
    """One host, whole or not at all: a partial reading would show services as gone."""
    try:
        at, stacks = stamp(), []
        if 'docker' in host:
            stacks += docker_stacks(host, host['docker'])
        if host.get('units'):
            stacks += unit_stacks(host, host['units'])
        if 'vms' in host:
            guests, scraped = vm_stacks(host, host['vms'])
            stacks += guests
            at = min(at, scraped)
        unique = {s['id']: s for s in stacks}
        return {'id': host['id'], 'observedAt': at, 'stacks': list(unique.values())[:MAX_STACKS]}
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        return {'id': host['id'], 'observedAt': None, 'stacks': []}


def observe(config):
    hosts = validate(config)['hosts']
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        return list(pool.map(host_inventory, hosts))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    parser.add_argument('--revision', required=True)
    args = parser.parse_args()
    with open(args.config, 'rb') as stream:
        raw = stream.read(32769)
    if len(raw) > 32768 or hashlib.sha256(raw).hexdigest() != args.revision:
        raise ValueError('Configuration revision mismatch')
    print(json.dumps({'contract': 'agentx.host-inventory-observation/v1', 'configurationRevision': args.revision,
                      'hosts': observe(json.loads(raw))}, separators=(',', ':')))


if __name__ == '__main__':
    main()
