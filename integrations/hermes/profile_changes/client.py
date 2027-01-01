#!/usr/bin/python3 -I
"""Conversation client. Consumes a proposed file as bytes without executing it."""
import argparse
import json
import os
from pathlib import Path
import socket
import sys

parser = argparse.ArgumentParser()
sub = parser.add_subparsers(dest="action", required=True)
for name in ("propose","apply","status"):
    command = sub.add_parser(name)
    command.add_argument("id", help="Stable UUIDv4 for the proposal")
    if name == "propose":
        command.add_argument("target")
        command.add_argument("--reason", required=True)
        group = command.add_mutually_exclusive_group(required=True)
        group.add_argument("--file", type=Path)
        group.add_argument("--turn-limit", type=int)
args = vars(parser.parse_args())
if args["action"] == "propose":
    file, limit = args.pop("file"), args.pop("turn_limit")
    if file:
        if not file.is_file() or file.stat().st_size > 128 * 1024:
            parser.error("A small UTF-8 candidate is required")
        args["change"] = file.read_bytes().decode()
    else:
        args["change"] = limit
try:
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(12)
        s.connect(os.environ["AGENTX_PROFILE_SOCKET"])
        s.sendall(json.dumps(args, ensure_ascii=False).encode() + b"\n")
        result = json.loads(s.makefile("rb").readline(8192))
    print(json.dumps(result))
    sys.exit(int("error" in result))
except (OSError, ValueError):
    sys.exit("No receipt. Check status with this same identity before proceeding.")
