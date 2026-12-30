import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("owner_memory_turn", Path(__file__).resolve().parents[1] / "owner-memory-turn" / "__init__.py")
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)

CORE = "http://127.0.0.1:3180"
TARGET = CORE + "/api/llm/v1"
LOCAL = {"provider": "custom", "base_url": TARGET, "model": "agentx-primary", "api_mode": "chat_completions"}
MODEL = {"provider": "custom", "base_url": TARGET, "default": "agentx-primary"}


class Hooks:
    def __init__(self, allow_tui=False, allow_telegram_dm=False):
        self.entries = {}
        self.settings = {"allow_tui": allow_tui, "allow_telegram_dm": allow_telegram_dm}

    def get_config(self, key, default=None):
        return self.settings.get(key, default)

    def register_hook(self, name, handler):
        self.entries[name] = handler

    register_middleware = register_hook


class OwnerMemoryTurnTest(unittest.TestCase):
    def setUp(self):
        self.queries = []
        self.context = "Current note: new refractor."
        self.protected = True
        self.id = {"session_id": "owner-session", "turn_id": "one"}
        self.request = {"model": "agentx-primary", "messages": [
            {"role": "system", "content": "native persona"}, {"role": "user", "content": "question"}]}
        self.configure()

    def configure(self, *, allow_tui=False, allow_telegram_dm=False, confirmation=None, **settings):
        registry = Hooks(allow_tui, allow_telegram_dm)
        registry.settings["telegram_host_confirmation"] = confirmation
        plugin.register(registry, self.read, {"mcp_servers": {"agentx-owner": {"url": CORE + "/api/consumers/nestor/v1/mcp"}},
                                              "model": MODEL, **settings})
        self.hooks = registry.entries

    def read(self, query):
        self.queries.append(query)
        return {"authority": "agentx.core", "schema": plugin.SCHEMA, "operation": "turn-context",
                "policy": "Core owns current memory.", "context": self.context, "protectRecall": self.protected}

    def prepare(self, platform="api_server", **kwargs):
        self.hooks["pre_llm_call"](platform=platform, user_message="Which telescope do I use?", **{**self.id, **kwargs})

    def apply(self, **kwargs):
        return self.hooks["llm_request"](self.request, **{**self.id, **LOCAL, **kwargs})

    def tool(self, name="personal_memory", args=None, **kwargs):
        return self.hooks["pre_tool_call"](tool_name=name, args=args or {}, **{**self.id, **kwargs})

    def test_local_current_memory_is_ephemeral_and_refreshed_per_turn(self):
        self.prepare()
        before = self.apply()["request"]
        self.assertIn("new refractor", before["messages"][0]["content"])
        self.assertEqual(before["messages"][1:], self.request["messages"][1:])
        self.assertEqual(self.request["messages"][0]["content"], "native persona")
        self.assertIsNone(self.tool(args={"action": "search"}))
        self.assertEqual(self.tool("session_search")["message"], plugin.HISTORY_BLOCKED)
        self.apply()
        self.assertEqual(len(self.queries), 1)
        self.context = "Current notes: []"
        self.prepare(turn_id="two")
        after = self.apply(turn_id="two")["request"]
        self.assertIn("Current notes: []", after["messages"][0]["content"])
        self.assertNotIn("new refractor", after["messages"][0]["content"])
        self.assertEqual(len(self.queries), 2)

    def test_cloud_and_mixed_profiles_never_read_core_even_on_local_fallback(self):
        for settings in [{"model": {"provider": "openai-codex"}}, {"model": {}},
                         {"fallback_providers": [{"provider": "remote"}]}, {"fallback_model": "remote"},
                         {"model": {**MODEL, "base_url": TARGET + "?next=remote"}}]:
            with self.subTest(settings=settings):
                self.configure(**settings)
                self.prepare()
                self.assertIsNone(self.apply())
                self.assertIsNone(self.hooks["llm_request"]({"instructions": "persona", "input": []}, api_mode="codex_responses", **self.id))
                for name in ["session_search", "mcp_agentx_core_memory_search", "mcp__agentx_owner__source_read"]:
                    self.assertEqual(self.tool(name)["message"], plugin.LOCAL_ONLY)
                self.assertEqual(self.tool("tool_call", {"id": "openclaw:core:personal_memory"})["message"], plugin.LOCAL_ONLY)
                self.assertIsNone(self.tool("weather"))
        self.assertEqual(self.queries, [])

    def test_owner_mcp_namespace_is_closed_without_local_binding_including_new_tools(self):
        self.prepare()
        self.apply(provider="external")
        for name in ("mcp_agentx_owner_personal_identifier", "mcp__agentx_owner__team_brief",
                     "mcp_agentx_core_future_source", "mcp:owner:personal_task_dossier"):
            with self.subTest(name=name):
                self.assertEqual(self.tool(name)["message"], plugin.LOCAL_ONLY)
                self.assertEqual(self.tool("tool_call", {"id": name})["message"], plugin.LOCAL_ONLY)
        self.assertIsNone(self.tool("calculator"))
        self.assertEqual(self.queries, [])
        self.apply()
        self.assertIsNone(self.tool("mcp_agentx_owner_personal_identifier"))
        self.prepare(parent_session_id="other")
        self.assertEqual(self.tool("mcp_agentx_owner_personal_identifier")["message"], plugin.LOCAL_ONLY)

    def test_matching_cloud_urls_cannot_impersonate_a_local_core(self):
        for origin in ["https://public.invalid", "https://203.0.113.8", "http://user@127.0.0.1"]:
            self.configure(model={**MODEL, "base_url": origin + "/api/llm/v1"},
                           mcp_servers={"agentx-owner": {"url": origin + "/api/consumers/nestor/v1/mcp"}})
            self.prepare()
            self.assertIsNone(self.apply(base_url=origin + "/api/llm/v1"))
            self.assertEqual(self.tool()["message"], plugin.LOCAL_ONLY)
        self.assertEqual(self.queries, [])

    def test_tui_requires_explicit_profile_opt_in(self):
        for setting in (False, "true"):
            with self.subTest(setting=setting):
                self.configure(allow_tui=setting)
                self.prepare(platform="tui")
                self.assertIsNone(self.apply())
                self.assertEqual(self.tool("mcp__agentx_owner__pipeline_executors")["message"], plugin.LOCAL_ONLY)
        self.assertEqual(self.queries, [])

    def test_opted_in_tui_shares_api_checks_and_protected_recall(self):
        self.configure(allow_tui=True)
        self.prepare(platform="tui")
        self.assertEqual(self.tool("mcp__agentx_owner__pipeline_executors")["message"], plugin.LOCAL_ONLY)
        self.assertIn("new refractor", self.apply()["request"]["messages"][0]["content"])
        self.assertIsNone(self.tool("mcp__agentx_owner__pipeline_executors"))
        self.assertEqual(self.tool("session_search")["message"], plugin.HISTORY_BLOCKED)
        self.assertIsNone(self.apply(provider="external"))
        self.assertEqual(self.tool("mcp__agentx_owner__pipeline_executors")["message"], plugin.LOCAL_ONLY)

    def test_tui_opt_in_excludes_delegated_mixed_and_other_platforms(self):
        self.configure(allow_tui=True)
        for platform, parent in (("tui", "parent"), ("desktop", ""), ("telegram", "")):
            with self.subTest(platform=platform, parent=parent):
                self.prepare(platform=platform, parent_session_id=parent)
                self.assertIsNone(self.apply())
                self.assertEqual(self.tool("mcp__agentx_owner__pipeline_executors")["message"], plugin.LOCAL_ONLY)
        self.configure(allow_tui=True, fallback_providers=[{"provider": "remote"}])
        self.prepare(platform="tui")
        self.assertIsNone(self.apply())
        self.assertEqual(self.tool("mcp__agentx_owner__pipeline_executors")["message"], plugin.LOCAL_ONLY)
        self.assertEqual(self.queries, [])

    def test_permission_follows_actual_attempt_and_excludes_missing_routes_and_other_turns(self):
        self.prepare()
        self.assertEqual(self.tool()["message"], plugin.LOCAL_ONLY)
        for changes in [{"provider": "unknown"}, {"base_url": TARGET + ".invalid"}, {"model": "other"},
                        {"api_mode": "codex_responses"}, {"base_url": ""}]:
            self.assertIsNone(self.apply(**changes))
        self.assertFalse(self.queries)
        self.apply()
        self.assertIsNone(self.tool("source_read"))
        self.assertIsNone(self.apply(provider="external"))
        self.assertEqual(self.tool("source_read")["message"], plugin.LOCAL_ONLY)
        self.prepare(turn_id="child", parent_session_id="parent")
        self.assertIsNone(self.apply(turn_id="child"))
        self.assertEqual(self.tool(turn_id="child")["message"], plugin.LOCAL_ONLY)
        self.protected = False
        self.prepare(turn_id="history")
        self.apply(turn_id="history")
        self.assertIsNone(self.tool("session_search", turn_id="history"))

    def bind_dm(self):
        self.route = dict(PLATFORM="telegram", CHAT_TYPE="dm", CHAT_ID="42", USER_ID="42", ACTOR_ID="42")
        self.enterContext(patch.object(plugin, "_bound", side_effect=self.route.get))
        self.enterContext(patch.dict(plugin.os.environ, TELEGRAM_ALLOWED_USERS="42", TELEGRAM_ALLOWED_CHATS="42"))

    def test_owner_dm_uses_fresh_local_context_and_checks_each_attempt(self):
        self.bind_dm()
        self.configure(allow_telegram_dm=True)
        self.prepare("telegram", sender_id="42")
        self.assertIsNone(self.apply(provider="external"))
        self.assertEqual(self.queries, [])
        self.assertIn(self.context, self.apply()["request"]["messages"][0]["content"])
        self.assertIsNone(self.tool())
        self.assertEqual(self.tool("sessions_history")["message"], plugin.HISTORY_BLOCKED)
        self.route["ACTOR_ID"] = "99"
        self.assertEqual(self.tool()["message"], plugin.LOCAL_ONLY)
        self.assertIsNone(self.apply())
        self.route["ACTOR_ID"] = "42"
        self.assertEqual(self.tool()["message"], plugin.LOCAL_ONLY)
        self.assertEqual(len(self.queries), 1)

    def test_telegram_memory_defaults_closed_and_excludes_mixed_or_delegated_routes(self):
        self.bind_dm()
        for settings in [{}, {"allow_telegram_dm": "true"}, {"allow_telegram_dm": True, "fallback_model": "other"}]:
            self.configure(**settings)
            self.prepare("telegram")
            self.assertIsNone(self.apply())
        self.configure(allow_telegram_dm=True)
        for change in [dict(parent_session_id="parent"), dict(sender_id="17")]:
            self.prepare("telegram", **change)
            self.assertIsNone(self.apply())
        for key, bad in dict(PLATFORM="tui", CHAT_TYPE="group", CHAT_ID="17", USER_ID="17", ACTOR_ID="").items():
            with patch.dict(self.route, {key: bad}):
                self.prepare("telegram")
                self.assertIsNone(self.apply())
                self.assertEqual(self.tool()["message"], plugin.LOCAL_ONLY)
        for name in ["TELEGRAM_ALLOWED_USERS", "TELEGRAM_ALLOWED_CHATS"]:
            for bad in ["", "*", "42,17", "17"]:
                with patch.dict(plugin.os.environ, {name: bad}):
                    self.prepare("telegram")
                    self.assertIsNone(self.apply())
        self.assertEqual(self.queries, [])

    def test_native_telegram_binding_is_task_scoped(self):
        try:
            from gateway.session_context import set_session_vars, clear_session_vars
        except ImportError:
            self.skipTest("Requires a Hermes runtime")
        self.configure(allow_telegram_dm=True)
        with patch.dict(plugin.os.environ, TELEGRAM_ALLOWED_USERS="42", TELEGRAM_ALLOWED_CHATS="42",
                        HERMES_SESSION_ACTOR_ID="42", HERMES_SESSION_USER_ID="42",
                        HERMES_SESSION_CHAT_TYPE="dm", HERMES_SESSION_CHAT_ID="42", HERMES_SESSION_PLATFORM="telegram"):
            self.prepare("telegram")
            self.assertIsNone(self.apply())
            tokens = set_session_vars(platform="telegram", chat_id="42", chat_type="dm", user_id="42")
            try:
                self.prepare("telegram")
                self.assertIn(self.context, self.apply()["request"]["messages"][0]["content"])
                self.assertIsNone(self.tool())
            finally:
                clear_session_vars(tokens)
            self.assertEqual(self.tool()["message"], plugin.LOCAL_ONLY)
            self.assertIsNone(self.apply())
            self.assertEqual(len(self.queries), 1)

    def test_host_checks_only_in_the_owner_dm_and_with_a_local_turn(self):
        self.bind_dm()
        self.configure(allow_telegram_dm=True, confirmation="changes")
        self.prepare("telegram")
        self.assertEqual(self.tool("terminal", {"command": "pwd"}), plugin.NO_APPROVAL)
        self.apply()
        with patch.object(plugin, "_ask_once", return_value=False) as ask:
            self.assertIsNone(self.tool("terminal", {"command": "uptime"}))
            self.assertIsNone(self.tool("process_manage", {"action": "poll"}))
            self.assertIsNone(self.tool("read_file"))
            ask.assert_not_called()
            for action, args in [("terminal", {"command": "uptime > file"}), ("terminal", {"command": "pwd\nid"}),
                                 ("terminal", {"command": "pwd", "background": True}),
                                 ("execute_code", {"code": "print(1)"}), ("write_file", {}), ("patch", {}),
                                 ("process_manage", {"action": "submit"}), ("delegate_task", {}),
                                 ("tool_call", {"id": "terminal", "args": {"command": "echo ok"}})]:
                ask.reset_mock()
                self.assertEqual(self.tool(action, args), plugin.NO_APPROVAL)
                ask.assert_called_once()
            ask.return_value = True
            self.assertIsNone(self.tool("execute_code", {"code": "print(1)"}))
            ask.side_effect = RuntimeError
            self.assertEqual(self.tool("write_file"), plugin.NO_APPROVAL)
            self.assertEqual(self.tool("execute_code", turn_id="other"), plugin.NO_APPROVAL)
            self.route["PLATFORM"] = "api_server"
            self.assertEqual(self.tool("execute_code"), plugin.NO_APPROVAL)
            self.prepare("api_server")
            self.apply()
            self.assertIsNone(self.tool("execute_code"))

    def test_ask_every_command_or_leave_host_policy_unchanged(self):
        self.bind_dm()
        with patch.object(plugin, "_ask_once", return_value=False) as ask:
            for setting in [None, "all", "typo"]:
                self.configure(allow_telegram_dm=True, confirmation=setting)
                self.prepare("telegram")
                self.apply()
                self.assertEqual(self.tool("terminal", {"command": "pwd"}), plugin.NO_APPROVAL if setting else None)
            ask.assert_called_once()

    def test_foreground_one_time_approval_overrides_prior_grants_and_requires_a_reply(self):
        try:
            from approval import context, gate
            from gateway.session_context import set_session_vars, clear_session_vars
        except ImportError:
            self.skipTest("Requires a Hermes runtime")
        import inspect
        key = "test-owner-telegram"
        self.enterContext(patch.dict(plugin.os.environ, TELEGRAM_ALLOWED_USERS="42", TELEGRAM_ALLOWED_CHATS="42",
                                     HERMES_EXEC_ASK="1", HERMES_GATEWAY_SESSION="1"))
        tokens = set_session_vars(platform="telegram", chat_id="42", chat_type="dm", user_id="42", session_key=key)
        self.addCleanup(clear_session_vars, tokens)
        self.addCleanup(context.reset_current_session_key, context.set_current_session_key(key))
        self.configure(allow_telegram_dm=True, confirmation="changes")
        self.prepare("telegram")
        self.apply()
        args = {"code": "print(1)"}
        self.assertEqual(self.tool("execute_code", args), plugin.NO_APPROVAL)
        prompts = []
        answers = iter(["once", "deny"])

        def respond(data):
            prompts.append(data)
            gate.resolve_gateway_approval(key, next(answers), request_id=data["request_id"])

        gate.register_gateway_notify(key, respond)
        self.addCleanup(gate.unregister_gateway_notify, key)
        with patch.object(gate, "is_approved", return_value=True):
            if "once_only" not in inspect.signature(gate._run_approval_gate).parameters:
                self.assertEqual(self.tool("execute_code", args), plugin.NO_APPROVAL)
                self.assertEqual(prompts, [])
                return
            self.assertIsNone(self.tool("execute_code", args))
            self.assertEqual(self.tool("execute_code", args), plugin.NO_APPROVAL)
        self.assertEqual(len(prompts), 2)
        for prompt in prompts:
            self.assertIn("print(1)", prompt["command"])
            self.assertFalse(prompt["allow_session"] or prompt["allow_permanent"])
