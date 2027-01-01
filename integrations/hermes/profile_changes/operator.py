"""Operator CLI. Install exclusively outside the conversation mount."""
import argparse
import json
import os
from pathlib import Path
import pwd
import sys

from .review import MAX_WIRE, Store
from .runtime import Gateway, execute


def serve(store):
    # A single request per accepted private Unix connection. This interface
    # cannot review, decide, change its policy or inspect backup bytes.
    try:
        raw = sys.stdin.buffer.readline(MAX_WIRE + 1)
        if len(raw) > MAX_WIRE or not raw.endswith(b"\n"):
            raise ValueError
        result, queued = store.request(json.loads(raw))
    except Exception:
        print(json.dumps({"error": "Rejected. Check the original identity and operator review."}), flush=True)
        return
    try:
        print(json.dumps(result), flush=True)
    finally:
        if queued:
            execute(store, result["id"], Gateway(store.cfg))


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=Path)
    sub = parser.add_subparsers(dest="op", required=True)
    sub.add_parser("serve")
    sub.add_parser("show").add_argument("id")
    for action in ("approve", "deny"):
        cli = sub.add_parser(action)
        cli.add_argument("id")
        cli.add_argument("digest")
        cli.add_argument("--receipt", required=True, help="Outside-session owner decision reference")
        if action == "approve":
            cli.add_argument("--tests", type=Path, help="Independent test receipt for this exact candidate")
    args = parser.parse_args()
    store = Store(json.loads(args.config.read_bytes()))
    if args.op == "serve":
        serve(store)
        return
    reviewer = pwd.getpwuid(os.getuid()).pw_name
    if reviewer != store.cfg["reviewer"]:
        raise PermissionError("Not the configured operator")
    with store.lock():
        row = store.read(args.id)
        if args.op == "show":
            print(json.dumps(store.summary(row), indent=2))
            if row["state"] in ("pending", "approved"):
                print("Reason", json.dumps(row["proposal"]["reason"], ensure_ascii=False))
                print("Effect: restart the dedicated gateway after idle. Rollback restores this file only.")
                print(store.current(row)[4])
            return
        evidence = None
        if getattr(args, "tests", None):
            if args.tests.resolve().is_relative_to(Path(store.cfg["home"]).resolve()):
                raise ValueError("Test receipt must come from the independent operator")
            report = json.loads(args.tests.read_bytes())
            if (report.get("digest") != args.digest or report.get("passed") is not True or
                    report.get("isolated") is not True or not report.get("checks")):
                raise ValueError("Missing independent test results")
            evidence = report
        row = store.decide(args.id, args.digest, args.op, reviewer=reviewer,
                           receipt=args.receipt, tested=evidence is not None)
        if evidence:
            row["testEvidence"] = evidence
            store.save(row)
        print(json.dumps(store.summary(row)))


if __name__ == "__main__":
    main()
