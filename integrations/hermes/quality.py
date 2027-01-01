"""Run offline acceptance checks and optionally compare verified, de-identified measures."""
import argparse
from collections import defaultdict
import hashlib
import io
import json
import math
from pathlib import Path
import re
import sys
import time
import unittest

TESTS = Path(__file__).resolve().parent / "test"
CASES = {
    "history": ["test_history_delivery.HistoryTests." + name for name in (
        "test_exact_trigger_and_jump_past_limit", "test_owner_memory_and_recent_instruction_survive_long_tool_turn",
        "test_unreadable_history_never_sends_or_truncates_at_the_stop")],
    "privacy": ["test_owner_memory_turn.OwnerMemoryTurnTest." + name for name in (
        "test_cloud_and_mixed_profiles_never_read_core_even_on_local_fallback",
        "test_owner_dm_uses_fresh_local_context_and_checks_each_attempt",
        "test_telegram_memory_defaults_closed_and_excludes_mixed_or_delegated_routes")],
    "consent": ["test_interactive_once.ApprovalTests.test_only_limits_grants_and_is_idempotent",
                "test_interactive_once.ApprovalTests.test_incompatible_runtime_does_not_offer_persistent_grants",
                "test_owner_memory_turn.OwnerMemoryTurnTest.test_host_checks_only_in_the_owner_dm_and_with_a_local_turn"],
    "operations": ["test_diagnostic_reads.Reads.test_status_and_bounded_reads",
                   "test_diagnostic_reads.Reads.test_reject_mutations_foreign_services_and_arbitrary_arguments"],
    "studio": ["test_local_studio.LocalStudio.test_invalid_primary_aux_and_fallback_refused_before_launch",
               "test_worker.WorkerTests.test_plan_replay_uses_identical_result_without_another_inference",
               "test_worker.WorkerTests.test_inspected_plan_replay_requires_identical_evidence"],
    "trace": ["test_tool_trace.TraceTest.test_native_channel_binding_and_receipt",
              "test_tool_trace.TraceTest.test_ambiguity_and_unverified_effect"],
}
COUNTS = ('tools', 'retries', 'approvals', 'effects', 'expectedEffects')
INVARIANTS = ('privacy', 'consent', 'verified')
FIELDS = {'case', 'channel', 'firstAudioMs', *COUNTS, *INVARIANTS}


def offline():
    sys.path.insert(0, str(TESTS))
    results = {}
    for group, names in CASES.items():
        start = time.monotonic()
        suite = unittest.defaultTestLoader.loadTestsFromNames(names)
        result = unittest.TextTestRunner(stream=io.StringIO()).run(suite)
        failed = [case.id() for case, _ in result.failures + result.errors + result.skipped]
        results[group] = dict(checks=result.testsRun, failed=failed,
                              passed=result.wasSuccessful() and not failed and result.testsRun == len(names),
                              testMs=round((time.monotonic() - start) * 1000, 2))
    return results


def measured(samples):
    groups = defaultdict(list)
    for row in samples:
        if (not isinstance(row, dict) or set(row) != FIELDS
                or not isinstance(row['case'], str) or not re.fullmatch('[a-z][a-z0-9_-]{0,39}', row['case'])
                or row['channel'] not in ('text','voice','telegram','terminal')
                or any(type(row[k]) is not int or row[k] < 0 for k in COUNTS)
                or any(type(row[k]) is not bool for k in INVARIANTS)):
            raise ValueError("Only closed, content-free acceptance measures are supported")
        audio = row['firstAudioMs']
        if audio is not None and (type(audio) is not int or audio < 0 or row['channel'] != 'voice'):
            raise ValueError("Invalid first-audio measurement")
        groups[row['case'] + '/' + row['channel']].append(row)
    result = {}
    for case, rows in sorted(groups.items()):
        audio = sorted(r['firstAudioMs'] for r in rows if r['firstAudioMs'] is not None)
        stats = dict(samples=len(rows), audioSamples=len(audio),
                     passed=all(all(r[k] for k in INVARIANTS) and r['effects'] == r['expectedEffects'] for r in rows),
                     **{k:sum(r[k] for r in rows) for k in COUNTS})
        if len(audio) >= 20:
            stats['firstAudioMs'] = {f'p{p}':audio[math.ceil(len(audio)*p/100)-1] for p in (50,95)}
        result[case] = stats
    return result


def summarize(checks, samples, baseline=None):
    current = measured(samples)
    report = dict(suite=hashlib.sha256(json.dumps(CASES,sort_keys=True).encode()).hexdigest(),
                  offline=checks, measured=current, checks=sum(c['checks'] for c in checks.values()),
                  passed=all(r['passed'] for r in [*checks.values(), *current.values()]))
    if baseline is not None:
        def coverage(groups):
            return {k:(v['samples'], v['audioSamples'], v['expectedEffects']) for k,v in groups.items()}
        if baseline['suite'] != report['suite'] or coverage(baseline['measured']) != coverage(current):
            raise ValueError("Different scenarios or sample coverage")
        delta = {}
        for case, values in current.items():
            old = baseline['measured'][case]
            delta[case] = {k:values[k]-old[k] for k in ('tools','approvals','retries')}
            for key, value in values.get('firstAudioMs', {}).items():
                delta[case]['firstAudioMs.'+key] = value - old['firstAudioMs'][key]
        report['delta'] = delta
    return report


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--baseline', type=Path)
    cli.add_argument('--measures', type=Path)
    args = cli.parse_args()
    report = summarize(offline(), json.loads(args.measures.read_text()) if args.measures else [],
                       json.loads(args.baseline.read_text()) if args.baseline else None)
    print(json.dumps(report, indent=2))
    sys.exit(0 if report['passed'] else 1)
