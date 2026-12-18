import unittest

from configure import render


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
