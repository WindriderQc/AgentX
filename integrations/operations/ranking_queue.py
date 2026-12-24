"""Single-attempt transport for the Core operator queue on a Linux host."""
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import shlex
import subprocess


class QueueError(RuntimeError):
    """A refusal or a missing reply. Reconcile the request before any retry."""


# Stage next to the destination. A truncated SSH stream must never claim a
# durable filename. Concurrent writers can only publish identical bytes.
_PUBLISH = r"""
set -eu
umask 077
mkdir -p -- "$1"
tmp=$(mktemp "$1/.upload.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp"
digest=$(sha256sum < "$tmp")
test "${digest%% *}" = "$3"
if ! ln -T -- "$tmp" "$2" 2>/dev/null; then
    test ! -L "$2"
    test -f "$2"
    cmp -s -- "$tmp" "$2"
fi
"""


def _absolute(value):
    path = PurePosixPath(value)
    if path.anchor != "/" or not path.name or ".." in path.parts or re.search(r"[\x00-\x1f]", str(path)):
        raise ValueError("Expected an absolute remote path")
    return path


class Queue:
    def __init__(self, config):
        self.ssh = config["ssh"]
        self.actor = config["actor"]
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", self.ssh):
            raise ValueError("Expected an SSH host alias")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]*", self.actor):
            raise ValueError("Expected an operator label")
        self.wrapper = str(_absolute(config["wrapper"]))
        self.bucket = _absolute(config["bucket"])

    def receipt_ref(self, name):
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name):
            raise ValueError("Expected a simple receipt filename")
        return str(self.bucket / name)

    def _remote(self, args, content=b""):
        command = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                   "-o", "ConnectTimeout=8", self.ssh, shlex.join(args)]
        try:
            return subprocess.run(command, input=content, capture_output=True, timeout=60)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise QueueError("SSH reply unavailable. Reconcile the original request.") from exc

    def _upload(self, file):
        path = Path(file)
        target = self.receipt_ref(path.name)
        content = path.read_bytes()
        digest = hashlib.sha256(content).hexdigest()
        result = self._remote(["sh", "-c", _PUBLISH, "publish", str(self.bucket), target, digest], content)
        if result.returncode:
            raise QueueError(f"Could not verify immutable upload of {path.name}")
        return target

    def _invoke(self, op, args):
        result = self._remote([self.wrapper, op, "--actor", self.actor, *args])
        try:
            reply = json.loads(result.stdout)
        except (ValueError, UnicodeError):
            reply = None
        if isinstance(reply, dict) and result.returncode != 255:
            if reply.get("ok") is False and result.returncode != 3:
                raise QueueError(f"{op}: {str(reply.get('message') or 'queue refused')[:500]}")
            if result.returncode == 0 and reply.get("ok") is True and isinstance(reply.get("data"), dict):
                return reply["data"]
        raise QueueError(f"{op}: unknown outcome. Reconcile the original request.")

    def jobs(self):
        data = self._invoke("list", [])
        jobs = data.get("jobs")
        if data.get("available") is False or not isinstance(jobs, list) or not all(isinstance(j, dict) for j in jobs):
            raise QueueError("Queue list unavailable")
        return jobs

    def call(self, op, job=None, file=None, start=None):
        if op not in {"show", "submit", "reserve", "cancel", "begin-operator", "finish-operator"}:
            raise ValueError("Unsupported queue operation")
        if (op == "submit") != (job is None) or (op in {"submit", "finish-operator"}) != (file is not None):
            raise ValueError(f"Invalid job or file for {op}")
        if (op == "reserve") != (start is not None):
            raise ValueError("Only reserve requires a start")
        args = []
        if job is not None:
            if not re.fullmatch(r"[a-f0-9-]{36}", job["id"]):
                raise ValueError("Invalid queue ID")
            args.extend(["--id", job["id"]])
            if op != "show":
                if type(job["revision"]) is not int or job["revision"] < 0:
                    raise ValueError("Invalid queue revision")
                args.extend(["--revision", str(job["revision"])])
        if start is not None:
            args.extend(["--start", start])
        if file is not None:
            args.extend(["--file", self._upload(file)])
        result = self._invoke(op, args)
        if not result.get("id") or (job is not None and result["id"] != job["id"]):
            raise QueueError(f"{op}: unexpected identity. Reconcile the original request.")
        return result
