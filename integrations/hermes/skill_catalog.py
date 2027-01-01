"""Compare installed Hermes skills against a release without seeding or deleting anything."""
import argparse
import hashlib
import json
from pathlib import Path


def index(root):
    result = {}
    for path in sorted(root.rglob("SKILL.md")):
        if any(part.startswith(".") for part in path.relative_to(root).parts):
            continue
        if path.is_symlink() or not path.is_file():
            raise ValueError("Inspect linked skill separately")
        result.setdefault(path.parent.name, []).append(path)
    return result


def fingerprint(path):
    files = {}
    for child in sorted(path.parent.rglob("*")):
        if child.is_symlink():
            raise ValueError("Inspect linked assets separately")
        if child.is_file() and "__pycache__" not in child.parts and child.suffix != ".pyc":
            files[str(child.relative_to(path.parent))] = hashlib.sha256(child.read_bytes()).hexdigest()
    return hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()


def catalog(active, bundled, optional):
    if not active.is_dir() or not bundled.is_dir():
        raise ValueError("Missing active or bundled skills")
    shipped, extra = index(bundled), index(optional)
    manifest = active / ".bundled_manifest"
    seeded = {line.partition(":")[0].strip() for line in
              (manifest.read_text(encoding="utf-8-sig").splitlines() if manifest.exists() else [])}
    rows = []
    for name, installed in sorted(index(active).items()):
        for path in installed:
            origins = shipped.get(name, extra.get(name, []))
            source = "bundled" if name in shipped else "optional" if name in extra else "former" if name in seeded else "local"
            actual = fingerprint(path)
            original = fingerprint(origins[0]) if len(origins) == 1 else None
            rows.append(dict(path=str(path.relative_to(active)), source=source,
                             duplicate=len(installed) > 1 or len(origins) > 1,
                             installed=actual, upstream=original,
                             modified=actual != original if original else None))
    return rows


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for item in ("active", "bundled", "optional"):
        parser.add_argument(item, type=Path)
    args = parser.parse_args()
    print(json.dumps(catalog(**vars(args)), indent=2))
