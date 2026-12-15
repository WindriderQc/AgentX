#!/usr/bin/env python3
"""Reconcile a private saved disposition against fresh, read-only Core history.

Two complete agreeing reads are an observation, not an atomic snapshot or
cleanup acceptance. The optional live mailbox mode reads exact Gmail messages
through Core; this command grants no mailbox authority.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path

from evidence_store import load, now
from history_coverage import content_hash, cutoff_date
from retention_dispositions import core_entries, dispositions
from retention_plan import DISPOSITION_CONTRACT, NATIVE_GAPS
from review_receipts import durable
from secretary_evidence import Archive, DEFAULT_ROOT


def indexed(rows):
    if not isinstance(rows, list):
        raise ValueError("Use a saved disposition array")
    result = {}
    for row in rows:
        if not isinstance(row, dict) or row.get("schema") != DISPOSITION_CONTRACT \
                or not isinstance(row.get("messageId"), str) or not row["messageId"] \
                or row["messageId"] in result:
            raise ValueError("Saved dispositions are invalid, ambiguous or unsupported")
        result[row["messageId"]] = row
    return result


def comparable(row):
    # Observation time is deliberately excluded; source, decisions, revision,
    # entry hash, current page set and value-lane pins all remain compared.
    return {key: value for key, value in row.items() if key != "at"}


def entry_set(entries):
    return content_hash(sorted(entries, key=lambda entry: entry["id"]))


def reconcile(archive, before, saved, core, manifests=(), *, opener=None, native_decisions=False, message_scope=False, finding_scope=False, restoration_checks=None, downstream_scope=False, mailbox_scope=False, global_decisions=False, review_restoration_checks=None, global_downstream=False, review_manifest=False, core_restoration=False, manifest_confirmation=None, decision_acceptance=None, preservation_acceptance=None, semantic_acceptance=None, mailbox_approval=False):
    previous = indexed(saved)
    manifests = list(manifests)
    options = {} if opener is None else {"opener": opener}
    if mailbox_approval and semantic_acceptance is None:
        raise ValueError("A mailbox decision requires the original native semantic acceptance and manifest confirmation")
    if semantic_acceptance is not None:
        from native_history_manifest_confirmation import request_identity
        request_identity(semantic_acceptance)
        if manifest_confirmation is None:
            raise ValueError("Native semantic acceptance requires the original native manifest confirmation UUID")
        request_identity(manifest_confirmation)
        if any(value is not None and value != manifest_confirmation
               for value in (decision_acceptance, preservation_acceptance)):
            raise ValueError("Native semantic acceptance requires compatible original manifest, decision and preservation UUIDs")
        review_manifest = core_restoration = True
    if preservation_acceptance is not None:
        from native_history_manifest_confirmation import request_identity
        request_identity(preservation_acceptance)
        if any(value is not None and value != preservation_acceptance
               for value in (manifest_confirmation, decision_acceptance)):
            raise ValueError("Native preservation, decision acceptance and manifest confirmation require the same original UUID")
        review_manifest = core_restoration = True
    if decision_acceptance is not None:
        from native_history_manifest_confirmation import request_identity
        request_identity(decision_acceptance)
        if manifest_confirmation is not None and manifest_confirmation != decision_acceptance:
            raise ValueError("Native decision acceptance and manifest confirmation require the same original UUID")
        review_manifest = core_restoration = True
    if manifest_confirmation is not None:
        from native_history_manifest_confirmation import request_identity
        request_identity(manifest_confirmation)
        review_manifest = core_restoration = True
    if core_restoration:
        global_downstream = True
    if review_manifest:
        from native_history_review_manifest import canonical_before
        if review_restoration_checks is None:
            raise ValueError("Native review manifest requires retained native review restoration checks")
        canonical_before(before)  # Never truncate the cutoff or call HTTP first.
        global_decisions = global_downstream = mailbox_scope = True
    if restoration_checks is not None and review_restoration_checks is not None:
        raise ValueError("Choose one retained native restoration mode")
    if review_restoration_checks is not None:
        from native_history_restoration_scope import selection
        selection(saved, review_restoration_checks)
        finding_scope = True
    if restoration_checks is not None:
        from native_history_restoration_scope import selection
        selection(saved, restoration_checks)  # Refuse omissions before the first external call.
        finding_scope = True
    if global_downstream:
        downstream_scope = True
    if downstream_scope or mailbox_scope or global_decisions:
        finding_scope = True
    if finding_scope:
        message_scope = True
    if message_scope:
        from native_history_message_scope import discover, confirm
        native_decisions = True
        first, scopes_first = discover(core, saved, **options)
    else:
        first = core_entries(core, **options)
    if finding_scope:
        from history_coverage import coverage
        first_coverage = coverage(archive, before)["messages"]
    first_rows, _ = dispositions(archive, before, first, manifests,
                                **({"observed_rows": first_coverage} if finding_scope else {}))
    if native_decisions:
        from native_history_decisions import capture
        native_first = capture(core, first, first_rows, saved, **options)
        if message_scope:
            confirm(native_first, scopes_first)
    if message_scope:
        second, scopes_second = discover(core, saved, previous=scopes_first, **options)
    else:
        second = core_entries(core, **options)
    if finding_scope:
        second_coverage = coverage(archive, before)["messages"]
    second_rows, _ = dispositions(archive, before, second, manifests,
                                 **({"observed_rows": second_coverage} if finding_scope else {}))
    if native_decisions:
        native_second = capture(core, second, second_rows, saved, previous=native_first, **options)
        if message_scope:
            confirm(native_second, scopes_second)
    if entry_set(first) != entry_set(second) \
            or content_hash([comparable(row) for row in first_rows]) != content_hash([comparable(row) for row in second_rows]):
        raise ValueError("Core or archive changed during reconciliation; no current observation was established")
    current = indexed(second_rows)
    rows, counts = [], Counter()
    # Reconciliation covers exactly the selected saved messages. A current
    # unrelated message cannot widen that scope or become a cleanup candidate.
    for mid, row in previous.items():
        fresh = current.get(mid)
        status = "absent" if fresh is None else "observed_match" \
            if comparable(row) == comparable(fresh) else "changed"
        counts[status] += 1
        rows.append({"messageId": mid, "status": status,
                     "savedSha256": content_hash(row),
                     "observedContentSha256": content_hash(comparable(fresh)) if fresh else None,
                     "savedContentSha256": content_hash(comparable(row)),
                     "changedFields": sorted(key for key in set(row) | set(fresh or {})
                                             if key != "at" and row.get(key) != (fresh or {}).get(key)),
                     "executionAllowed": False})
    native = {"nativeDecisions": {"contract": "agentx.history-decision-state/v1", "entries": native_second,
              "scope": "selected-entries-only", "pendingEntries": sum(row["pendingSourceDecisions"] > 0 for row in native_second),
              "consistency": "single-entry committed observations; not an atomic batch or completeness proof",
              "status": "observed_match" if native_second else "no_selected_entries", "executionAllowed": False}} if native_decisions else {}
    if message_scope:
        native["nativeDecisions"].update({"discoveryContract": "agentx.history-message-scope/v1", "messageScopes": scopes_second})
    if finding_scope:
        from native_history_finding_scope import capture as capture_findings
        native["nativeFindingScopes"] = capture_findings(core, saved, second_coverage, scopes_second, second, **options)
    if restoration_checks is not None:
        from native_history_restoration_scope import capture as capture_restoration
        native["nativeRestorationScope"] = capture_restoration(core, saved, restoration_checks, **options)
    if downstream_scope:
        from native_history_downstream_scope import capture as capture_downstream
        native["nativeDownstreamScopes"] = capture_downstream(core, saved, native["nativeFindingScopes"], second, **options)
    if mailbox_scope:
        from native_history_mailbox_scope import capture as capture_mailbox
        native["nativeMailboxScopes"] = capture_mailbox(core, saved, native["nativeFindingScopes"], before, **options)
    if global_decisions:
        from native_history_global_decisions import capture as capture_global
        native["nativeGlobalDecisions"] = capture_global(core, saved, native["nativeFindingScopes"], **options)
    if global_downstream:
        from native_history_global_downstream import capture as capture_global_downstream
        native["nativeGlobalDownstream"] = capture_global_downstream(core, saved, native["nativeDownstreamScopes"], **options)
    if review_restoration_checks is not None:
        from native_history_review_restoration import capture as capture_review_restoration
        native["nativeReviewRestorationScope"] = capture_review_restoration(core, saved, review_restoration_checks,
            archive, native["nativeFindingScopes"], **options)
    if restoration_checks is not None or review_restoration_checks is not None or downstream_scope or mailbox_scope or global_decisions:
        # Native probes can take longer than the earlier observations. Recheck
        # Core membership/decisions AND archive-derived disposition pins after
        # all probes; do not silently return the earlier successful view.
        final_entries, final_scopes = discover(core, saved, previous=scopes_second, **options)
        final_native = capture(core, final_entries, second_rows, saved, previous=native_second, **options)
        confirm(final_native, final_scopes)
        final_rows, _ = dispositions(archive, before, final_entries, manifests)
        if entry_set(final_entries) != entry_set(second) \
                or content_hash([comparable(row) for row in final_rows]) != content_hash([comparable(row) for row in second_rows]):
            stage = "native reconciliation" if downstream_scope or mailbox_scope or global_decisions or review_restoration_checks is not None else "restoration"
            raise ValueError(f"Core or archive changed during {stage}; no complete observation was established")
        native["nativeDecisions"]["entries"] = final_native
        native["nativeDecisions"]["messageScopes"] = final_scopes
    if review_manifest:
        from native_history_review_manifest import capture as capture_manifest
        native["nativeReviewManifest"] = capture_manifest(core, saved, review_restoration_checks, before,
            native["nativeGlobalDecisions"], native["nativeGlobalDownstream"],
            native["nativeReviewRestorationScope"], native["nativeMailboxScopes"], **options)
    if core_restoration:
        from native_history_core_restoration import capture as capture_core_restoration
        native["nativeCoreRestoration"] = capture_core_restoration(core, saved, native["nativeGlobalDownstream"], **options)
    if semantic_acceptance is not None:
        from native_history_semantic_acceptance import capture as capture_semantic
        accepted = capture_semantic(core, manifest_confirmation, semantic_acceptance, saved, review_restoration_checks, before,
            native["nativeReviewManifest"], native["nativeCoreRestoration"], **options)
        native["nativeSemanticAcceptance"] = accepted["semantic"]
        if mailbox_approval:
            from native_history_mailbox_approval import capture as capture_approval
            native["nativeMailboxApproval"] = capture_approval(core, manifest_confirmation, semantic_acceptance,
                saved, review_restoration_checks, before, native["nativeReviewManifest"], native["nativeCoreRestoration"],
                accepted["semantic"], **options)
        native["nativePreservationAcceptance"] = accepted["preservation"]
        native["nativeDecisionAcceptance"] = accepted["acceptance"]
        native["nativeManifestConfirmation"] = accepted["confirmation"]
        native["nativeStorageScope"] = accepted["storage"]
    elif preservation_acceptance is not None:
        from native_history_preservation_acceptance import capture as capture_preservation
        accepted = capture_preservation(core, preservation_acceptance, saved, review_restoration_checks, before,
            native["nativeReviewManifest"], native["nativeCoreRestoration"], **options)
        native["nativePreservationAcceptance"] = accepted["preservation"]
        native["nativeDecisionAcceptance"] = accepted["acceptance"]
        native["nativeManifestConfirmation"] = accepted["confirmation"]
        native["nativeStorageScope"] = accepted["storage"]
    elif decision_acceptance is not None:
        from native_history_decision_acceptance import capture as capture_acceptance
        accepted = capture_acceptance(core, decision_acceptance, saved, review_restoration_checks, before,
            native["nativeReviewManifest"], native["nativeCoreRestoration"], **options)
        native["nativeDecisionAcceptance"] = accepted["acceptance"]
        native["nativeManifestConfirmation"] = accepted["confirmation"]
    elif manifest_confirmation is not None:
        from native_history_manifest_confirmation import capture as capture_confirmation
        native["nativeManifestConfirmation"] = capture_confirmation(core, manifest_confirmation, saved,
            review_restoration_checks, before, native["nativeReviewManifest"], native["nativeCoreRestoration"], **options)
    if review_manifest or core_restoration:
        # The final native observation owns the last Core fence. Only local
        # reads follow; reuse the Core rows observed before its HTTP calls.
        local_rows, _ = dispositions(archive, before, final_entries, manifests)
        if content_hash([comparable(row) for row in local_rows]) != content_hash([comparable(row) for row in second_rows]):
            stage = "native human semantic acceptance" if semantic_acceptance is not None else "native preservation acceptance" if preservation_acceptance is not None else "native decision acceptance" if decision_acceptance is not None else "native manifest confirmation" if manifest_confirmation is not None else "native Core restoration" if core_restoration else "native review manifest"
            raise ValueError(f"Archive changed during {stage}; no complete observation was established")
        if review_restoration_checks is not None:
            from native_history_review_restoration import bind_local
            restored = native["nativeReviewManifest"]["snapshot"]["restoration"] if review_manifest else native["nativeReviewRestorationScope"]
            bind_local(saved, review_restoration_checks, archive, native["nativeFindingScopes"], restored)
    return {"schema": f"agentx.secretary-retention-reconciliation/v{17 if mailbox_approval else 16 if semantic_acceptance is not None else 15 if preservation_acceptance is not None else 14 if decision_acceptance is not None else 13 if manifest_confirmation is not None else 12 if core_restoration else 11 if review_manifest else 10 if global_downstream else 9 if review_restoration_checks is not None else 8 if global_decisions else 7 if mailbox_scope else 6 if downstream_scope else 5 if restoration_checks is not None else 4 if finding_scope else 3 if message_scope else 2 if native_decisions else 1}", "at": now(),
            "before": before.isoformat(), "decisionSource": "agentx.core",
            "observation": "two agreeing reads of the exact current mailbox decision" if mailbox_approval else "two agreeing bounded reads of explicit current human semantic acceptance and preservation/decisions" if semantic_acceptance is not None else "two agreeing bounded reads of selected preservation and recorded-decision acceptance" if preservation_acceptance is not None else "two agreeing bounded reads of selected recorded-decision acceptance and current human confirmation" if decision_acceptance is not None else "two agreeing bounded reads; not an atomic snapshot or native acceptance",
            "savedDispositionsSha256": content_hash(saved), "coreEntriesSha256": entry_set(second),
            "manifestsSha256": content_hash(list(manifests)), "counts": dict(counts), "messages": rows,
            "nativeValidationGaps": [] if mailbox_approval else native["nativeSemanticAcceptance"]["nativeValidationGaps"] if semantic_acceptance is not None else native["nativePreservationAcceptance"]["nativeValidationGaps"] if preservation_acceptance is not None else native["nativeDecisionAcceptance"]["nativeValidationGaps"] if decision_acceptance is not None else list(NATIVE_GAPS), "cleanupStatus": "blocked", "executionAllowed": False, **native}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--before", type=cutoff_date, required=True)
    parser.add_argument("--dispositions", type=Path, required=True)
    parser.add_argument("--core", default="http://127.0.0.1:3180")
    parser.add_argument("--souvenir-manifest", type=Path, action="append", default=[])
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--native-decisions", action="store_true",
                        help="Recheck at most 100 selected Core decision documents through their native contract; no legacy fallback")
    parser.add_argument("--native-message-scope", action="store_true",
                        help="Discover 1-20 exact saved messages across primary and related Core references; implies native decision checks")
    parser.add_argument("--native-finding-scope", action="store_true",
                        help="Also bind recorded native archive findings/questions to current Core decisions; implies native message scope")
    restore_group = parser.add_mutually_exclusive_group()
    restore_group.add_argument("--native-review-restoration-checks", type=Path,
                        help="Exact retained v3 receipts for every saved current review graph; fresh native copies and local graph binding, implies native finding scope")
    restore_group.add_argument("--native-restoration-checks", type=Path,
                        help="Exact retained v2 receipts for every saved source; fresh temporary disk restores, implies native finding scope")
    parser.add_argument("--native-downstream-scope", action="store_true",
                        help="Recheck current linked Core souvenirs, provenance and context without creating memory; implies native finding scope")
    parser.add_argument("--native-mailbox-scope", action="store_true",
                        help="Read exact live Gmail source hash/date/labels through Core; implies native finding scope, grants no cleanup")
    parser.add_argument("--native-global-decisions", action="store_true",
                        help="Recheck the complete selected native finding/decision set with a final global Core fence; implies native finding scope")
    parser.add_argument("--native-global-downstream", action="store_true",
                        help="Recheck all selected linked souvenirs with a final joined Core/note fence; implies native downstream and finding scopes")
    parser.add_argument("--native-review-manifest", action="store_true",
                        help="Compare the complete native review manifest; requires retained review restoration checks and implies global decisions/downstream and live mailbox scopes")
    parser.add_argument("--native-core-restoration", action="store_true",
                        help="Recheck temporary native restoration of selected Core history and linked souvenirs; implies global downstream scope and keeps cleanup blocked")
    parser.add_argument("--native-manifest-confirmation", metavar="REQUEST_UUID",
                        help="Read current native binding of the original human receipt; requires retained review checks and implies review manifest/Core restoration, without granting cleanup")
    parser.add_argument("--native-decision-acceptance", metavar="REQUEST_UUID",
                        help="Observe recorded-decision acceptance with nested current human confirmation; requires retained review checks and keeps cleanup blocked")
    parser.add_argument("--native-preservation-acceptance", metavar="REQUEST_UUID",
                        help="Observe distinct native machines/devices and verified preservation with current human confirmation; requires retained review checks and keeps cleanup blocked")
    parser.add_argument("--native-mailbox-approval", action="store_true",
                        help="Read the current exact-message owner decision; never authorize or execute an action")
    parser.add_argument("--native-semantic-acceptance", metavar="SEMANTIC_REQUEST_UUID",
                        help="Read the explicit current human semantic judgement; requires the separate original --native-manifest-confirmation UUID and retained review checks, never grants cleanup")
    args = parser.parse_args(argv)
    if args.native_mailbox_approval and args.native_semantic_acceptance is None:
        parser.error("--native-mailbox-approval requires --native-semantic-acceptance")
    if args.native_semantic_acceptance is not None:
        from native_history_manifest_confirmation import request_identity
        try:
            request_identity(args.native_semantic_acceptance)
            if args.native_manifest_confirmation is None:
                raise ValueError("--native-semantic-acceptance requires --native-manifest-confirmation")
            request_identity(args.native_manifest_confirmation)
        except ValueError as error:
            parser.error(str(error))
        if any(value is not None and value != args.native_manifest_confirmation
               for value in (args.native_decision_acceptance, args.native_preservation_acceptance)):
            parser.error("Native semantic acceptance requires compatible original manifest, decision and preservation UUIDs")
        args.native_review_manifest = args.native_core_restoration = True
    if args.native_preservation_acceptance is not None:
        from native_history_manifest_confirmation import request_identity
        try:
            request_identity(args.native_preservation_acceptance)
        except ValueError as error:
            parser.error(str(error))
        if any(value is not None and value != args.native_preservation_acceptance
               for value in (args.native_manifest_confirmation, args.native_decision_acceptance)):
            parser.error("Native preservation, decision acceptance and manifest confirmation require the same original UUID")
        args.native_review_manifest = args.native_core_restoration = True
    if args.native_decision_acceptance is not None:
        from native_history_manifest_confirmation import request_identity
        try:
            request_identity(args.native_decision_acceptance)
        except ValueError as error:
            parser.error(str(error))
        if args.native_manifest_confirmation is not None and args.native_manifest_confirmation != args.native_decision_acceptance:
            parser.error("Native decision acceptance and manifest confirmation require the same original UUID")
        args.native_review_manifest = args.native_core_restoration = True
    if args.native_manifest_confirmation is not None:
        from native_history_manifest_confirmation import request_identity
        try:
            request_identity(args.native_manifest_confirmation)
        except ValueError as error:
            parser.error(str(error))
        args.native_review_manifest = args.native_core_restoration = True
    if args.native_review_manifest and args.native_review_restoration_checks is None:
        parser.error("--native-review-manifest requires --native-review-restoration-checks")
    if args.native_review_manifest:
        args.native_global_decisions = args.native_global_downstream = args.native_mailbox_scope = True
    if args.native_core_restoration:
        args.native_global_downstream = True
    if args.output.resolve().is_relative_to(args.root.resolve()):
        parser.error("Reconciliation reports stay outside the evidence archive")
    if args.output.exists():
        parser.error("Retain the existing report and use a new output identity")
    archive = Archive(args.root, run=lambda _: (_ for _ in ()).throw(RuntimeError("Provider access disabled")))
    report = reconcile(archive, args.before, load(args.dispositions), args.core,
                       [load(path) for path in args.souvenir_manifest], native_decisions=args.native_decisions,
                       message_scope=args.native_message_scope, finding_scope=args.native_finding_scope,
                       restoration_checks=load(args.native_restoration_checks) if args.native_restoration_checks is not None else None,
                       downstream_scope=args.native_downstream_scope, mailbox_scope=args.native_mailbox_scope, global_decisions=args.native_global_decisions,
                       review_restoration_checks=load(args.native_review_restoration_checks) if args.native_review_restoration_checks is not None else None,
                       global_downstream=args.native_global_downstream, review_manifest=args.native_review_manifest,
                       core_restoration=args.native_core_restoration, manifest_confirmation=args.native_manifest_confirmation, decision_acceptance=args.native_decision_acceptance, preservation_acceptance=args.native_preservation_acceptance, semantic_acceptance=args.native_semantic_acceptance, mailbox_approval=args.native_mailbox_approval)
    durable(args.output, report, exclusive=True)
    summary = {key: report[key] for key in ("schema", "at", "counts", "cleanupStatus", "executionAllowed")}
    if args.native_decisions or args.native_message_scope or args.native_finding_scope or args.native_restoration_checks is not None or args.native_downstream_scope or args.native_mailbox_scope or args.native_global_decisions or args.native_review_restoration_checks is not None or args.native_global_downstream:
        native = report["nativeDecisions"]
        summary["nativeDecisions"] = {"status": native["status"], "selectedEntries": len(native["entries"]),
                                     "pendingEntries": native["pendingEntries"]}
    if args.native_finding_scope or args.native_restoration_checks is not None or args.native_downstream_scope or args.native_mailbox_scope or args.native_global_decisions or args.native_review_restoration_checks is not None or args.native_global_downstream:
        scopes = report["nativeFindingScopes"]
        summary["nativeFindings"] = {"messages": len(scopes), "heldMessages": sum(bool(scope["snapshot"]["coverage"]["blockers"]) for scope in scopes),
            "recordedFindings": sum(scope["snapshot"]["coverage"]["counts"]["recordedFindings"] for scope in scopes)}
    if args.native_restoration_checks is not None:
        summary["nativeRestoration"] = {"status": report["nativeRestorationScope"]["status"],
            "messages": len(report["nativeRestorationScope"]["snapshot"]["members"])}
    if args.native_downstream_scope or args.native_global_downstream:
        linked = {row["entryId"]: row for scope in report["nativeDownstreamScopes"] for row in scope["snapshot"]["entries"]}
        summary["nativeDownstream"] = {"messages": len(report["nativeDownstreamScopes"]),
            "heldMessages": sum(bool(scope["snapshot"]["coverage"]["blockers"]) for scope in report["nativeDownstreamScopes"]),
            "currentLinks": sum(row["state"] == "current_link" for row in linked.values()),
            "unlinkedEntries": sum(row["state"] == "not_linked" for row in linked.values())}
    if args.native_mailbox_scope:
        scopes = report["nativeMailboxScopes"]
        summary["nativeMailbox"] = {"messages": len(scopes),
            "heldMessages": sum(bool(scope["snapshot"]["coverage"]["blockers"] or scope["cutoffBlockers"]) for scope in scopes),
            "present": sum(scope["snapshot"]["mailbox"]["status"] == "present" for scope in scopes)}
    if args.native_global_decisions:
        summary["nativeGlobalDecisions"] = report["nativeGlobalDecisions"]["snapshot"]["coverage"]["counts"]
    if args.native_review_restoration_checks is not None:
        scope = report["nativeReviewRestorationScope"]
        summary["nativeReviewRestoration"] = {"status": scope["status"], "messages": len(scope["snapshot"]["members"])}
    if args.native_global_downstream:
        summary["nativeGlobalDownstream"] = report["nativeGlobalDownstream"]["snapshot"]["coverage"]["counts"]
    if args.native_review_manifest:
        summary["nativeReviewManifest"] = report["nativeReviewManifest"]["snapshot"]["coverage"]["counts"]
    if args.native_core_restoration:
        summary["nativeCoreRestoration"] = {name: {key: group[key] for key in ("documents", "bytes", "indexes")}
            for name, group in report["nativeCoreRestoration"]["snapshot"]["restoration"]["collections"].items()}
    if args.native_manifest_confirmation is not None or args.native_decision_acceptance is not None or args.native_preservation_acceptance is not None or args.native_semantic_acceptance is not None:
        snapshot = report["nativeManifestConfirmation"]["snapshot"]
        summary["nativeManifestConfirmation"] = {key: snapshot[key] for key in ("selectedMessages", "confirmationStatus")}
    if args.native_decision_acceptance is not None or args.native_preservation_acceptance is not None or args.native_semantic_acceptance is not None:
        snapshot = report["nativeDecisionAcceptance"]["snapshot"]
        summary["nativeDecisionAcceptance"] = {key: snapshot[key] for key in
            ("counts", "acceptanceStatus", "decisionReconciliationAccepted", "remainingNativeValidationGaps")}
    if args.native_preservation_acceptance is not None or args.native_semantic_acceptance is not None:
        snapshot = report["nativePreservationAcceptance"]["snapshot"]
        summary["nativePreservationAcceptance"] = {key: snapshot[key] for key in
            ("counts", "preservationStatus", "preservationAccepted", "decisionReconciliationAccepted", "remainingNativeValidationGaps")}
        summary["nativeStorageScope"] = report["nativeStorageScope"]["snapshot"]["coverage"]["counts"]
    if args.native_semantic_acceptance is not None:
        snapshot = report["nativeSemanticAcceptance"]["snapshot"]
        summary["nativeSemanticAcceptance"] = {key: snapshot[key] for key in
            ("semanticAcceptance", "preservationAccepted", "decisionReconciliationAccepted", "blockers", "remainingNativeValidationGaps")}
    if args.native_mailbox_approval:
        summary["mailboxDecisionBound"] = report["nativeMailboxApproval"]["approvalBound"]
    print(json.dumps(summary))
    if args.native_preservation_acceptance is not None or args.native_semantic_acceptance is not None:
        return 2
    return 0 if all(row["status"] == "observed_match" for row in report["messages"]) \
        and not report.get("nativeDecisions", {}).get("pendingEntries") \
        and not any(scope["snapshot"]["coverage"]["blockers"] for scope in report.get("nativeFindingScopes", [])) \
        and not any(scope["snapshot"]["coverage"]["blockers"] for scope in report.get("nativeDownstreamScopes", [])) \
        and not any(scope["snapshot"]["coverage"]["blockers"] or scope["cutoffBlockers"] for scope in report.get("nativeMailboxScopes", [])) \
        and not report.get("nativeGlobalDecisions", {}).get("snapshot", {}).get("coverage", {}).get("blockers") \
        and not report.get("nativeGlobalDownstream", {}).get("snapshot", {}).get("coverage", {}).get("blockers") \
        and not report.get("nativeReviewManifest", {}).get("snapshot", {}).get("coverage", {}).get("blockers") \
        and "nativeCoreRestoration" not in report else 2


if __name__ == "__main__":
    raise SystemExit(main())
