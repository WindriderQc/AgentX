import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("diagnostics", Path(__file__).resolve().parents[1] / "diagnostics/read.py")
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)
CONFIG = dict(action="/opt/operator/action", project="fixture", unit="chat.service", reads={"core": "fixture-core-1"})


class Reads(unittest.TestCase):
    def test_status_and_bounded_reads(self):
        self.assertEqual(reader.select_read(["status"], CONFIG), [CONFIG["action"], "status"])
        args = reader.select_read("docker compose -f forbidden logs --tail 50 core".split(), CONFIG)
        self.assertEqual(args, ["/usr/bin/docker", "logs", "--tail", "50", "fixture-core-1"])
        self.assertIn("{{json .State}}", reader.select_read(["docker", "inspect", "core"], CONFIG))
        self.assertIn("--filter", reader.select_read(["docker", "ps"], CONFIG))
        self.assertIn("--no-pager", reader.select_read("systemctl --user status chat.service".split(), CONFIG))

    def test_reject_mutations_foreign_services_and_arbitrary_arguments(self):
        for cmd in ("docker compose restart core", "docker exec core id", "docker inspect private",
                    "docker logs --follow core", "docker logs --tail all core", "agentx-action deploy",
                    "systemctl --user stop chat.service", "docker inspect --format foo core"):
            with self.assertRaises(ValueError, msg=cmd):
                reader.select_read(cmd.split(), CONFIG)
