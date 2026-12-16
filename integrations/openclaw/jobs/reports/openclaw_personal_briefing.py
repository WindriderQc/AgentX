#!/usr/bin/env python3
"""Relay one personal task brief from local Core to an owner-only command job."""

import argparse
from datetime import datetime, timezone
import hashlib
import http.client
import json
import os
from pathlib import Path
import sys
import tempfile

REQUEST_ID = "personal-morning"
MAX_BODY = 65536


def read_brief():
    # Loopback only. Never forward private responses to a model, proxy or redirect.
    connection = http.client.HTTPConnection("127.0.0.1", 3180, timeout=12)
    try:
        connection.request("POST", "/mcp", json.dumps({
            "jsonrpc": "2.0", "id": REQUEST_ID, "method": "tools/call",
            "params": {"name": "personal_briefing", "arguments": {}},
        }), {"Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError("Core unavailable")
        raw = response.read(MAX_BODY + 1)
        if len(raw) > MAX_BODY:
            raise ValueError("Oversized response")
        return json.loads(raw)
    finally:
        connection.close()


def validate(envelope, now):
    if (not isinstance(envelope, dict) or envelope.get("id") != REQUEST_ID
            or envelope.get("jsonrpc") != "2.0" or "error" in envelope):
        raise ValueError("Invalid response")
    result = envelope["result"]
    if not isinstance(result, dict) or result.get("isError") is not False:
        raise ValueError("Tool failure")
    data = result["structuredContent"]
    if (not isinstance(data, dict) or data.get("language") != "fr"
            or data.get("sourceCoverage", {}).get("tasks") != "read"
            or data.get("error") or data.get("ok") is False):
        raise ValueError("No task evidence")
    generated = datetime.fromisoformat(data["generatedAt"].replace("Z", "+00:00"))
    if abs((now - generated).total_seconds()) > 120:
        raise ValueError("Stale result")
    lines = data["lines"]
    if (not isinstance(lines, list) or not 2 <= len(lines) <= 6
            or any(not isinstance(line, str) or not line.strip() or line.splitlines() != [line]
                   or "\x00" in line for line in lines)
            or data["text"] != "\n".join(lines) or len(data["text"].encode()) > 3800):
        raise ValueError("Invalid brief")
    focus = data["focus"]
    prompts = [line for line in lines if line.lstrip().startswith("Pour la tâche #")]
    if focus is None:
        if prompts:
            raise ValueError("Unexpected task prompt")
    else:
        if (not isinstance(focus, dict) or not isinstance(focus.get("id"), str)
                or not focus["id"].isascii() or not focus["id"].isdigit()
                or type(focus.get("revision")) is not int or focus["revision"] < 0):
            raise ValueError("Invalid focus")
        prefix = f'Pour la tâche #{focus["id"]} (v{focus["revision"]}) : '
        if len(prompts) != 1 or not prompts[0].startswith(prefix) or not prompts[0][len(prefix):].strip():
            raise ValueError("Focus mismatch")
    return data


def record_render(path, brief):
    # One replaceable local render, never evidence of transport or acknowledgement.
    focus = brief["focus"]
    evidence = {
        "generatedAt": brief["generatedAt"],
        "sha256": hashlib.sha256(brief["text"].encode()).hexdigest(),
        "lines": len(brief["lines"]),
        "focus": ({k: focus.get(k) for k in ("id", "revision", "dueAt", "dueDate", "timeZone")}
                  if focus else None),
    }
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as handle:
        temp = Path(handle.name)
        try:
            json.dump(evidence, handle)
            handle.flush()
            os.fsync(handle.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--render-receipt", type=Path, help="Private latest-render file, outside Git")
    args = parser.parse_args(argv)
    try:
        envelope = read_brief()
        brief = validate(envelope, datetime.now(timezone.utc))
        if args.render_receipt:
            record_render(args.render_receipt, brief)
        print(brief["text"])
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError, AttributeError, OverflowError):
        # OpenClaw can forward stderr to the delivery target. Never echo source data.
        print("Le brief personnel est indisponible. La liste reste à vérifier.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
