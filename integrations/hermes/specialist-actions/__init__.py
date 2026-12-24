"""Interactive specialist actions. No approval option is part of the tool schema."""
import json
import os
from pathlib import Path
import socket
import unicodedata

from .workspace import register_workspace

SOCKET = "/opt/specialist/actions.sock"
ROLES = {
    "secretary": {"gmail_create_draft", "gmail_label_thread"},
    "comptable": {"finance_apply_plan", "finance_categorize"},
}


def exchange(stream, value):
    stream.write(json.dumps(value, allow_nan=False).encode() + b"\n")
    raw = stream.readline(65536)
    if not raw.endswith(b"\n"):
        raise ValueError("Incomplete reply")
    return json.loads(raw)


def connect():
    sock = socket.socket(socket.AF_UNIX)
    try:
        sock.settimeout(120)
        sock.connect(SOCKET)
        return sock
    except OSError:
        sock.close()
        raise


def consent(role, preview):
    from approval.context import _is_gateway_approval_context
    from approval.prompt import request_elicitation_consent
    from gateway.session_context import get_session_env

    owner = os.environ.get("TELEGRAM_GROUP_ALLOWED_USERS" if role == "comptable"
                           else "TELEGRAM_ALLOWED_USERS", "")
    chat = os.environ.get("TELEGRAM_ALLOWED_CHATS", "")
    if not (_is_gateway_approval_context() and owner.isdecimal() and chat
            and get_session_env("HERMES_SESSION_PLATFORM") == "telegram"
            and str(get_session_env("HERMES_SESSION_ACTOR_ID")) == owner
            and str(get_session_env("HERMES_SESSION_CHAT_ID")) == chat):
        return False
    return request_elicitation_consent(
        preview, "AgentX · autoriser ce changement une seule fois ?",
        surface="specialist-actions",
    ) == "accept"


def action_handler(role, name):
    def execute(args, **kwargs):
        try:
            request = {"name": name, "args": args}
            preview = json.dumps(request, ensure_ascii=False, allow_nan=False, indent=2)
            if len(preview.encode()) > 2400 or any(unicodedata.category(c) in {"Cf", "Zl", "Zp"}
                                                   for c in preview):
                return json.dumps({"error": "Shorten or simplify the preview. Nothing changed."})
            # Freeze the arguments before opening the independent approval surface.
            with connect() as sock, sock.makefile("rwb", buffering=0) as stream:
                reply = exchange(stream, json.loads(preview))
                if reply.get("review") != json.loads(preview):
                    return json.dumps({"error": "Action not validated. Nothing changed."})
                if not consent(role, preview):
                    return json.dumps({"error": "No approval. Nothing changed. Stop here."})
                return json.dumps(exchange(stream, "accept"), ensure_ascii=False)
        except Exception:
            return json.dumps({"error": "Outcome unknown. Do not retry. Verify at source."})
    return execute


def register(ctx):
    role = os.environ["SPECIALIST_ROLE"]
    expected = ROLES[role]
    with connect() as sock, sock.makefile("rwb", buffering=0) as stream:
        schemas = exchange(stream, "list")["schemas"]
    if len(schemas) != len(expected) or {row["name"] for row in schemas} != expected:
        raise ValueError("Wrong specialist socket")
    register_workspace(ctx, Path(os.environ["HERMES_HOME"]) / "workspace" / "notes")
    for schema in schemas:
        name = schema["name"]
        ctx.register_tool(name=name, toolset="specialist-actions", schema=schema,
                          handler=action_handler(role, name))
