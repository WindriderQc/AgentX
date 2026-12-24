import contextlib
import io
import os
import unittest
from unittest import mock

from reports_stubs import FakeOpener, RouteStub
from reports import openclaw_dark_squad_report as dark_squad


RESOURCES = {"disk_used_pct": 40.0, "disk_free_gib": 120.0, "memory_available_gib": 8.0}


def routes(**overrides):
    base = {
        "/api/agent-ops": {"status": "success", "data": {
            "work": {"counts": {"queued": 0, "in_progress": 1, "review": 2, "blocked": 0}},
            "sources": {"tasks": {"status": "ok"}, "openclaw": {"status": "ok"}},
            "automations": [
                {"confidence": "live", "enabled": True, "health": "ok"},
                {"confidence": "declared", "health": "error"},
            ],
        }},
        "/api/openclaw/status": {"status": "online", "gateway": {"reachable": True},
                                 "runtimeVersion": "1.2.3", "sessions": 4},
        "/api/automations": {"status": "success", "data": {"operationsAvailable": True, "jobs": []}},
        "/api/budget/status": {"data": {
            "local_requests": 10, "local_tokens": 5000, "cloud_requests": 0, "usage_ratio": 0.4,
            "cloud_health": "green", "cloud_spend_observability": "attributed",
        }},
    }
    base.update(overrides)
    return base


def run(argv, route_map, env=None):
    stub = RouteStub(route_map)
    out, err = io.StringIO(), io.StringIO()
    with mock.patch.dict(os.environ, env or {}, clear=True), \
            mock.patch.object(dark_squad.urllib.request, "build_opener", lambda *_: FakeOpener(stub)), \
            mock.patch.object(dark_squad, "host_resources", lambda: dict(RESOURCES)), \
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = dark_squad.main(argv)
    return code, out.getvalue(), err.getvalue(), stub


class DarkSquadReportTests(unittest.TestCase):
    def test_healthy_report(self):
        code, out, _, stub = run(["--host-label", "core-a"], routes())
        self.assertEqual(code, 0)
        lines = out.strip().splitlines()
        self.assertEqual(lines[0], "Dark Squad — OK")
        self.assertIn("1/1 jobs OpenClaw observés sains; runtime 1.2.3, gateway joignable, 4 sessions.", lines[3])
        self.assertEqual(lines[4], "• Runtime — 2/2 sources Agent Ops saines.")
        self.assertEqual(lines[-1], "• Hôte core-a — disque 40% (120.0 Gio libres), mémoire disponible 8.0 Gio.")
        self.assertTrue(stub.requests[0].full_url.startswith("http://127.0.0.1:3180/"))

    def test_native_supervision_never_polls_a_retired_gateway(self):
        route_map = routes()
        del route_map["/api/openclaw/status"]
        agent_ops = route_map["/api/agent-ops"]["data"]
        agent_ops.update(openclawRetired=True, sources={
            key: {"status": "ok"} for key in ("hermes", "hermesProfiles", "operations")
        })
        code, out, _, stub = run([], route_map)
        self.assertEqual(code, 0)
        self.assertTrue(out.startswith("Dark Squad — OK"))
        self.assertIn("1/1 traitements AgentX sains", out)
        self.assertIn("passerelle Hermes active", out)
        self.assertNotIn("OpenClaw", out)
        self.assertFalse(any("/api/openclaw/" in r.full_url for r in stub.requests))
        agent_ops["sources"]["hermesProfiles"]["status"] = "degraded"
        code, out, _, _ = run([], route_map)
        self.assertTrue(out.startswith("Dark Squad — ATTENTION"))
        self.assertIn("API des profils à vérifier", out)

    def test_host_label_is_optional(self):
        _, out, _, _ = run([], routes())
        self.assertTrue(out.strip().splitlines()[-1].startswith("• Hôte — disque 40%"))

    def test_shared_probe_can_finish_before_the_first_read_times_out(self):
        with mock.patch.object(dark_squad, "get_json", wraps=dark_squad.get_json) as read:
            code, _, _, _ = run([], routes())
        self.assertEqual(code, 0)
        self.assertEqual(read.call_args_list[0].args[1], "/api/agent-ops")
        self.assertEqual(read.call_args_list[0].kwargs["timeout"], 45)

    def test_unavailable_diagnostic_cannot_claim_failure_or_zero_sessions(self):
        route_map = routes()
        route_map["/api/openclaw/status"] = {
            "status": "offline", "source": {"status": "unavailable", "degraded": True},
            "gateway": {"reachable": None}, "sessions": 0, "runtimeVersion": None,
        }
        code, out, _, _ = run([], route_map)
        self.assertEqual(code, 0)
        self.assertTrue(out.startswith("Dark Squad — ATTENTION"))
        self.assertIn("diagnostic OpenClaw indisponible", out)
        self.assertNotIn("gateway indisponible", out)
        self.assertNotIn("0 sessions.", out)
        self.assertIn("LLM", out)

    def test_timeout_stays_visible_and_budget_failure_is_still_fatal(self):
        read = RouteStub.__call__
        def timed_out(stub, request, timeout=None):
            if request.full_url.endswith("/api/openclaw/status"):
                raise TimeoutError()
            return read(stub, request, timeout)
        with mock.patch.object(RouteStub, "__call__", timed_out):
            code, out, _, _ = run([], routes())
            self.assertEqual(code, 0)
            self.assertTrue(out.startswith("Dark Squad — ATTENTION"))
            self.assertIn("diagnostic OpenClaw indisponible", out)
            code, out, _, _ = run([], routes(**{"/api/budget/status": 503}))
            self.assertEqual((code, out), (1, ""))

    def test_only_active_reports_count_and_previews_never_confirm_delivery(self):
        route_map = routes()
        route_map["/api/agent-ops"]["data"]["automations"].append(
            {"confidence": "live", "enabled": False, "health": "error"})
        active = dict(owner="operations", kind="scheduled-report", enabled=True, state="completed",
                      failureCount=0, nextRunAt="2030-01-02T00:00:00Z",
                      lastRun={"trigger": "manual", "metrics": {"manualPreview": True}})
        def scheduled(identifier, **updates):
            return dict(jobId=identifier, trigger="scheduled", finishedAt="2030-01-01T00:00:00Z", **updates)
        jobs = route_map["/api/automations"]["data"]["jobs"]
        jobs.extend([
            dict(active, id="sent", lastScheduledRun=scheduled(
                "sent", state="completed", metrics={"verified": True, "delivered": True})),
            dict(active, id="quiet", lastScheduledRun=scheduled(
                "quiet", state="completed", metrics={"verified": True, "suppressed": True})),
            dict(active, id="new", lastScheduledRun=None),
            dict(active, id="current", state="running", lastScheduledRun=scheduled("current", state="running")),
            dict(active, id="paused", enabled=False), dict(active, id="other", kind="secretary-health"),
            dict(active, id="openclaw", owner="openclaw"),
        ])
        code, out, _, _ = run([], route_map)
        self.assertEqual(code, 0)
        self.assertTrue(out.startswith("Dark Squad — OK"))
        self.assertIn("1/1 jobs OpenClaw", out)
        self.assertIn("4 actifs, 2 confirmés, 1 en cours, 1 en attente du premier passage, 0 à vérifier.", out)
        for metrics in [{"verified": True, "manualPreview": True, "delivered": True},
                        {"verified": True, "delivered": True, "suppressed": True},
                        {"verified": True}, {"verified": False, "delivered": True}]:
            jobs[0]["lastScheduledRun"]["metrics"] = metrics
            code, out, _, _ = run([], route_map)
            self.assertTrue(out.startswith("Dark Squad — ATTENTION"))
            self.assertIn("1 à vérifier.", out)

    def test_missing_or_duplicate_inventory_signals_attention_instead_of_zero(self):
        row = {"kind": "scheduled-report", "owner": "operations", "id": "report", "enabled": True}
        for reply in [503, {"status": "success", "data": {"operationsAvailable": False, "jobs": []}},
                      {"status": "success", "data": {"operationsAvailable": True, "jobs": [row, row]}}]:
            code, out, _, _ = run([], routes(**{"/api/automations": reply}))
            self.assertEqual(code, 0)
            self.assertTrue(out.startswith("Dark Squad — ATTENTION"))
            self.assertIn("État des rapports AgentX inconnu", out)

    def test_attention_on_blocked_work_and_unattributed_cloud(self):
        route_map = routes()
        route_map["/api/agent-ops"]["data"]["work"]["counts"]["blocked"] = 1
        route_map["/api/budget/status"]["data"].update(cloud_requests=3, cloud_spend_observability="none-recorded")
        code, out, _, _ = run([], route_map)
        self.assertEqual(code, 0)
        self.assertTrue(out.startswith("Dark Squad — ATTENTION"))
        self.assertIn("Action : arbitrer les blocages", out)
        self.assertIn("Action : vérifier le budget cloud", out)

    def test_invalid_schema_fails(self):
        route_map = routes()
        route_map["/api/openclaw/status"] = {"status": "maybe"}
        code, out, err, _ = run([], route_map)
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("Dark Squad — FAILED: OpenClaw returned an invalid runtime status", err)

    def test_http_error_fails(self):
        code, _, err, _ = run([], routes(**{"/api/agent-ops": 500}))
        self.assertEqual(code, 1)
        self.assertIn("HTTP 500", err)

    def test_env_configures_core_and_label(self):
        code, out, _, stub = run([], routes(), env={
            "AGENTX_CORE_URL": "http://core.example.test:4000",
            "AGENTX_REPORT_HOST_LABEL": "lab",
        })
        self.assertEqual(code, 0)
        self.assertEqual(stub.requests[0].full_url, "http://core.example.test:4000/api/agent-ops")
        self.assertIn("• Hôte lab — disque", out)

    def test_route_outside_origin_is_refused(self):
        with self.assertRaises(dark_squad.OpenClawReportError):
            dark_squad.get_json("http://core.example.test", "//other.example.test/api")


if __name__ == "__main__":
    unittest.main()
