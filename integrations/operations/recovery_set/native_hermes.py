"""One pinned Hermes file operation, running without host services or a network."""
import os
from pathlib import Path
import socket
import sys
from types import SimpleNamespace


def main():
    os.umask(0o077)
    operation, archive = sys.argv[1:]
    home = Path(os.environ['HERMES_HOME'])
    if ({name for _, name in socket.if_nameindex()} != {'lo'} or os.geteuid() == 0
            or not home.is_absolute() or home.resolve() != home
            or any(Path(p).exists() for p in ('/run/docker.sock', '/run/dbus/system_bus_socket'))):
        raise RuntimeError('Expected a private network and file namespace')
    sys.path.insert(0, '/opt/hermes/workspace')
    from hermes_cli import backup
    if backup.get_hermes_home() != home:
        raise RuntimeError('Unexpected native profile')
    if operation == 'backup':
        if backup.get_default_hermes_root() != home:
            raise RuntimeError('Expected a root Hermes home')
        return 0 if backup.run_backup(SimpleNamespace(output=archive, keep=0)) else 1
    if operation != 'import' or any(home.iterdir()):
        raise RuntimeError('Import requires an empty scratch directory')
    # Import is allowed to restore files only. Never install or revive a gateway,
    # even if an archived profile has delivery credentials or enabled routines.
    if not callable(backup._revive_gateway_after_import):
        raise RuntimeError('Unknown Hermes import contract')
    backup._revive_gateway_after_import = lambda *_: None
    return backup.run_import(SimpleNamespace(zipfile=archive, force=True)) or 0


if __name__ == '__main__':
    raise SystemExit(main())
