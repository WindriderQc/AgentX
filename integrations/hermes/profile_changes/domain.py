"""Start a gateway in a Landlock domain separate from same-UID operators.

Use *in addition* to a restricted mount namespace. A separate domain makes
procfs ptrace checks distinguish the chat process tree from its supervisor.
No new file permissions are granted. See the Linux Landlock userspace API.
"""
import ctypes
import os
import platform
import sys


def separate():
    if sys.platform != "linux" or platform.machine() not in ("x86_64", "aarch64") or ctypes.sizeof(ctypes.c_void_p) != 8:
        raise RuntimeError("Unsupported Landlock syscall ABI")
    libc = ctypes.CDLL(None, use_errno=True)
    # These two Linux 64-bit ABIs use the same Landlock syscall numbers.
    create_ruleset, add_rule, restrict_self = 444, 445, 446
    make_char = 1 << 6
    # ABI v2 or later. Keep cross-directory renames available in the
    # workspace, which a default domain would unintentionally prohibit.
    refer = 1 << 13
    ruleset = ctypes.c_uint64(make_char | refer)
    if libc.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
        raise OSError(ctypes.get_errno(), "no_new_privs failed")
    fd = libc.syscall(create_ruleset, ctypes.byref(ruleset), ctypes.sizeof(ruleset), 0)
    if fd < 0:
        raise OSError(ctypes.get_errno(), "Landlock unavailable")
    try:
        class PathBeneath(ctypes.Structure):
            _pack_ = 1
            _fields_ = [("allowed_access", ctypes.c_uint64), ("parent_fd", ctypes.c_int32)]
        root = os.open("/", os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            rule = PathBeneath(refer, root)
            if libc.syscall(add_rule, fd, 1, ctypes.byref(rule), 0) != 0:
                raise OSError(ctypes.get_errno(), "Landlock REFER rule failed")
        finally:
            os.close(root)
        if libc.syscall(restrict_self, fd, 0) != 0:
            raise OSError(ctypes.get_errno(), "Landlock domain failed")
    finally:
        os.close(fd)


if __name__ == "__main__":
    if len(sys.argv) < 2 or not os.path.isabs(sys.argv[1]):
        sys.exit("Expected absolute command path")
    separate()
    os.execv(sys.argv[1], sys.argv[1:])
