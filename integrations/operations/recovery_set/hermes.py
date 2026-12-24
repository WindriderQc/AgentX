"""Keep the native backup authoritative when a gateway heartbeat races capture."""
import os
from pathlib import Path
import re
import zipfile

from .common import run
from .hermes_profiles import sandbox


def _lost_heartbeat(log, home):
    # Only the explicit, terminal, single-file ENOENT diagnostic qualifies.
    # A timeout, a second missing file, or an unfamiliar CLI is a hard failure.
    lines = log.read_text(errors="replace").splitlines()
    header = "Archive kept, but 1 file(s) could not be added:"
    if len(lines) < 2 or lines[-2].strip() != header:
        return False
    name, _, reason = lines[-1].strip().partition(": ")
    return bool(re.fullmatch(r"\.gateway_state_[a-z0-9_]{8}\.tmp", name)
                and reason == f"[Errno 2] No such file or directory: '{Path(home) / name}'")


def create_backup(runtime, work, artifacts, pinned=None):
    """Retry only a confirmed local failure, within the original admitted capture."""
    label = runtime['id']
    output = artifacts / (label + '.zip')
    if pinned:
        command, env = sandbox(pinned, 'backup', runtime['home'], output), {}
    else:
        command = runtime['command'] + ['backup', '--output', str(output), '--keep', '0']
        env = dict(os.environ, HERMES_HOME=runtime['home'])
    log = work / (label + '.log')
    try:
        run(command, log, env=env)
    except RuntimeError:
        if (not output.is_file() or output.is_symlink() or not log.is_file()
                or not _lost_heartbeat(log, runtime['home'])):
            raise
        # Do not mix bytes from the rejected ZIP into the new generation.
        # Only the failed capture's own file is removed. Keep both diagnostics.
        output.unlink()
        run(command, work / (label + '-retry.log'), env=env)
    with zipfile.ZipFile(output) as archive:
        if archive.testzip():
            raise RuntimeError('Hermes native archive failed its CRC check')
