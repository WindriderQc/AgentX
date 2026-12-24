import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import yaml

from configure import main, render


class Render(unittest.TestCase):
    def setUp(self):
        self.template = {"model": {"provider": "openai-codex", "default": "agentx-primary",
                                   "base_url": "http://127.0.0.1:8090"}, "fallback_providers": []}
        self.routes = {"main": {"provider": "openai", "id": "example", "context": 8192},
                       "backup": {"provider": "openrouter", "id": "org/test:free"}}
        self.key = "a" * 48

    def test_only_local_key(self):
        config, auth = render(self.template, self.routes, self.key)
        self.assertNotIn(self.key, str(config))
        self.assertEqual(config["model"]["default"], "example")
        self.assertEqual(config["model"]["context_length"], 8192)
        self.assertEqual(config["fallback_providers"], [{"provider": "openrouter",
                         "model": "org/test:free", "base_url": config["model"]["base_url"], "key_env": "RELAY_KEY"}])
        row, = auth["credential_pool"]["openai-codex"]
        self.assertEqual(row["access_token"], self.key)
        self.assertNotIn("refresh_token", row)

    def test_same_subscription_backup(self):
        self.routes["backup"] = {"provider": "openai", "id": "second", "endpoint": "https://chatgpt.com/backend-api/codex"}
        config, _ = render(self.template, self.routes, self.key)
        entry, = config["fallback_providers"]
        self.assertEqual(entry["provider"], "openai-codex")
        self.assertEqual(entry["model"], "second")
        self.assertEqual(entry["base_url"], config["model"]["base_url"])
        self.assertEqual(entry["key_env"], "RELAY_KEY")

    def test_hermes_owner_keeps_review_and_does_not_replace_oauth(self):
        self.routes["backup"] = {"provider": "openai", "id": "second",
                                 "endpoint": "https://chatgpt.com/backend-api/codex"}
        review = {"review": {"tools": {"include": ["codex_review"]}}}
        self.template["mcp_servers"] = review
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            owner = str(home / "owner.json")
            (home / "config.yaml.template").write_text(yaml.safe_dump(self.template))
            with (patch.dict(os.environ, RELAY_KEY=self.key),
                  patch("sys.argv", ["configure.py", directory, "--hermes", owner]),
                  patch("subprocess.check_output", return_value=json.dumps(self.routes)) as describe):
                main()
                self.assertEqual(describe.call_args.args[0][2:], ["--hermes", owner, "--describe"])
                config = yaml.safe_load((home / "config.yaml").read_text())
                self.assertEqual(config["mcp_servers"], review)
                self.assertEqual(config["fallback_providers"][0]["model"], "second")
                auth = home / "auth.json"
                self.assertNotIn("refresh_token", auth.read_text())
                unrelated = '{"providers":{"openai-codex":{"refresh_token":"private"}}}'
                auth.write_text(unrelated)
                with self.assertRaisesRegex(ValueError, "unrelated"):
                    main()
                self.assertEqual(auth.read_text(), unrelated)

    def test_no_foreign_origin(self):
        self.template["model"]["base_url"] = "https://example.invalid"
        with self.assertRaises(ValueError):
            render(self.template, self.routes, self.key)

    def test_no_paid_route(self):
        self.routes["backup"]["id"] = "org/test"
        with self.assertRaises(ValueError):
            render(self.template, self.routes, self.key)

    def test_no_implicit_backup(self):
        self.routes["backup"] = None
        config, _ = render(self.template, self.routes, self.key)
        self.assertEqual(config["fallback_providers"], [])
