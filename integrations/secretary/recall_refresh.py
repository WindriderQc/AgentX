#!/usr/bin/env python3
"""Plan or deliver one recent-first owner mail batch from an existing local archive."""

import argparse
from collections import Counter
from datetime import datetime
import hashlib
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from evidence_store import load  # noqa: E402
from history_import import preserved_source  # noqa: E402
from mail_catchup import CoreClient  # noqa: E402
from secretary_evidence import Archive  # noqa: E402
import recall_index as index  # noqa: E402
import value_lanes  # noqa: E402


def timestamp(value):
    when = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if when.tzinfo is None:
        raise ValueError("Use a timestamp with an explicit offset")
    return int(when.timestamp() * 1000)


def snapshot(archive, since, until, *, domains=()):
    """Use the full correspondence for classification but restrict recall to [since, until)."""
    start, end = timestamp(since), timestamp(until)
    if start >= end:
        raise ValueError("Invalid mail interval")
    prior = load(archive.root / value_lanes.LANES_NAME, {"messages": {}})["messages"]
    rows = list(value_lanes.messages(archive))
    classes = value_lanes.classification(archive.root, rows, domains, existing=prior)["messages"]
    if len(classes) != len(rows):
        raise ValueError("Duplicate message identity in the archived threads")
    lanes = {mid: item["lane"] for mid, item in classes.items()}
    # Use the immutable message ID to break ties across threads.
    rows.sort(key=lambda row: (-int(row[1].get("internalDate") or 0), row[1]["id"]))
    selected = {m["id"] for _, m, _ in rows if start <= int(m.get("internalDate") or 0) < end}
    coverage = {"archived": len(rows), "missingLabels": len(classes.keys() - prior.keys()),
                "inWindow": len(selected), "newLabelsInWindow": len(selected - prior.keys()),
                "undated": sum(not int(m.get("internalDate") or 0) for _, m, _ in rows),
                "lanes": dict(Counter(lanes[mid] for mid in selected))}
    return {"rows": rows, "lanes": lanes, "message_ids": selected}, coverage


def fingerprint(batch):
    return hashlib.sha256(json.dumps([index.digest(d) for d in batch]).encode()).hexdigest()


def verify_originals(root, batch):
    """A cached receipt with the right byte count alone cannot prove the original is intact."""
    checked = {}
    for doc in batch:
        mid = doc["source"]["messageId"]
        if mid not in checked:
            receipt = preserved_source(root, mid)
            if not receipt:
                raise ValueError("Preserved source missing")
            digest = hashlib.sha256()
            with (root / receipt["path"]).open("rb") as source:
                for block in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(block)
            checked[mid] = digest.hexdigest()
        if checked[mid] != doc["source"]["sourceSha256"]:
            raise ValueError("Preserved source hash mismatch")


def preview(archive, state_path, scope, maximum):
    """Return public counts and a private comparison hash, never a body, title or address."""
    if type(maximum) is not int or not 1 <= maximum <= index.MAX_BATCH_DOCUMENTS:
        raise ValueError("Choose a positive limit within one batch")
    state = index.read_state(state_path)
    if index.uncertain(state):
        raise RuntimeError("Reconcile the previous request before planning another batch")
    counts = Counter()
    pending = list(index.documents(archive, counts, maximum, **scope, delivered=state["delivered"]))
    batch = next(index.batches(pending), [])
    verify_originals(archive.root, batch)
    return {"fingerprint": fingerprint(batch), "selected": len(batch),
            "morePending": bool(counts["morePending"] or len(pending) > len(batch)),
            "characters": sum(len(doc["text"]) for doc in batch),
            "kinds": dict(Counter(doc["kind"] for doc in batch)),
            "selectionCounts": dict(counts)}


def deliver(archive, state_path, scope, plan, *, expected, client, queue_id, dispatch_id):
    """Check the exact outgoing batch and the live Core dispatch immediately before transport."""
    if not plan["selected"] or expected != plan["fingerprint"]:
        raise ValueError("The selected batch changed or is empty")
    if client.queue_scope != (queue_id, dispatch_id) or not queue_id or not dispatch_id:
        raise ValueError("A matching operator dispatch is required")
    sent = False

    def verify(path, body):
        nonlocal sent
        docs = body["documents"]
        if sent or path != index.DOCUMENTS or len(docs) != plan["selected"] or fingerprint(docs) != expected:
            raise ValueError("Mail batch changed after planning")
        verify_originals(archive.root, docs)
        status, reply, _ = client._call("POST", f"/api/cluster/schedule/work-queue/{queue_id}/assert-dispatch",
                                       {"dispatchId": dispatch_id})
        proof = reply.get("data") or {}
        if (status != 200 or reply.get("ok") is not True or proof.get("admitted") is not True
                or proof.get("id") != queue_id or proof.get("dispatchId") != dispatch_id):
            raise RuntimeError("Core refused or did not confirm this dispatch")
        sent = True

    def refuse_wait(_):
        raise RuntimeError("Runtime busy, no delayed send")

    state = index.run(archive, client.base, state_path, client=client, opener=client.opener,
                      before_send=verify, sleep=refuse_wait, maximum=plan["selected"], skip_sync=True, **scope)
    if not sent:
        raise RuntimeError("The original batch was no longer pending")
    return {k: state[k] for k in ("phase", "hasMore", "counts", "totals")}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--since", required=True, help="Inclusive timestamp with UTC offset")
    parser.add_argument("--until", required=True, help="Exclusive timestamp with UTC offset")
    parser.add_argument("--important-domains", type=Path)
    parser.add_argument("--max-documents", type=int, default=index.MAX_BATCH_DOCUMENTS)
    parser.add_argument("--core", default="http://127.0.0.1:3180")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--plan", action="store_true")
    mode.add_argument("--apply", metavar="FINGERPRINT")
    parser.add_argument("--queue-id")
    parser.add_argument("--dispatch-id")
    args = parser.parse_args(argv)
    if not (args.root / "threads").is_dir():
        parser.error("Expected an existing archive")
    if args.apply is not None and not (args.apply and args.queue_id and args.dispatch_id):
        parser.error("Apply requires a batch fingerprint and the original queue and dispatch IDs")
    domains = []
    if args.important_domains:
        domains = [s.strip() for s in args.important_domains.read_text(encoding="utf-8").splitlines()
                   if s.strip() and not s.lstrip().startswith("#")]

    def offline(*_):
        raise RuntimeError("Provider access disabled")

    archive = Archive(args.root, run=offline)
    scope, coverage = snapshot(archive, args.since, args.until, domains=domains)
    plan = preview(archive, args.state, scope, args.max_documents)
    result = {"coverage": coverage, "plan": plan}
    if args.apply:
        client = CoreClient(args.core, queue_scope=(args.queue_id, args.dispatch_id))
        result["receipt"] = deliver(archive, args.state, scope, plan, expected=args.apply, client=client,
                                    queue_id=args.queue_id, dispatch_id=args.dispatch_id)
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
