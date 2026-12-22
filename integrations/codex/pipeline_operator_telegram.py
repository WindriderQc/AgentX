"""Optional private owner notice after Core records a terminal Pipeline brief."""
import hashlib
from http.client import HTTPSConnection
import json
import re
import sys

from pipeline_review import save, stamp


KEYS = {"TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USERS", "TELEGRAM_ALLOWED_CHATS"}


def owner(env):
    values = {}
    for line in env.read_text(encoding="utf-8").splitlines():
        name, _, value = line.strip().partition("=")
        name = name.strip().removeprefix("export ").strip()
        if name not in KEYS:
            continue
        if name in values:
            raise ValueError("Ambiguous Telegram configuration")
        value = value.strip()
        if len(value) >= 2 and value[0] in ("'", '"') and value[-1] == value[0]:
            value = value[1:-1]
        values[name] = value
    token = values["TELEGRAM_BOT_TOKEN"]
    chat = values["TELEGRAM_ALLOWED_CHATS"]
    if (chat != values["TELEGRAM_ALLOWED_USERS"] or not re.fullmatch("[1-9][0-9]{0,18}", chat)
            or not re.fullmatch("[1-9][0-9]{0,18}:[A-Za-z0-9_-]{20,128}", token)):
        raise ValueError("A single private Telegram owner is required")
    return token, int(chat)


def send(token, chat, message):
    # A direct HTTPS connection never follows redirects or automatically
    # retries the POST. Neither the URL nor the response is logged.
    connection = HTTPSConnection("api.telegram.org", timeout=15)
    try:
        payload = json.dumps({"chat_id": chat, "text": message, "disable_web_page_preview": True}).encode()
        connection.request("POST", f"/bot{token}/sendMessage", body=payload,
                           headers={"Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError("Unconfirmed Telegram response")
        answer = json.loads(response.read(65537))
        result = answer["result"]
        recipient = result["chat"]
        if (answer.get("ok") is not True or recipient["type"] != "private"
                or type(recipient["id"]) is not int or recipient["id"] != chat
                or type(result["message_id"]) is not int or result["message_id"] <= 0):
            raise ValueError("Unconfirmed owner delivery")
        return result["message_id"]
    finally:
        connection.close()


def notify_owner(folder, env, message):
    """Best effort only. A saved intent without success requires manual reconciliation."""
    if not env or message is None:
        return
    try:
        intent = folder / "owner-telegram.intent.json"
        if intent.exists():
            return
        token, chat = owner(env)
        if not isinstance(message, str) or not message.strip() or len(message) > 4096 or token in message:
            raise ValueError("Invalid owner message")
        digest = hashlib.sha256(message.encode()).hexdigest()
        save(intent, {"at": stamp(), "messageSha256": digest})
        sent = send(token, chat, message)
        save(folder / "owner-telegram.sent.json", {"at": stamp(), "messageSha256": digest, "messageId": sent})
    except Exception:
        # An exception can contain the bot URL. The Core alert is already
        # durable and the completed campaign must never depend on this relay.
        print("Owner Telegram delivery unconfirmed. Check Core and the private journal.", file=sys.stderr)
