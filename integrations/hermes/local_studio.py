"""Optional Linux network boundary for trusted local-only studio consultations.

The worker retains its lock, cache and subprocess timeout. Only the Hermes
subprocess gets a fresh loopback. A short-lived private Unix socket bridges a
single fixed Core port. No public listener, DNS, provider keys or proxy URL.
This guards IP routing, not arbitrary host code or local IPC.
"""
import contextlib
import os
from pathlib import Path
import select
import socket
import socketserver
import sys
import tempfile
import threading


def check_profile(home, port):
    import yaml
    try:
        config = yaml.safe_load((home / "config.yaml").read_text())
        primary = config["model"]
        vision = config["auxiliary"]["vision"]
        if (config.get("fallback_providers") != [] or config.get("fallback_model")
                or vision.get("fallback_chain") != []):
            raise ValueError
        for role, field in [(primary, "default"), (vision, "model")]:
            if (role.get("provider") != "custom" or role.get(field) != "agentx-primary"
                    or role.get("base_url") != f"http://127.0.0.1:{port}/api/llm/v1"):
                raise ValueError
    except (OSError, KeyError, AttributeError, TypeError, ValueError, yaml.YAMLError):
        raise ValueError("Local studio requires the pinned Core profile without fallbacks") from None


class Bridge(socketserver.BaseRequestHandler):
    def handle(self):
        # Each connection carries a bidirectional stream, including SSE.
        with socket.socket(self.server.family_out, socket.SOCK_STREAM) as other:
            other.settimeout(5)
            other.connect(self.server.target)
            other.settimeout(155)
            self.request.settimeout(155)
            links = {self.request: other, other: self.request}
            while links:
                ready, _, _ = select.select(list(links), [], [], 155)
                if not ready:
                    return
                for source in ready:
                    block = source.recv(65536)
                    if block:
                        links[source].sendall(block)
                    else:
                        links.pop(source).shutdown(socket.SHUT_WR)


class Relay(socketserver.ThreadingMixIn, socketserver.TCPServer):
    daemon_threads = True

    def __init__(self, address, target):
        self.target = target
        self.address_family = socket.AF_UNIX if isinstance(address, str) else socket.AF_INET
        self.family_out = socket.AF_INET if self.address_family == socket.AF_UNIX else socket.AF_UNIX
        super().__init__(address, Bridge)

    def handle_error(self, request, client_address):
        # The caller sees a closed connection. Keep private payloads out of stderr.
        pass


@contextlib.contextmanager
def local_command(command, home, port):
    if port is None:
        yield command
        return
    if not port.isdecimal() or not 1 <= int(port) <= 65535:
        raise ValueError("Invalid local studio port")
    check_profile(home, int(port))
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="studio-") as directory:
        path = directory + "/core"
        with Relay(path, ("127.0.0.1", int(port))) as relay:
            thread = threading.Thread(target=relay.serve_forever, args=(0.05,), daemon=True)
            thread.start()
            try:
                yield ["/usr/bin/bwrap", "--die-with-parent", "--unshare-net", "--unshare-pid",
                       "--bind", "/", "/", "--proc", "/proc", "--dev", "/dev",
                       sys.executable, "-IB", str(Path(__file__).resolve()), path, port, *command]
            finally:
                relay.shutdown()
                thread.join()


def inside():
    import subprocess
    path, port, *command = sys.argv[1:]
    with Relay(("127.0.0.1", int(port)), path) as relay:
        threading.Thread(target=relay.serve_forever, daemon=True).start()
        env = {k: v for k, v in os.environ.items()
               if k.lower() not in {"http_proxy", "https_proxy", "all_proxy", "openrouter_api_key"}}
        return subprocess.call(command, env=env)


if __name__ == "__main__":
    sys.exit(inside())
