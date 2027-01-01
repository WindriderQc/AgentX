"""Trusted operator execution. No candidate code runs here."""
import json
import os
from pathlib import Path
import subprocess
import time

from .review import atomic, sha, identity, locate


class Gateway:
    def __init__(self, cfg):
        self.cfg = cfg
        self.home = Path(cfg["home"])

    def ctl(self, *args):
        return subprocess.check_output(["/usr/bin/systemctl", "--user", *args, self.cfg["unit"]],
                                       timeout=90, text=True, stderr=subprocess.DEVNULL).strip()

    def ready(self, idle):
        try:
            pid = int(self.ctl("show", "-p", "MainPID", "--value"))
            state = json.loads((self.home / "gateway_state.json").read_text())
            pulse = json.loads((self.home / "gateway/telegram-poll.json").read_text())
            start = int(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19])
            tg = state["platforms"]["telegram"]
            age = time.time() - pulse["observedAt"]
            return (pid > 0 and state["pid"] == pid == tg["writer_pid"] == pulse["pid"]
                    and state["start_time"] == start == tg["writer_start_time"]
                    and state["gateway_state"] == "running" and state["platforms"]["api_server"]["state"] == "connected"
                    and tg["state"] == "connected" and not tg.get("retrying_since") and not tg.get("needs_attention")
                    and 0 <= age <= 25 and pulse["accepting"] is True and 0 <= pulse["progressAge"] <= 90 - age
                    and (not idle or state["active_agents"] == 0 and not state["active_work"]))
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            return False

    def wait(self, idle, seconds):
        until = time.monotonic() + seconds
        while time.monotonic() < until:
            if self.ready(idle):
                return True
            time.sleep(2)
        return False

    def lease(self, key, lease_id=None):
        args = [self.cfg["action"], "lease", "--actor", "profile-change-" + identity(key)]
        if lease_id is None:
            args += ["--claim", "Apply reviewed personal profile change " + key, "--resources",
                     self.cfg["resources"], "--estimate-minutes", "8"]
        else:
            args += ["--release", "Profile change recorded under " + key, "--lease-id", identity(lease_id)]
        proc = subprocess.run(args, capture_output=True, timeout=60, check=False)
        receipt = json.loads(proc.stdout)
        if receipt["outcome"] == "refused" and lease_id is None:
            return None
        result = receipt["result"]
        if (proc.returncode or (lease_id and result["leaseId"] != lease_id) or receipt["outcome"] != "completed" or
                result["operation"] != ("release" if lease_id else "claim")):
            raise RuntimeError("Unsettled maintenance action")
        return True if lease_id else identity(result["leaseId"])

    def stop(self):
        self.ctl("stop")
        if self.ctl("show", "-p", "MainPID", "--value") != "0":
            raise RuntimeError("Gateway still active")

    def start(self):
        self.ctl("start")
        return self.wait(False, 65)

    def invariants(self, target):
        import yaml
        cfg = yaml.safe_load((self.home / "config.yaml").read_bytes())
        if target == "config.yaml":
            cfg["agent"].pop("max_turns")
        return [cfg, *[sha((self.home / name).read_bytes()) for name in self.cfg["preserve"]]]


def publish(store, row, gateway):
    path, _, before, after, _ = store.current(row)
    backup = store.root / (row["id"] + ".before")
    if backup.exists():
        raise RuntimeError("Prior execution exists")
    mode = path.stat().st_mode & 0o777
    target = row["proposal"]["target"]
    old = gateway.invariants(target)
    atomic(backup, before)
    if backup.read_bytes() != before or not gateway.ready(True):
        raise RuntimeError("Backup or idle check failed")
    row["state"] = "applying"
    store.save(row)
    gateway.stop()
    try:
        # Re-check after shutdown to catch a last native write. A consumed
        # decision can never authorize another attempt, even after a crash.
        store.current(row)
        if not store.accepted(row) or old != gateway.invariants(target):
            raise ValueError("Stale decision")
        atomic(path, after, mode)
    except Exception:
        if path.read_bytes() == before and gateway.start():
            return "aborted"
        raise
    try:
        ok = gateway.start() and path.read_bytes() == after and old == gateway.invariants(target)
    except Exception:  # Includes hung or failed start and invalid gateway state.
        ok = False
    if ok:
        return "applied"
    # Never overwrite a change by another writer. Do not restore the conversation database.
    gateway.stop()
    if (locate(store.cfg, target)[0] != path or path.read_bytes() != after or backup.read_bytes() != before):
        raise RuntimeError("Independent recovery required")
    atomic(path, before, mode)
    if gateway.start() and path.read_bytes() == before and old == gateway.invariants(target):
        return "rolled-back"
    raise RuntimeError("Recovery not verified")


def execute(store, key, gateway):
    # The socket replies before the agent finishes its turn. Wait outside the
    # review lock. Only the first consumer can move queued -> claiming.
    if not gateway.wait(True, 180):
        with store.lock():
            row = store.read(key)
            if row["state"] == "queued":
                row["state"] = "idle-timeout"
                store.save(row)
        return
    with store.lock():
        row = store.read(key)
        if row["state"] != "queued" or not store.accepted(row):
            return
        fence = store.root / "unsettled"
        if fence.exists():
            row["state"] = "blocked"
            store.save(row)
            return
        try:
            store.current(row)
        except (OSError, ValueError):
            row["state"] = "stale"
            store.save(row)
            return
        atomic(fence, key.encode())
        row["state"] = "claiming"
        store.save(row)
    try:
        lease = gateway.lease(key)
        if lease:
            row["lease"] = lease
            store.save(row)
            try:
                row["state"] = publish(store, row, gateway)
                row["verified"] = row["state"] in ("applied","rolled-back")
            finally:
                row["released"] = gateway.lease(key, lease)
        else:
            row["state"] = "busy"
    except Exception:
        row["state"] = "reconcile"
    with store.lock():
        row["finished"] = store.clock()
        store.save(row)
        if row["state"] != "reconcile":
            fence.unlink()
