"""Read-only Linux process identity for a runner's isolated installation."""
from pathlib import Path
import os


def process_cgroup(pid, proc_root='/proc'):
    """Kernel-recorded cgroup v2 path of a process, readable without ptrace rights."""
    for line in (Path(proc_root) / str(pid) / 'cgroup').read_text().splitlines():
        if line.startswith('0::'):
            return line[3:]
    raise RuntimeError(f'No unified control group for process {pid}')


def _within(group, launch_cgroups):
    return any(group == x or group.startswith(x.rstrip('/') + '/') for x in launch_cgroups)


def installation_processes(root, proc_root='/proc', launch_cgroups=None):
    """Find executable/path arguments under root, ignoring embedded shell code.

    An inspection failure for this user's process is uncertain, never proof of
    termination. Disappearing processes are normal. Other users are out of scope.

    Session managers and login daemons of this user are never inspectable, so
    the strict default cannot pass on an ordinary host. Pass launch_cgroups, the
    control groups the installation was launched in (see process_cgroup): an
    unreadable process outside them is not part of that launch and is judged by
    its arguments alone. Inside them it stays uncertain.
    """
    prefix = str(Path(root).resolve()) + '/'
    found = []
    for entry in Path(proc_root).iterdir():
        if not entry.name.isdecimal():
            continue
        try:
            if entry.stat().st_uid != os.getuid():
                continue
            try:
                executable = os.readlink(entry / 'exe')
            except PermissionError:
                if launch_cgroups is None or _within(process_cgroup(entry.name, proc_root), launch_cgroups):
                    raise
                executable = None
            arguments = (entry / 'cmdline').read_bytes().split(b'\0')
            paths = [x.decode(errors='surrogateescape') for x in arguments]
            if (executable or '').startswith(prefix) or any(x.startswith(prefix) for x in paths):
                found.append({'pid': int(entry.name), 'executable': executable})
        except (FileNotFoundError, ProcessLookupError):
            continue
    return sorted(found, key=lambda x: x['pid'])
