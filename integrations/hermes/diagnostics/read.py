#!/usr/bin/python3 -I
"""Read-only operator socket, launched by systemd per accepted connection.

The operator owns this executable, its configuration and every command path.
Clients select a predeclared read. No caller arguments reach a subprocess.
"""
import json
import os
from pathlib import Path
import re
import resource
import socket
import subprocess
import sys
import tempfile

LIMIT = 256 * 1024


def select_read(request, config):
    commands = config["reads"]
    # 'status' is a closed native action. Never forward client parameters.
    if request in (["status"], ["agentx-action", "status"]):
        return [config["action"], "status"]
    if request == ["systemctl", "--user", "status", config["unit"]]:
        return ["/usr/bin/systemctl", "--user", "--no-pager", "status", config["unit"]]
    if not request or request[0] != "docker":
        raise ValueError
    args = request[1:]
    if args[:1] == ["compose"]:
        args = args[1:]
        while args[:1] == ["-f"] and len(args) >= 2:
            args = args[2:]  # No client file is opened.
    if args in (["ps"], ["ps", "-a"], ["ps", "--format", "{{.Names}}"]):
        return ["/usr/bin/docker", *args, "--filter", "label=com.docker.compose.project=" + config["project"]]
    if len(args) < 2 or args[-1] not in commands:
        raise ValueError
    target = commands[args[-1]]
    if not re.fullmatch(r"[A-Za-z0-9][a-zA-Z0-9_.-]+", target):
        raise ValueError
    if args[:-1] == ["inspect"]:
        # Do not include the container environment or mount credentials.
        return ["/usr/bin/docker", "inspect", "--format", "{{json .State}}", target]
    if args[:-1] in (["logs"], ["logs", "--tail", "50"], ["logs", "--since", "5m"]):
        since = ["--since", "5m"] if "--since" in args else []
        return ["/usr/bin/docker", "logs", "--tail", "50", *since, target]
    raise ValueError


def serve(config):
    request = json.loads(sys.stdin.buffer.readline(2048))
    if not isinstance(request, list) or not all(isinstance(v, str) for v in request):
        raise ValueError
    cmd = select_read(request, config)
    with tempfile.TemporaryFile() as output:
        resource.setrlimit(resource.RLIMIT_FSIZE, (LIMIT, LIMIT))
        result = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                                timeout=12, cwd="/", env=os.environ.copy())
        output.seek(0)
        data = output.read(LIMIT)
        if len(data) >= LIMIT:
            raise ValueError
        sys.stdout.buffer.write(bytes([0 if result.returncode == 0 else 1]) + data)


def client(request):
    with socket.socket(socket.AF_UNIX) as pipe:
        pipe.settimeout(18)
        pipe.connect(os.environ["AGENTX_DIAGNOSTIC_SOCKET"])
        pipe.sendall(json.dumps(request).encode() + b"\n")
        pipe.shutdown(socket.SHUT_WR)
        data = pipe.makefile("rb").read(LIMIT + 1)
    if not data or len(data) > LIMIT:
        return 1
    sys.stdout.buffer.write(data[1:])
    return data[0]


if __name__ == "__main__":
    try:
        if sys.argv[1:2] == ["--serve"] and Path(sys.argv[0]).name == "read.py":
            serve(json.loads(Path(sys.argv[2]).read_text()))
        else:
            name = Path(sys.argv[0]).name
            sys.exit(client(([name] if name != "read.py" else []) + sys.argv[1:]))
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
        if sys.argv[1:2] == ["--serve"]:
            sys.stdout.buffer.write(b"\x01Read unavailable or refused.\n")
        sys.exit(1)
