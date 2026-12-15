"""Read the native APT cache and the visible dpkg log. Never refresh or apply."""
import argparse
from pathlib import Path

from host_jobs.store import exact_request, load, now, save


LOG_BYTES = 2 * 1024 * 1024


def installed_upgrades(log_path, installed):
    """Only a matching installed-version record can confirm a logged upgrade."""
    with log_path.open("rb") as stream:
        size = stream.seek(0, 2)
        stream.seek(max(0, size - LOG_BYTES))
        if size > LOG_BYTES:
            stream.readline(LOG_BYTES)
        lines = stream.read(LOG_BYTES).decode("utf-8", errors="replace").splitlines()
    pending, confirmed = {}, {}
    for line in lines:
        fields = line.split()
        if len(fields) != 6:
            continue
        day, clock, action, subject, first, last = fields
        if action == "upgrade":
            pending[subject] = (first, last)
        elif action == "status" and subject == "installed":
            change = pending.pop(first, None)
            if change and change[1] == last and installed.get(first) == last:
                confirmed[first] = {"from": change[0], "installed": last, "localTime": day + " " + clock}
    return confirmed, size > LOG_BYTES


def read_packages():
    import apt
    import apt_pkg
    cache = apt.Cache(memonly=True)
    installed, pending, held = {}, [], []
    for package in cache:
        if not package.installed:
            continue
        name = package.name.split(":", 1)[0] + ":" + package.installed.architecture
        installed[name] = package.installed.version
        if package.is_upgradable:
            pending.append(name)
        if package._pkg.selected_state == apt_pkg.SELSTATE_HOLD:
            held.append(name)
    return installed, pending, held


def observation(root, read_cache):
    # Recheck the package state that underlies both reads before accepting them.
    def identity(path):
        stamp = path.stat()
        return stamp.st_dev, stamp.st_ino, stamp.st_size, stamp.st_mtime_ns

    def optional_identity(path):
        try:
            return identity(path)
        except (FileNotFoundError, PermissionError):
            return None

    status = root / "var/lib/dpkg/status"
    indexes = root / "var/lib/apt/lists"
    marker = root / "var/lib/apt/periodic/update-success-stamp"
    before = identity(status), optional_identity(indexes), optional_identity(marker)
    installed, pending, held = read_cache()
    result = {"observedAt": now(), "pending": pending, "held": held}
    try:
        upgrades, truncated = installed_upgrades(root / "var/log/dpkg.log", installed)
        result.update(installedUpgrades=upgrades, logTailOnly=truncated)
    except (FileNotFoundError, PermissionError):
        pass
    if before[2] is not None:
        result["indexUpdatedAtSeconds"] = before[2][-1] // 1_000_000_000
    try:
        (root / "run/reboot-required").stat()
        result["rebootMarker"] = True
    except FileNotFoundError:
        result["rebootMarker"] = False
    except PermissionError:
        pass
    if (identity(status), optional_identity(indexes), optional_identity(marker)) != before:
        raise RuntimeError("Package or index inputs changed during observation.")
    return result


def run(receipt, request):
    exact_request(request)
    existing = load(receipt)
    if existing is not None:
        if existing.get("requestId") != request or existing.get("contract") != "agentx.apt-observation/v1":
            raise ValueError("Conflicting observation receipt.")
        return
    result = observation(Path("/"), read_packages)
    save(receipt, {"contract": "agentx.apt-observation/v1", "requestId": request, **result})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--request", required=True)
    args = parser.parse_args()
    run(args.receipt, args.request)
