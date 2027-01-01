import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from local_studio import check_profile, local_command


class LocalStudio(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.core = socket.socket()
        self.addCleanup(self.core.close)
        self.core.bind(("127.0.0.1", 0))
        self.core.listen()
        self.core.settimeout(6)
        self.port = self.core.getsockname()[1]
        route = dict(provider="custom", base_url=f"http://127.0.0.1:{self.port}/api/llm/v1")
        self.cfg = dict(model=dict(route, default="agentx-primary"), fallback_providers=[],
                        auxiliary=dict(vision=dict(route, model="agentx-primary", fallback_chain=[])))
        self.config = self.home / "config.yaml"
        self.config.write_text(json.dumps(self.cfg))

    def test_invalid_primary_aux_and_fallback_refused_before_launch(self):
        for settings, key, value in [
            (self.cfg["model"], "base_url", "http://example.invalid"),
            (self.cfg["auxiliary"]["vision"], "fallback_chain", [{"provider": "other"}]),
            (self.cfg, "fallback_providers", [{"provider": "other"}]),
            (self.cfg["model"], "default", "unpinned"),
        ]:
            old = settings[key]
            settings[key] = value
            self.config.write_text(json.dumps(self.cfg))
            with self.assertRaises(ValueError):
                check_profile(self.home, self.port)
            settings[key] = old

    @unittest.skipUnless(os.environ.get("TEST_STUDIO_NETNS") == "1", "requires Linux network namespaces")
    def test_only_core_reachable_even_after_failure(self):
        other = socket.socket()
        self.addCleanup(other.close)
        other.bind(("127.0.0.1", 0))
        other.listen()
        other.settimeout(.1)
        received = []

        def serve():
            conn, _ = self.core.accept()
            with conn:
                received.append(conn.recv(200))
                conn.sendall(b"503")

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        code = """
import socket,sys
with socket.create_connection(('127.0.0.1', int(sys.argv[1])),timeout=4) as s:
 s.sendall(b'private fixture')
 assert s.recv(3)==b'503'
for host in ['127.0.0.1', '192.0.2.1']:
 try: socket.create_connection((host,int(sys.argv[2])),timeout=.5)
 except OSError: continue
 raise AssertionError('unexpected route')
"""
        args = [sys.executable, "-I", "-c", code, str(self.port), str(other.getsockname()[1])]
        with local_command(args, self.home, str(self.port)) as command:
            subprocess.run(command, check=True, timeout=8)
        thread.join(6)
        self.assertEqual(received, [b"private fixture"])
        with self.assertRaises(socket.timeout):
            other.accept()
