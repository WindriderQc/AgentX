#!/usr/bin/env python3
"""Index the owner's person and important mail into Core's private recall corpus.

One document per message body and one per read attachment (its extracted or
OCR text), each with its subject, date, people and preserved source. Bulk mail
and messages without a preserved original are left out. Core stores provenance
and sends the text to RAG's private owner collection; it then syncs souvenirs
and people itself unless mail-only mode is selected. The job pauses for
maintenance, deploys and benchmark work and stops on an uncertain receipt.
Output holds counts only. This importer never contacts Gmail.
"""
from __future__ import annotations

import argparse
from collections import Counter
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent))
from email.utils import getaddresses  # noqa: E402
from evidence_store import load, now, save  # noqa: E402
from history_import import preserved_source  # noqa: E402
from mail_catchup import CoreClient  # noqa: E402
from secretary_evidence import DEFAULT_ROOT, Archive, message_text  # noqa: E402
from value_lanes import correspondents, lanes_of, messages  # noqa: E402

KEPT_LANES = ("person", "important")
MAX_TEXT = 190_000  # Core puts the subject and people first; the corpus takes 200,000 characters at most
MAX_BATCH_DOCUMENTS = 20
MAX_BATCH_CHARS = 1_500_000  # well under Core's JSON body limit
PAUSE_SECONDS = 60
STATE_SCHEMA = "agentx.secretary-recall-index/v1"
DOCUMENTS = "/api/secretary/recall/documents"
SYNC = "/api/secretary/recall/sync"
OUTCOMES = ("indexed", "unchanged", "refusedForgotten")


def when(message):
    try:
        stamp = int(message.get("internalDate") or 0)
    except (TypeError, ValueError):
        return None
    return datetime.fromtimestamp(stamp / 1000, timezone.utc).isoformat().replace("+00:00", "Z") if stamp > 0 else None


def clean(text):
    """Extracted text Core can store: no NUL, which Core refuses. Emoji and
    other characters beyond the basic plane are kept; RAG chunking keeps them
    whole and its Qdrant writer replaces any lone surrogate (AgentX #942)."""
    return text.replace("\x00", "")


def people_of(headers, owner):
    found = []
    for field in ("from", "to", "cc"):
        for name, address in getaddresses([headers.get(field) or ""]):
            if address.strip().lower() not in owner and (name or address).strip():
                found.append(clean(name or address).strip()[:200])
    return list(dict.fromkeys(found))[:20]


def _candidates(archive, counts, lanes, message_ids, rows):
    """Mail bodies and read attachments of person and important messages."""
    if rows is None:
        rows = list(messages(archive))
    owner, _ = correspondents(rows)
    lanes = lanes_of(archive.root) if lanes is None else lanes
    if message_ids is not None:
        wanted = set(message_ids)
        rows = [row for row in rows if row[1]["id"] in wanted]
        counts["messagesNotInArchive"] += len(wanted.difference(message["id"] for _, message, _ in rows))
    originals = {}
    for tid, message, _labels in rows:
        lane = lanes.get(message["id"])
        if lane not in KEPT_LANES:
            counts["messagesNotPersonOrImportant" if lane == "bulk" else "messagesWithoutLane"] += 1
            continue
        receipt = preserved_source(archive.root, message["id"])
        if receipt is None:
            counts["messagesWithoutPreservedOriginal"] += 1
            continue
        if tid not in originals:
            payload = load(archive.root / "threads" / tid / "original.json", {})
            originals = {tid: {m["id"]: m for m in payload.get("thread", payload).get("messages", [])}}
        headers = message.get("headers") or {}
        base = {"title": clean(headers.get("subject") or "").strip()[:300], "occurredAt": when(message),
                "people": people_of(headers, owner)}
        source = {"messageId": message["id"], "threadId": tid, "sourceSha256": receipt["sha256"]}
        original = originals[tid].get(message["id"])
        if original is None:
            counts["messagesWithoutArchivedOriginal"] += 1
        body = clean(message_text(original)).strip() if original else ""
        if body:
            yield {**base, "documentId": f"mail:{message['id']}", "kind": "mail", "text": body, "source": source}
        for attachment in message.get("attachments", []):
            path = attachment.get("textPath")
            text = clean((archive.root / path).read_text(encoding="utf-8", errors="replace")).strip() if path and (archive.root / path).is_file() else ""
            if not text or not attachment.get("sha256"):
                counts["attachmentsWithoutReadText"] += 1
                continue
            yield {**base, "documentId": f"file:{attachment['sha256'][:32]}_{message['id']}", "kind": "file",
                   "title": clean(f"{base['title']} — {attachment.get('filename') or 'pièce jointe'}")[:300], "text": text,
                   "source": {**source, "filename": (attachment.get("filename") or "")[:300]}}


def batches(docs):
    batch, size = [], 0
    for doc in docs:
        if batch and (len(batch) >= MAX_BATCH_DOCUMENTS or size + len(doc["text"]) > MAX_BATCH_CHARS):
            yield batch
            batch, size = [], 0
        batch.append(doc)
        size += len(doc["text"])
    if batch:
        yield batch


def digest(doc):
    return hashlib.sha256(json.dumps([doc["documentId"], doc["text"], doc["title"], doc["people"],
                                     doc.get("occurredAt"), doc.get("source")], ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def documents(archive, counts, maximum=None, *, lanes=None, message_ids=None, rows=None, delivered=None):
    """Yield distinct pending documents. A message body or a read attachment uses one slot."""
    if maximum is not None and (type(maximum) is not int or maximum < 1):
        raise ValueError("max-documents must be a positive integer")
    known = delivered if delivered is not None else {}
    seen = {}
    selected = 0
    for doc in _candidates(archive, counts, lanes, message_ids, rows):
        truncated = len(doc["text"]) > MAX_TEXT
        doc["text"] = doc["text"][:MAX_TEXT]
        key, fingerprint = doc["documentId"], digest(doc)
        if key in seen:
            counts["duplicates" if seen[key] == fingerprint else "conflictingDocuments"] += 1
            continue
        seen[key] = fingerprint
        if known.get(key) == fingerprint:
            counts["alreadyDelivered"] += 1
            continue
        # Probe one more *pending* document so an exact final page can finish.
        if maximum is not None and selected >= maximum:
            counts["morePending"] = 1
            return
        selected += 1
        counts["truncatedTexts"] += truncated
        counts["bodies" if doc["kind"] == "mail" else "attachments"] += 1
        counts["characters"] += len(doc["text"])
        yield doc


def read_state(state_file):
    """Return the private delivery state without creating it or acquiring a writer lock."""
    state = load(Path(state_file), {"schema": STATE_SCHEMA, "delivered": {}})
    if not isinstance(state, dict) or state.get("schema") != STATE_SCHEMA or not isinstance(state.get("delivered"), dict):
        raise ValueError("Invalid recall delivery state")
    return state


def uncertain(state):
    # Also stop on a process interruption between the durable intent and receipt.
    return state.get("phase") in ("unconfirmed", "sending") or "request" in state or bool(state.get("batch"))


def _phase(counts):
    missing = ("messagesWithoutLane", "messagesNotInArchive", "messagesWithoutPreservedOriginal",
               "messagesWithoutArchivedOriginal", "conflictingDocuments", "morePending")
    return "partial" if any(counts[key] for key in missing) else "done"


def plan(archive, state_file, *, maximum=None, lanes=None, message_ids=None, rows=None):
    """Preview the same selection as run, without writing state or sending requests."""
    state = read_state(state_file)
    counts = Counter()
    pending = sum(1 for _ in documents(archive, counts, maximum, lanes=lanes, message_ids=message_ids, rows=rows,
                                       delivered=state["delivered"]))
    phase = _phase(counts)
    if uncertain(state):
        phase = "unconfirmed"
    elif pending and phase == "done":
        phase = "planned"
    return {"phase": phase, "pending": pending, "hasMore": bool(counts["morePending"]),
            "characters": counts["characters"], "counts": dict(counts)}


def post(core, path, body, opener=urllib.request.urlopen, timeout=1800):
    request = urllib.request.Request(core.rstrip("/") + path, method="POST", headers={"content-type": "application/json"},
                                     data=json.dumps(body).encode())
    with opener(request, timeout=timeout) as response:
        reply = json.loads(response.read())
    if not isinstance(reply, dict) or reply.get("status") != "success" or not isinstance(reply.get("data"), dict):
        raise ValueError("Core returned an unsuccessful recall receipt")
    data = reply["data"]
    fields = (*OUTCOMES, "metadataUpdated") + (("removed", "remaining") if path == SYNC else ())
    if data.get("authority") != "agentx.core" or any(type(data.get(k)) is not int or data[k] < 0 for k in fields):
        raise ValueError("Core returned an incomplete recall receipt")
    handled = sum(data[k] for k in OUTCOMES)
    if data["metadataUpdated"] > data["indexed"] or (path == DOCUMENTS and handled != len(body["documents"])):
        raise ValueError("Core did not account for the whole recall batch")
    if path == SYNC and (handled > body["limit"] or (data["remaining"] and handled != body["limit"])):
        raise ValueError("Core returned inconsistent recall sync counts")
    return data


@contextmanager
def _writer_lock(state_file):
    """Serialize writers on a sibling inode. The JSON state is replaced on every checkpoint."""
    state_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    lock = state_file.with_name(state_file.name + ".lock")
    with os.fdopen(os.open(lock, os.O_WRONLY | os.O_CREAT, 0o600), "w") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeError("Another recall delivery is already using this state") from exc
        yield


def run(archive, core, state_file, *, client=None, opener=urllib.request.urlopen, sleep=time.sleep,
        maximum=None, stop=lambda: False, skip_sync=False, before_send=None, lanes=None, message_ids=None, rows=None):
    """Call before_send(path, body) after each pause check. Raising cancels the request."""
    state_file = Path(state_file)
    counts = Counter()
    totals = Counter()

    def report(phase, **extra):
        state.update(phase=phase, updatedAt=now(), counts=dict(counts), totals=dict(totals),
                     hasMore=bool(counts["morePending"]), **extra)
        save(state_file, state)

    def send(path, body):
        while True:
            if stop():
                report("stopped")
                return None
            reason = client.busy() if client else None
            if not reason:
                break
            report("paused", paused=reason)
            sleep(PAUSE_SECONDS)
        state.pop("paused", None)
        if before_send is not None:
            try:
                before_send(path, body)
            except Exception:
                report("stopped")
                raise
        # Persist a private request fingerprint before transport. Neither a
        # process death nor a lost reply proves the Core/RAG write terminated.
        identity = hashlib.sha256(json.dumps([core, path, body], sort_keys=True).encode()).hexdigest()
        report("sending", request={"path": path, "sha256": identity},
               batch=[doc["documentId"] for doc in body.get("documents", [])])
        try:
            data = post(core, path, body, opener)
        except Exception as error:
            detail = {"httpStatus": error.code} if isinstance(error, urllib.error.HTTPError) else {}
            report("unconfirmed", error=type(error).__name__, **detail)
            raise RuntimeError("Recall request is uncertain and requires reconciliation before retry") from error
        state.pop("request")
        state.pop("batch")
        return data

    with _writer_lock(state_file):
        state = read_state(state_file)
        if uncertain(state):
            raise RuntimeError("A previous recall request requires reconciliation before retry")
        pending = documents(archive, counts, maximum, lanes=lanes, message_ids=message_ids, rows=rows,
                            delivered=state["delivered"])
        for batch in batches(pending):
            data = send(DOCUMENTS, {"documents": batch})
            if data is None:
                return state
            # Delivery includes permanent refusals for records the owner forgot.
            # Their count stays separate from indexed and unchanged documents.
            for doc in batch:
                state["delivered"][doc["documentId"]] = digest(doc)
            totals.update({k: data[k] for k in (*OUTCOMES, "metadataUpdated")})
            report("indexing")
        previous_remaining = None
        while not skip_sync:
            data = send(SYNC, {"limit": 200})
            if data is None:
                return state
            totals.update({f"sync{k[0].upper()}{k[1:]}": data[k] for k in (*OUTCOMES, "metadataUpdated", "removed")})
            if not data["remaining"]:
                break
            if previous_remaining is not None and data["remaining"] >= previous_remaining:
                counts["syncRemaining"] = data["remaining"]
                report("partial")
                return state
            previous_remaining = data["remaining"]
            report("syncing")
        report(_phase(counts))
    return state


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--core", default=os.environ.get("AGENTX_CORE_URL", "http://127.0.0.1:3180"))
    parser.add_argument("--state", type=Path, required=True, help="private progress state outside Git")
    parser.add_argument("--max-documents", type=int, help="maximum pending mail documents, including attachments")
    parser.add_argument("--plan", action="store_true", help="count pending mail documents and characters without writing or sending")
    parser.add_argument("--skip-sync", action="store_true", help="mail only, without the separate souvenir and people sync")
    args = parser.parse_args(argv)
    if args.max_documents is not None and args.max_documents < 1:
        parser.error("--max-documents must be positive")
    if not args.root.is_dir():
        parser.error("The archive root is unavailable")
    archive = Archive(args.root, run=lambda _: (_ for _ in ()).throw(RuntimeError("Provider access disabled")))
    if not lanes_of(archive.root):
        parser.error("Label the archive first with value_lanes.py")
    if args.plan:
        print(json.dumps(plan(archive, args.state, maximum=args.max_documents)))
        return 0
    stopping = []
    signal.signal(signal.SIGTERM, lambda *_: stopping.append(True))
    state = run(archive, args.core, args.state, client=CoreClient(args.core), maximum=args.max_documents,
                stop=lambda: bool(stopping), skip_sync=args.skip_sync)
    print(json.dumps({k: state.get(k) for k in ("phase", "counts", "totals", "hasMore")}))
    return {"done": 0, "partial": 3, "stopped": 2}[state["phase"]]


if __name__ == "__main__":
    raise SystemExit(main())
