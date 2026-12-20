"""Exercise the owner with disposable stores, synthetic grants and a fake issuer."""

import base64
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

import importlib.util

spec = importlib.util.spec_from_file_location("subscription_owner", Path(__file__).resolve().parents[1] / "subscription" / "owner.py")
owner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(owner)


class AuthError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__("private issuer message")


def token(expiry, account="fixture", member="member", client="codex"):
    claim = {"chatgpt_account_id": account, "chatgpt_user_id": member}
    data = {"client_id": client, "https://api.openai.com/auth": claim, "exp": expiry}
    return "header." + base64.urlsafe_b64encode(json.dumps(data).encode()).decode() + ".fixture"


class Native:
    """Minimal contract for the installed Hermes module. No network client."""
    CODEX_OAUTH_CLIENT_ID = "codex"
    AuthError = AuthError
    CODEX_RATE_LIMITED_CODE = "limited"

    def __init__(self, home):
        self.path = home / "auth.json"

    def _auth_file_path(self):
        return self.path

    @contextlib.contextmanager
    def _auth_store_lock(self, *, timeout_seconds, target_path):
        with target_path.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def _decode_jwt_claims(self, access):
        return json.loads(base64.urlsafe_b64decode(access.split(".")[1]))

    def _empty_auth_store(self):
        return {"providers": {}}

    def _store_provider_state(self, data, provider, state):
        data["providers"][provider] = state
        data["active_provider"] = provider

    def _save_auth_store(self, data, target_path):
        target_path.write_text(json.dumps(data))
        target_path.chmod(0o600)

    def _load_auth_store(self, path):
        return json.loads(path.read_text())

    def refresh_codex_oauth_pure(self, access_token, refresh_token, timeout_seconds):
        assert refresh_token == "old-refresh"
        with self.path.with_suffix(".count").open("a") as out:
            out.write("exchange\n")
        time.sleep(0.05)
        return {"access_token": token(int(time.time()) + 86400), "refresh_token": "new-refresh",
                "last_refresh": "fixture-time"}


class OwnerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.auth = Native(self.home)
        self.pin = hashlib.sha256(b"fixture").hexdigest()
        self.probe = Mock()
        self.source = self.home / "source.json"
        self.expiry = int(time.time()) + 120
        self.profile = {"type": "oauth", "provider": "openai", "accountId": "fixture",
                        "access": token(self.expiry), "refresh": "old-refresh", "email": "private"}
        self.write_source()

    def write_source(self):
        self.source.write_text(json.dumps({"profiles": {"id": self.profile}}))
        self.source.chmod(0o600)

    def run_owner(self, **kwargs):
        return owner.operate(self.auth, self.probe, self.home, self.pin, **kwargs)

    def state(self):
        return self.auth._load_auth_store(self.auth.path)["providers"][owner.PROVIDER]

    def test_import_is_one_time_and_status_never_rotates(self):
        before = self.source.read_bytes()
        result = self.run_owner(check_profile=self.source)
        self.assertFalse(self.auth.path.exists())
        self.assertEqual(result, self.run_owner(import_profile=self.source))
        self.assertEqual(result, self.run_owner(status=True))
        self.assertEqual(result, {"ready": True, "expiresAt": self.expiry, "refreshDue": True, "refreshed": False})
        self.assertNotIn("private", self.auth.path.read_text())
        self.assertEqual(self.source.read_bytes(), before)
        with self.assertRaisesRegex(owner.Refusal, "ALREADY_PROVISIONED"):
            self.run_owner(import_profile=self.source)
        self.probe.assert_not_called()

    def test_rejects_ambiguous_wrong_account_client_or_missing_expiry(self):
        for changes in ({"provider": "other"}, {"accountId": "other"}, {"refresh": ""},
                        {"access": token(self.expiry, account="other")}, {"access": token(None)},
                        {"access": token(self.expiry, client="other")}):
            with self.subTest(changes=list(changes)), patch.dict(self.profile, changes):
                self.write_source()
                with self.assertRaises(owner.Refusal):
                    self.run_owner(import_profile=self.source)
        self.source.write_text(json.dumps({"profiles": {"a": self.profile, "b": self.profile}}))
        with self.assertRaisesRegex(owner.Refusal, "AMBIGUOUS_PROFILE"):
            self.run_owner(import_profile=self.source)
        self.assertFalse(self.auth.path.exists())

    def test_no_ambient_credentials_pool_or_global_store(self):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "ambient"}), self.assertRaises(FileNotFoundError):
            self.run_owner()
        self.run_owner(import_profile=self.source)
        store = self.auth._load_auth_store(self.auth.path)
        store["credential_pool"] = {owner.PROVIDER: [{"access_token": "ambient"}]}
        self.auth._save_auth_store(store, self.auth.path)
        with self.assertRaises(owner.Refusal):
            self.run_owner()
        self.auth.path.unlink()
        self.auth.path.symlink_to(self.source)
        with self.assertRaises(owner.Refusal):
            self.run_owner()

    def test_automatic_refresh_persists_rotation_and_returns_only_access(self):
        self.run_owner(import_profile=self.source)
        info = self.run_owner(refresh_if_needed=True)
        self.assertTrue(info["refreshed"])
        self.assertFalse(info["refreshDue"])
        self.assertNotIn("refresh_token", info)
        self.assertEqual(self.state()["tokens"]["refresh_token"], "new-refresh")
        self.assertEqual(self.run_owner(), {"accessToken": token(info["expiresAt"]), "accountId": "fixture"})
        self.assertFalse(self.run_owner(refresh_if_needed=True)["refreshed"])
        self.probe.assert_called_once()

    def test_manual_renewal_compare_and_swap(self):
        expected = int(time.time()) + 8000
        self.profile["access"] = token(expected)
        self.write_source()
        self.run_owner(import_profile=self.source)
        self.assertTrue(self.run_owner(renew_expiring_at=expected)["refreshed"])
        with self.assertRaisesRegex(owner.Refusal, "STALE_RENEWAL"):
            self.run_owner(renew_expiring_at=expected)

    def test_unwritable_store_refuses_before_exchange(self):
        self.run_owner(import_profile=self.source)
        self.probe.side_effect = OSError()
        with self.assertRaises(OSError):
            self.run_owner()
        self.assertNotIn("agentx_refresh_pending", self.state())
        self.assertFalse(self.home.joinpath("auth.count").exists())

    def test_uncertain_exchange_blocks_both_consumers(self):
        self.run_owner(import_profile=self.source)
        with patch.object(self.auth, "refresh_codex_oauth_pure", side_effect=TimeoutError()) as send:
            with self.assertRaises(TimeoutError):
                self.run_owner()
            for opts in ({}, {"refresh_if_needed": True}, {"status": True}):
                with self.assertRaisesRegex(owner.Refusal, "REFRESH_UNCONFIRMED"):
                    self.run_owner(**opts)
            send.assert_called_once()

    def test_only_native_rate_limit_allows_a_later_attempt(self):
        self.run_owner(import_profile=self.source)
        effects = [AuthError("limited"), AuthError("invalid_grant")]
        with patch.object(self.auth, "refresh_codex_oauth_pure", side_effect=effects) as send:
            with self.assertRaisesRegex(owner.Refusal, "RATE_LIMITED"):
                self.run_owner()
            for _ in range(2):
                with self.assertRaisesRegex(owner.Refusal, "REFRESH_UNCONFIRMED"):
                    self.run_owner()
            self.assertEqual(send.call_count, 2)

    def test_member_mismatch_after_refresh_never_activates_a_different_identity(self):
        self.run_owner(import_profile=self.source)
        wrong = {"access_token": token(self.expiry + 8600, member="wrong"), "refresh_token": "wrong"}
        with patch.object(self.auth, "refresh_codex_oauth_pure", return_value=wrong):
            with self.assertRaisesRegex(owner.Refusal, "ACCOUNT_MISMATCH"):
                self.run_owner()
        with self.assertRaisesRegex(owner.Refusal, "REFRESH_UNCONFIRMED"):
            self.run_owner()

    def test_lost_persistence_confirmation_does_not_repeat_exchange(self):
        self.run_owner(import_profile=self.source)
        actual_save = self.auth._save_auth_store

        def write_pending_only(data, target_path):
            if "agentx_refresh_pending" in data["providers"][owner.PROVIDER]:
                actual_save(data, target_path)

        with patch.object(self.auth, "_save_auth_store", side_effect=write_pending_only):
            with self.assertRaisesRegex(owner.Refusal, "STORE_NOT_CONFIRMED"):
                self.run_owner()
        with self.assertRaisesRegex(owner.Refusal, "REFRESH_UNCONFIRMED"):
            self.run_owner()

    def test_cli_import_via_pipe_and_two_simultaneous_processes(self):
        harness = """
import sys, types
from pathlib import Path
sys.path.insert(0,sys.argv.pop(1))
from test_subscription_owner import Native, owner
sys.modules['hermes_cli'] = types.SimpleNamespace(auth=Native(Path(sys.argv[2])))
sys.modules['utils.files'] = types.SimpleNamespace(probe_atomic_write=lambda *a:None)
sys.exit(owner.main())
"""
        argv = [sys.executable, "-IB", "-c", harness, str(Path(__file__).resolve().parent),
                "--home", str(self.home), "--account-sha256", self.pin]
        initial = subprocess.run([*argv, "--import-profile", "-"], input=self.source.read_bytes(),
                                 capture_output=True, check=True)
        self.assertTrue(json.loads(initial.stdout)["refreshDue"])
        self.assertNotIn(b"old-refresh", initial.stdout + initial.stderr)
        with (self.home / "redirect.txt").open("wb") as output:
            denied = subprocess.run(argv, stdout=output, stderr=subprocess.PIPE)
            self.assertNotEqual(denied.returncode, 0)
            self.assertNotIn(b"old-refresh", denied.stderr)
            self.assertEqual(output.tell(), 0)
        peers = [subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE) for _ in range(2)]
        responses = [proc.communicate(timeout=10) for proc in peers]
        self.assertEqual(responses[0], responses[1])
        reply, errors = responses[0]
        self.assertEqual(errors, b"")
        self.assertEqual(set(json.loads(reply)), {"accessToken", "accountId"})
        self.assertNotIn(b"refresh", reply)
        self.assertEqual(self.home.joinpath("auth.count").read_text().splitlines(), ["exchange"])
        self.assertEqual(self.state()["tokens"]["refresh_token"], "new-refresh")


if __name__ == "__main__":
    unittest.main()
