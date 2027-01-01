"""One-file, one-decision profile changes. The review store is outside the chat mount."""
import contextlib
import difflib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import time
import unicodedata
import uuid

import yaml

MAX_FILE = 128 * 1024
MAX_WIRE = 800 * 1024
TARGET = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,100}")
AUTHORITY = "operator"
sha = lambda b: hashlib.sha256(b).hexdigest()


def identity(value):
    if not isinstance(value, str) or str(uuid.UUID(value, version=4)) != value:
        raise ValueError("Invalid change identity")
    return value


def canonical(data):
    return json.dumps(data, sort_keys=True, allow_nan=False, ensure_ascii=False, separators=(",", ":")).encode()


def atomic(path, data, mode=0o600):
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as out:
            os.fchmod(out.fileno(), mode)
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, path)
        parent = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        Path(tmp).unlink(missing_ok=True)


def safe_text(text):
    if not isinstance(text, str) or not text.strip() or len(text.encode()) > MAX_FILE:
        raise ValueError("Empty or oversized change")
    if any(unicodedata.category(c) in ("Cf", "Zl", "Zp", "Cs") or
           (unicodedata.category(c) == "Cc" and c not in "\n\t") for c in text):
        raise ValueError("Control characters in review")


def locate(cfg, target):
    """Never interpret client paths as operators, absolute paths or links."""
    if not isinstance(target, str) or len(target) > 380:
        raise ValueError("Invalid target")
    parts = target.split("/")
    if not all(TARGET.fullmatch(s) for s in parts):
        raise ValueError("Invalid path")
    path = Path(cfg["home"])
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise ValueError("Invalid profile")
    for part in parts:
        path = path / part
        if path.is_symlink():
            raise ValueError("Linked target requires independent maintenance")
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_FILE:
        raise ValueError("Not a single managed file")
    if target == "SOUL.md":
        return path, "instructions"
    if target == "config.yaml":
        return path, "limit"
    if parts[0] == "skills" and len(parts) >= 3 and path.suffix in (".md", ".py"):
        return path, "instructions" if path.suffix == ".md" else "code"
    if parts[0] == "plugins" and len(parts) >= 3 and parts[1] in cfg["ordinaryPlugins"] and path.suffix == ".py":
        return path, "code"
    raise ValueError("Requires separate operator maintenance")


def contents(cfg, target, change):
    path, kind = locate(cfg, target)
    before = path.read_bytes()
    old = before.decode()
    if kind == "limit":
        # Never send any part of the actual credential-bearing YAML to the client or diff.
        if type(change) is not int or not 1 <= change <= cfg["turnCeiling"]:
            raise ValueError("Limit outside reviewed bounds")
        parsed = yaml.safe_load(old)
        prior = parsed["agent"]["max_turns"]
        if type(prior) is not int:
            raise ValueError("Unexpected limit")
        new, count = re.subn(r"(?m)^  max_turns: [0-9]+$", f"  max_turns: {change}", old)
        parsed["agent"]["max_turns"] = change
        if count != 1 or yaml.safe_load(new) != parsed:
            raise ValueError("Ambiguous configuration")
        left, right = f"agent.max_turns = {prior}", f"agent.max_turns = {change}"
    else:
        safe_text(old)
        safe_text(change)
        new, left, right = change, old, change
        if kind == "code":
            # Compilation only. Never import or run user-supplied code in the operator.
            compile(new, target, "exec")
        if kind == "instructions" and target.startswith("skills/"):
            if ("```" in new or "~~~" in new or
                    any(q.suffix in {".py", ".js", ".sh", ".mjs", ".bash"} for q in path.parent.rglob("*"))):
                kind = "code"
        if path.name == "SKILL.md":
            if not new.startswith("---\n") or "\n---\n" not in new[4:]:
                raise ValueError("Missing skill front matter")
            header = yaml.safe_load(new[4:].split("\n---\n", 1)[0])
            if not isinstance(header, dict) or not isinstance(header.get("description"), str) or not header["description"].strip():
                raise ValueError("Invalid skill description")
    if old == new:
        raise ValueError("No change")
    diff = "\n".join(difflib.unified_diff(left.split("\n"), right.split("\n"),
                                      fromfile="before/" + target, tofile="after/" + target, lineterm=""))
    return path, kind, before, new.encode(), diff


class Store:
    def __init__(self, cfg, clock=time.time):
        self.cfg, self.clock = cfg, clock
        self.root = Path(cfg["store"])
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        home = Path(cfg["home"]).resolve()
        if (not self.root.is_absolute() or self.root.resolve() != self.root or
                self.root.is_relative_to(home) or self.root.stat().st_mode & 0o077):
            raise ValueError("Review store must be private and separate")
        self.profile = cfg["profile"]

    @contextlib.contextmanager
    def lock(self):
        with (self.root / ".lock").open("a") as fd:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield

    def save(self, row):
        atomic(self.root / (identity(row["id"]) + ".json"), canonical(row))

    def read(self, key):
        row = json.loads((self.root / (identity(key) + ".json")).read_bytes())
        proposal = row["proposal"]
        if (row["id"] != key or proposal["id"] != key or proposal["profile"] != self.profile or
                row["digest"] != sha(canonical(proposal)) or proposal["policy"] != sha(canonical(self.cfg))):
            raise ValueError("Review changed")
        if row["state"] in ("pending", "approved", "queued") and self.clock() >= proposal["expires"]:
            row["state"] = "expired"
            self.save(row)
        return row

    def propose(self, key, target, change, reason):
        identity(key)
        safe_text(reason)
        if len(reason) > 500:
            raise ValueError("Reason too long")
        if (self.root / (key + ".json")).exists():
            row = self.read(key)
            p = row["proposal"]
            if canonical([target, change, reason]) != canonical([p["target"], p["change"], p["reason"]]):
                raise ValueError("Conflicting request identity")
            return row
        if sum(1 for _ in self.root.glob("*.json")) >= self.cfg.get("maxRecords", 500):
            raise ValueError("Owner must archive reviewed changes")
        path, kind, before, after, _ = contents(self.cfg, target, change)
        proposal = dict(profile=self.profile, id=key, kind=kind, target=target, reason=reason,
                        policy=sha(canonical(self.cfg)), before=sha(before), after=sha(after), change=change,
                        expires=int(self.clock()) + self.cfg["ttlSeconds"])
        row = dict(id=key, proposal=proposal, digest=sha(canonical(proposal)), state="pending")
        self.save(row)
        return row

    def current(self, row):
        p = row["proposal"]
        data = contents(self.cfg, p["target"], p["change"])
        if p["before"] != sha(data[2]) or p["after"] != sha(data[3]) or p["kind"] != data[1]:
            raise ValueError("Source or candidate changed")
        return data

    @staticmethod
    def summary(row):
        result = {k: row[k] for k in ("id","state","digest","lease","released","verified") if k in row}
        result.update({k: row["proposal"][k] for k in ("target","kind","profile","expires","before","after")})
        return result

    def decide(self, key, digest, choice, *, reviewer, receipt, tested=False):
        row = self.read(key)
        if (choice not in ("approve", "deny") or not reviewer or not receipt or
                reviewer != self.cfg["reviewer"] or row["digest"] != digest or row["state"] != "pending"):
            raise ValueError("Decision not admissible")
        if not isinstance(receipt, str) or not receipt.strip() or len(receipt) > 500:
            raise ValueError("A decision reference is required")
        for path in self.root.glob("*.json"):
            if json.loads(path.read_bytes()).get("decision", {}).get("receipt") == receipt:
                raise ValueError("Decision reference already consumed")
        if choice == "approve":
            self.current(row)
            if row["proposal"]["kind"] != "instructions" and not tested:
                raise ValueError("Independent test receipt required")
        row["decision"] = dict(by=reviewer, authority=AUTHORITY, digest=digest, receipt=receipt,
                               tested=tested, time=self.clock(), choice=choice)
        row["state"] = "approved" if choice == "approve" else "denied"
        self.save(row)
        return row

    def accepted(self, row):
        decision = row.get("decision", {})
        return (decision.get("by") == self.cfg["reviewer"] and decision.get("digest") == row["digest"]
                and decision.get("authority") == AUTHORITY and decision.get("choice") == "approve"
                and decision.get("receipt") and self.clock() < row["proposal"]["expires"]
                and (row["proposal"]["kind"] == "instructions" or decision.get("tested") is True))

    def request(self, req):
        """Entire conversation interface. No verb, field or header grants approval."""
        if not isinstance(req, dict):
            raise ValueError("Request must be an object")
        op = req.get("action")
        with self.lock():
            if op == "propose" and set(req) == {"action","id","target","change","reason"}:
                row = self.propose(req["id"], req["target"], req["change"], req["reason"])
            elif op in ("status", "apply") and set(req) == {"action","id"}:
                row = self.read(req["id"])
                if op == "apply" and row["state"] == "approved" and self.accepted(row):
                    self.current(row)
                    row["state"] = "queued"
                    self.save(row)
                    return self.summary(row), True
            else:
                raise ValueError("Unsupported request")
            return self.summary(row), False
