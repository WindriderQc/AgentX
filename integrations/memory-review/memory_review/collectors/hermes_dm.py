"""Opt-in, owner-only Telegram input from an isolated Hermes profile.

No CLI, JSONL fallback or other profile. Hermes persists the Telegram peer
on the session and stamps inbound rows with a transport-specific identity.
Inspect both before selecting any text. Never infer authorship from role alone.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import uuid
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .. import schema
from ..watermarks import WatermarkStore
from . import CollectorResult, build_observation, classify_memory_intent, host_name, reject


# Exclude delegated sessions and switched, shared, threaded or non-default
# routes. Exclude tool scaffolding, synthetic turns and archived copies.
_METADATA = """
SELECT m.id, m.session_id, m.timestamp, m.platform_message_id,
       s.origin_json, m.display_metadata
FROM sessions s JOIN messages m ON m.session_id = s.id
WHERE s.source = 'telegram' AND s.created_source = 'telegram'
  AND s.user_id = :owner AND s.chat_id = :owner AND s.chat_type = 'dm'
  AND s.session_key = 'agent:main:telegram:dm:' || :owner
  AND s.thread_id IS NULL AND s.parent_session_id IS NULL
  AND coalesce(s.profile_name, 'default') = 'default'
  AND coalesce(s.transport_profile, 'default') = 'default'
  AND s.archived = 0 AND s.hidden = 0
  AND m.role = 'user' AND m.active = 1 AND m.observed = 0
  AND m.compacted = 0 AND m._compressed_summary = 0
  AND m.tool_call_id IS NULL AND m.tool_name IS NULL AND m.tool_calls IS NULL
  AND m.display_kind IS NULL AND m.display_metadata IS NOT NULL
  AND m.platform_message_id IS NOT NULL AND m.id > :after
  AND m.timestamp BETWEEN :start AND :stop
ORDER BY m.id LIMIT :limit
"""


def _verified_stamp(owner, message_id, origin_raw, metadata_raw):
    if not isinstance(message_id, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", message_id):
        return None
    try:
        origin = json.loads(origin_raw)
        metadata = json.loads(metadata_raw)
    except (ValueError, TypeError):
        return None
    if (not isinstance(origin, dict) or not isinstance(metadata, dict)
            or origin.get("platform") != "telegram" or origin.get("chat_type") != "dm"
            or origin.get("chat_id") != owner or origin.get("user_id") != owner
            or origin.get("profile") not in (None, "default")
            or any(origin.get(k) for k in ("scope_id", "guild_id", "shared_session", "thread_id",
                                           "parent_chat_id", "user_id_alt", "chat_id_alt"))
            or any(k in metadata for k in ("notification_category", "display_text", "plugin_card"))):
        return None
    # Hermes gateway/run_turn_prepare.py uses the transport namespace below.
    # The stamp checks consistency with the trusted local gateway record.
    # It is not an authentication token and is never sent to Core.
    namespace = ["telegram", origin.get("profile"), None, owner, None, message_id]
    expected = str(uuid.uuid5(uuid.NAMESPACE_URL, json.dumps(namespace)))
    return expected if metadata.get("gateway_input_owner") == expected else None


def collect(database: Path, owner: str, store: WatermarkStore, *, check_only=False) -> CollectorResult:
    if not re.fullmatch(r"[1-9][0-9]{0,19}", owner or ""):
        raise ValueError("One numeric Telegram owner is required")
    if (not database.is_absolute() or database.resolve(strict=True) != database
            or not database.is_file() or database.stat().st_uid != os.getuid()
            or database.stat().st_mode & 0o077):
        raise ValueError("Expected a private local profile database")
    key = "sqlite-dm/" + schema.content_hash(f"{database}|{owner}")[:24]
    after = (store.get(key) or {}).get("offset", 0)
    result = CollectorResult(runtime="hermes", host=host_name(), agentOrProfile="owner-dm",
                             watermarkBefore=store.token(), sourceFilesSeen=1)
    now = datetime.now(timezone.utc)
    start = now - timedelta(days=schema.DEFAULT_LOOKBACK_DAYS)
    params = dict(owner=owner, after=after, start=start.timestamp(), stop=now.timestamp(),
                  limit=0 if check_only else schema.MAX_EVENTS_PER_FILE)
    # Read the WAL too. A single snapshot ties each identity check to its text.
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=3)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("BEGIN")
        if db.execute("SELECT version FROM schema_version").fetchall() != [(35,)]:
            raise ValueError("Unsupported Hermes state schema")
        for row, session, timestamp, message, origin, metadata in db.execute(_METADATA, params):
            if len(result.observations) >= schema.MAX_OBSERVATIONS_PER_COLLECTOR:
                break
            result.sourceEventsSeen += 1
            after = row
            stamp = _verified_stamp(owner, message, origin, metadata)
            if not stamp:
                reject(result, "non_owner_user")
                continue
            # A NUL prefix encodes multimodal or structured content in Hermes.
            entry = db.execute("""
                SELECT content FROM messages WHERE id = ? AND typeof(content) = 'text'
                AND instr(content, char(0)) = 0 AND length(content) <= ?
            """, (row, schema.OBSERVATION_TEXT_MAX)).fetchone()
            if entry is None:
                reject(result, "oversize")
                continue
            text = entry[0]
            if re.search(r"\b(?:password\s+is|mot de passe\s+est)\s+\S+", text, re.I):
                reject(result, "secret_like")
                continue
            build_observation(result, text=text, trust=classify_memory_intent(text),
                              session_id="sha256:" + schema.content_hash(session)[:24],
                              event_id="sha256:" + schema.content_hash(stamp)[:24],
                              observed_at=datetime.fromtimestamp(timestamp, timezone.utc).isoformat(),
                              source_ref=key)
    if result.sourceEventsSeen:
        result.stagedWatermarks[key] = {"offset": after}
    result.watermarkAfter = f"staged:{len(result.stagedWatermarks)}"
    return result
