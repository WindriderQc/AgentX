"""Recurring native recovery capture, replication, freshness and safe status."""
import argparse
from datetime import datetime, time, timedelta, timezone
import json
import os
from pathlib import Path
import sys
import urllib.request
import uuid
from zoneinfo import ZoneInfo

from host_jobs.store import lock
from . import hermes_profiles
from .capture import capture, fingerprint_hash, shared_fingerprint
from .common import now, save, verify
from .queue import Uncertain
from .replica import replicate


class PriorCapturePreparing(Exception):
    """Distinct scheduled check refused before creating its own request."""


def age(value):
    if not value:
        return None
    return max(0, (datetime.now(timezone.utc) - datetime.fromisoformat(value.replace('Z', '+00:00'))).total_seconds())


def read(path):
    return json.loads(path.read_text()) if path.exists() else {}


def capture_due(config, latest, at):
    """Decide from the last published generation, never from a failed attempt."""
    stamp = latest.get('completedAt')
    completed = datetime.fromisoformat(stamp.replace('Z', '+00:00')) if stamp else None
    if 'captureSchedule' not in config:
        seconds = config.get('minimumCaptureIntervalSeconds', 86400)
        cutoff = at - timedelta(seconds=seconds)
        return completed is None or completed <= cutoff

    plan = config['captureSchedule']
    if not isinstance(plan, dict) or set(plan) - {'timezone', 'hours', 'acceptEarlyMinutes'}:
        raise ValueError('Invalid capture schedule')
    hours = plan.get('hours')
    if (not isinstance(hours, list) or not 1 <= len(hours) <= 24
            or any(type(hour) is not int or not 0 <= hour <= 23 for hour in hours)
            or len(set(hours)) != len(hours)):
        raise ValueError('Choose distinct local capture hours from 0 to 23')
    early = plan.get('acceptEarlyMinutes', 0)
    if type(early) is not int or not 0 <= early <= 60:
        raise ValueError('Early capture allowance must be between 0 and 60 minutes')
    zone = ZoneInfo(plan['timezone'])
    today = at.astimezone(zone).date()
    # Compare UTC instants. Use the first occurrence of a repeated hour and
    # carry a skipped hour forward across a spring clock change.
    slots = (datetime.combine(day, time(hour, tzinfo=zone)).astimezone(timezone.utc)
             for day in (today - timedelta(days=1), today) for hour in hours)
    last_slot = max(slot for slot in slots if slot <= at)
    cutoff = last_slot - timedelta(minutes=early)
    return completed is None or completed < cutoff


def status(config):
    root = Path(config['root'])
    latest, replica = read(root / 'latest.private.json'), read(root / 'replica-latest.private.json')
    local_age = age(latest.get('completedAt'))
    replica_age = age(replica.get('capturedAt'))
    stale = float(config.get('staleAfterSeconds', 30 * 3600))
    return {
        'state': 'ready' if local_age is not None and replica_age is not None and max(local_age, replica_age) <= stale else 'attention',
        'verified': bool(replica.get('verified')) and replica.get('generation') == latest.get('generation'),
        'captureAgeSeconds': local_age, 'offhostCaptureAgeSeconds': replica_age,
        'fresh': local_age is not None and replica_age is not None and max(local_age, replica_age) <= stale,
        'generation': latest.get('generation'), 'replicaGeneration': replica.get('generation'),
    }


def report_health(config, result):
    if not config.get('health'):
        return
    health = config['health']
    payload = {'source': health['source'], 'data': {
        'component': health.get('component', 'Native recovery set'), 'metric': health['metric'],
        'value': 0 if result['fresh'] else 1, 'threshold': 0,
        'additionalData': {key: result[key] for key in ('captureAgeSeconds', 'offhostCaptureAgeSeconds', 'fresh')},
    }}
    request = urllib.request.Request(health['coreUrl'].rstrip('/') + '/api/alerts/evaluate',
        data=json.dumps(payload).encode(), headers={'Content-Type': 'application/json', 'x-service-caller': 'recovery-set-health'})
    with urllib.request.urlopen(request, timeout=20) as response:
        if response.status >= 300:
            raise RuntimeError('Recovery health report was refused')


def main(argv=None):
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('capture', 'replicate', 'status', 'verify', 'inspect'))
    parser.add_argument('--config', required=True)
    parser.add_argument('--request-id', default=os.environ.get('AGENTX_OPERATION_REQUEST_ID'))
    parser.add_argument('--directory')
    parser.add_argument('--force-capture', action='store_true',
                        help='Request a new generation even outside the cadence. Admission still applies.')
    args = parser.parse_args(argv)
    if args.force_capture and args.action != 'capture':
        parser.error('--force-capture applies to capture only')
    config = json.loads(Path(args.config).read_text())
    if config.get('version') != 1:
        raise ValueError('Unsupported recovery configuration')
    root = Path(config['root'])
    if not root.is_absolute() or len(root.parts) < 4 or root.is_symlink():
        raise ValueError('Unsafe recovery root')
    if args.action == 'inspect':
        try:
            capture_due(config, {}, datetime.now(timezone.utc))
            print(json.dumps(hermes_profiles.inspect(config)))
            return 0
        except Exception as error:
            print(json.dumps({'state': 'invalid', 'code': type(error).__name__}))
            return 1
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if args.action == 'verify':
        value = verify(args.directory)
        print(json.dumps({'state': 'verified', 'verified': True, 'files': len(value['artifacts'])}))
        return 0
    if args.action == 'status':
        print(json.dumps(status(config)))
        return 0
    request_id = args.request_id
    if not request_id or str(uuid.UUID(request_id)) != request_id:
        raise ValueError('An exact operation UUID is required')
    result, exit_code = {}, 0
    try:
        # Separate locks permit an off-host retry of the last complete capture
        # while a new source generation is being prepared.
        with lock(root / (args.action + '.lock'), blocking=False):
            if args.action == 'capture':
                prior = read(root / 'active.private.json')
                if prior:
                    previous = prior['requestId']
                    receipt = read(root / 'runs' / previous / 'capture.private.json')
                    if (previous != request_id and receipt.get('requestId') == previous
                            and receipt.get('state') == 'preparing' and not os.path.lexists(root / 'runs' / request_id)):
                        # An interrupted predecessor can retain its fence after
                        # its lock is released. No effect belongs to this tick.
                        raise PriorCapturePreparing(previous)
                    if receipt.get('state') not in ('complete', 'failed'):
                        raise Uncertain('Previous capture outcome is unresolved')
                latest = read(root / 'latest.private.json')
                due = capture_due(config, latest, datetime.now(timezone.utc)) or args.force_capture
                if not due and config.get('refreshOnCriticalChange'):
                    control = root / 'source-check'
                    control.mkdir(exist_ok=True, mode=0o700)
                    observed = fingerprint_hash(shared_fingerprint(config, control, 'observed'))
                    due = observed != latest.get('criticalFingerprint')
                if not due:
                    result = {'state': 'unchanged', 'verified': True}
                else:
                    save(root / 'active.private.json', {'requestId': request_id, 'acceptedAt': now()})
                    manifest = capture(config, request_id)
                    result = {'state': 'captured', 'verified': True, 'files': len(manifest['artifacts']),
                              'bytes': sum(a['bytes'] for a in manifest['artifacts'])}
            else:
                result = replicate(config)
    except PriorCapturePreparing as blocked:
        result = {'state': 'deferred', 'verified': False, 'code': 'PRIOR_CAPTURE_PREPARING',
                  'requestId': request_id, 'previousRequestId': str(blocked)}
    except Uncertain:
        result, exit_code = {'state': 'unknown', 'verified': False, 'code': 'NATIVE_OUTCOME_UNKNOWN'}, 3
    except Exception as error:
        # A terminal refusal or offline destination is a checked deferred
        # occurrence. The existing supervisor can retry on its next tick, even
        # through prolonged destination downtime; no native mutation is replayed.
        result = {'state': 'deferred', 'verified': False, 'code': type(error).__name__}
        save(root / (args.action + '-error.private.json'), {'observedAt': now(), 'error': str(error)})
    result.update(status(config), attemptState=result.get('state'), attemptVerified=result.get('verified'), checkedAt=now())
    save(root / (args.action + '-latest.private.json'), result)
    try:
        report_health(config, result)
    except Exception:
        result['healthReported'] = False
    else:
        result['healthReported'] = bool(config.get('health'))
    print(json.dumps(result))
    return exit_code
