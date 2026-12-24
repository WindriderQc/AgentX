"""One private Hermes Codex OAuth store shared by the AgentX adapters.

Only the default operation emits a bearer, directly to the parent process.
The explicit provisioning and maintenance operations return metadata.
"""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
import uuid


PROVIDER = "openai-codex"
DEFAULT_SKEW = 900


class Refusal(Exception):
    pass


def require(value, reason="INVALID_STORE"):
    if not value:
        raise Refusal(reason)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def private_file(path):
    require(path.is_absolute())
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
            and not info.st_mode & 0o077 and 0 < info.st_size <= 2 ** 20)


def inspect_pair(native, tokens, pin):
    require(isinstance(tokens, dict) and all(
        isinstance(tokens.get(key), str) and re.fullmatch(r"[!-~]{1,65536}", tokens[key])
        for key in ("access_token", "refresh_token")))
    # These claims check continuity within an existing grant. Only the
    # provider's authenticated response can establish that it still works.
    claims = native._decode_jwt_claims(tokens["access_token"])
    require(claims.get("client_id") == native.CODEX_OAUTH_CLIENT_ID, "CLIENT_MISMATCH")
    scope = claims.get("https://api.openai.com/auth") or {}
    account = scope.get("chatgpt_account_id")
    member = scope.get("chatgpt_user_id") or claims.get("sub")
    require(isinstance(account, str) and re.fullmatch("[a-zA-Z0-9_-]{1,256}", account)
            and digest(account) == pin and isinstance(member, str) and member.strip(),
            "ACCOUNT_MISMATCH")
    expiry = claims.get("exp")
    require(type(expiry) is int and expiry > 0, "INVALID_EXPIRY")
    return account, digest(member), expiry


def imported(native, path, pin):
    if path == Path("-"):
        private_pipe(sys.stdin)
        data = sys.stdin.buffer.read((2 ** 20) + 1)
        require(len(data) <= 2 ** 20, "INVALID_PROFILE")
    else:
        private_file(path)
        data = path.read_bytes()
    rows = json.loads(data)["profiles"]
    matches = [row for row in rows.values()
               if row.get("provider") == "openai" and row.get("type") == "oauth"]
    require(len(matches) == 1, "AMBIGUOUS_PROFILE")
    source = matches[0]
    tokens = {"access_token": source["access"], "refresh_token": source["refresh"]}
    account, member, expiry = inspect_pair(native, tokens, pin)
    require(source.get("accountId", account) == account, "ACCOUNT_MISMATCH")
    return {"tokens": tokens, "auth_mode": "chatgpt", "agentx_member_sha256": member}, expiry


def read_state(native, path, pin):
    private_file(path)
    store = native._load_auth_store(path)
    require(store.get("active_provider") == PROVIDER and set(store["providers"]) == {PROVIDER}
            and not store.get("credential_pool"))
    state = store["providers"][PROVIDER]
    require(state.get("auth_mode") == "chatgpt")
    account, member, expiry = inspect_pair(native, state["tokens"], pin)
    require(state.get("agentx_member_sha256") == member, "ACCOUNT_MISMATCH")
    return store, state, account, expiry


def save(native, path, pin, store, state):
    native._store_provider_state(store, PROVIDER, state)
    native._save_auth_store(store, target_path=path)
    snapshot = read_state(native, path, pin)
    require(snapshot[1] == state, "STORE_NOT_CONFIRMED")
    return snapshot


def rotate(native, probe, path, pin, store, state, skew):
    # Persist the pending identity before spending a single-use grant. A crash,
    # timeout, rejected grant or failed write must never trigger blind replay.
    # Committing the new pair atomically replaces that pending state.
    probe(path, 65536)
    pending = {**state, "agentx_refresh_pending": str(uuid.uuid4())}
    save(native, path, pin, store, pending)
    tokens = state["tokens"]
    try:
        # The high-level resolver may borrow the global store or Codex CLI.
        # Hermes' pure grant exchange uses only the supplied refresh token.
        reply = native.refresh_codex_oauth_pure(tokens["access_token"], tokens["refresh_token"],
                                                timeout_seconds=20)
    except native.AuthError as error:
        if error.code == native.CODEX_RATE_LIMITED_CODE:
            # Hermes identifies a provider 429 as an unspent grant.
            save(native, path, pin, store, state)
            raise Refusal("RATE_LIMITED") from None
        raise Refusal("REFRESH_UNCONFIRMED") from None
    fresh = {key: reply[key] for key in ("access_token", "refresh_token")}
    _, member, expiry = inspect_pair(native, fresh, pin)
    require(member == state["agentx_member_sha256"], "ACCOUNT_MISMATCH")
    require(expiry > time.time() + skew, "INVALID_EXPIRY")
    previous_expiry = native._decode_jwt_claims(tokens["access_token"])["exp"]
    return save(native, path, pin, store, {**state, "tokens": fresh, "last_refresh": reply["last_refresh"],
                                          "agentx_rotated_expiry": previous_expiry})


def summary(expiry, skew, refreshed=False):
    now = time.time()
    return {"ready": expiry > now, "expiresAt": expiry, "refreshDue": expiry <= now + skew,
            "refreshed": refreshed}


def operate(native, probe, home, pin, *, status=False, refresh_if_needed=False,
            import_profile=None, check_profile=None, skew_seconds=DEFAULT_SKEW, renew_expiring_at=None):
    require(re.fullmatch("[a-f0-9]{64}", pin) and 120 <= skew_seconds <= 86400, "INVALID_SETTINGS")
    info = home.lstat()
    require(home.is_absolute() and home.resolve() == home and stat.S_ISDIR(info.st_mode)
            and info.st_uid == os.geteuid() and not info.st_mode & 0o077, "INVALID_HOME")
    path = home / "auth.json"
    require(native._auth_file_path() == path, "INVALID_HOME")
    if check_profile:
        _, expiry = imported(native, check_profile, pin)
        return summary(expiry, skew_seconds)
    # Every client re-reads after acquiring the native cross-process lock.
    with native._auth_store_lock(timeout_seconds=30, target_path=path):
        if import_profile:
            require(not os.path.lexists(path), "ALREADY_PROVISIONED")
            state, _ = imported(native, import_profile, pin)
            _, _, _, expiry = save(native, path, pin, native._empty_auth_store(), state)
            return summary(expiry, skew_seconds)
        store, state, account, expiry = read_state(native, path, pin)
        require("agentx_refresh_pending" not in state, "REFRESH_UNCONFIRMED")
        if status:
            return summary(expiry, skew_seconds)
        if renew_expiring_at is not None:
            require(expiry == renew_expiring_at and state.get("agentx_rotated_expiry") != renew_expiring_at,
                    "STALE_RENEWAL")
        due = renew_expiring_at is not None or expiry <= time.time() + skew_seconds
        if due:
            _, state, account, expiry = rotate(native, probe, path, pin, store, state, skew_seconds)
        if refresh_if_needed or renew_expiring_at is not None:
            return summary(expiry, skew_seconds, due)
        return {"accessToken": state["tokens"]["access_token"], "accountId": account}


def private_pipe(stream):
    mode = os.fstat(stream.fileno()).st_mode
    require(stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode), "PRIVATE_PIPE_REQUIRED")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--home", type=Path, required=True)
    parser.add_argument("--account-sha256", required=True)
    parser.add_argument("--skew-seconds", type=int, default=DEFAULT_SKEW)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--import-profile", type=Path)
    modes.add_argument("--check-profile", type=Path)
    modes.add_argument("--status", action="store_true")
    modes.add_argument("--refresh-if-needed", action="store_true")
    modes.add_argument("--renew-expiring-at", type=int)
    args = vars(parser.parse_args())
    try:
        os.umask(0o077)
        home = args.pop("home")
        pin = args.pop("account_sha256")
        if args["renew_expiring_at"] is None and not any(
                args[name] for name in ("status", "refresh_if_needed", "check_profile", "import_profile")):
            private_pipe(sys.stdout)
        os.environ.clear()
        os.environ.update(HOME=str(home), HERMES_HOME=str(home), PATH=os.defpath)
        with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            from hermes_cli import auth
            from utils.files import probe_atomic_write
            result = operate(auth, probe_atomic_write, home, pin, **args)
        print(json.dumps(result), flush=True)
        return 0
    except Exception as error:
        print(str(error) if isinstance(error, Refusal) else "HERMES_OAUTH_UNAVAILABLE", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
