"""Local, read-only inventory. Keep manifests and results in the private instance."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys


def snapshot(spec):
    output = {}
    for name, target in spec.items():
        kind, path = target["kind"], Path(target["path"]).expanduser()
        if not path.is_absolute() or not path.exists():
            raise ValueError(f"Missing absolute target for {name}")
        entry = {"kind": kind, "location": str(path.resolve())}
        if kind == "git":
            def git(*args):
                return subprocess.check_output(["git", "--no-optional-locks", "-C", str(path), *args],
                                               text=True, timeout=15).strip()
            entry.update(revision=git("rev-parse", "HEAD"),
                         dirty=bool(git("status", "--porcelain", "--untracked-files=normal")))
        elif kind == "packages":
            entry["distributions"] = sorted(p.parent.name for p in path.glob("lib/python*/site-packages/*.dist-info/METADATA"))
            if not entry["distributions"]:
                raise ValueError(f"Missing distributions for {name}")
        elif kind in {"tree", "file"}:
            files = [path] if kind == "file" else sorted(p for p in path.rglob("*")
                if p.is_file() and p.suffix in {".md", ".py", ".mjs", ".yaml", ".yml", ".cjs", ".socket", ".service"})
            if not files:
                raise ValueError(f"No matching files for {name}")
            entry["sha256"] = {}
            for p in files:
                if kind == "tree" and not p.resolve().is_relative_to(path.resolve()):
                    raise ValueError(f"External symlink in {name}")
                if not p.is_file() or p.stat().st_size > 16 * 1024 * 1024:
                    raise ValueError(f"Invalid input for {name}")
                key = p.name if kind == "file" else p.relative_to(path).as_posix()
                entry["sha256"][key] = hashlib.sha256(p.read_bytes()).hexdigest()
        else:
            raise ValueError("Unknown inventory kind")
        output[name] = entry
    return output


def changed(reference, observed):
    return sorted(k for k in set(reference) | set(observed) if reference.get(k) != observed.get(k))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("spec", help="Manifest file or inline JSON object of nonsecret paths")
    parser.add_argument("--check", type=Path)
    args = parser.parse_args()
    source = args.spec if args.spec.lstrip().startswith("{") else Path(args.spec).read_text()
    current = snapshot(json.loads(source))
    if args.check:
        drift = changed(json.loads(args.check.read_text()), current)
        print(json.dumps({"changed": drift}))
        return int(bool(drift))
    print(json.dumps(current, sort_keys=True, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
