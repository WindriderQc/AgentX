"""Finish today's submitted shadow run without opening or retrying any run."""

from __future__ import annotations

import argparse
import os
from datetime import datetime, timezone
from pathlib import Path

from . import synthesis
from .cli import _finish_run
from .client import AgentXRejected, MemoryReviewClient
from .collectors import hermes_dm
from .watermarks import WatermarkStore, default_state_dir


SUBMITTERS = {"claude-code", "codex"}


class ShadowClient(MemoryReviewClient):
    """Keep the scheduled path separate from interactive review and recovery."""

    def require_manual_review(self):
        config = self.config()
        # A run's own mode does not disable Core's standing automation.
        if (config.get("automationMode") not in ("off", "shadow")
                or config.get("safeAutomationEnabled") is not False):
            raise AgentXRejected("Scheduled synthesis requires manual application")

    def synthesis_input(self, run_id):
        bundle = super().synthesis_input(run_id)
        if bundle.get("runId") != run_id:
            raise AgentXRejected("Mismatched synthesis input")
        for observation in bundle["observations"]:
            runtime = observation["runtime"]
            if (observation["trust"] == "household_member_statement"
                    or (runtime not in SUBMITTERS and not (
                        runtime == "external" and observation["text"] in self.accepted_dm))):
                raise AgentXRejected("Unexpected source in shadow input")
        return bundle

    def submit_candidates(self, run_id, candidates, prompt_version, model):
        # Synthesis can take minutes. Recheck the live gate after inference.
        self.require_manual_review()
        receipt = super().submit_candidates(run_id, candidates, prompt_version, model)
        if (receipt.get("runId") != run_id or receipt.get("automationFailures") != []
                or (receipt.get("automation") or {}).get("safeWritesEnabled") is not False):
            raise AgentXRejected("Unverified candidate receipt")
        return receipt


def require_sources(run, key, *, finished=False, with_dm=False):
    collectors = run["collectors"]
    if (run.get("runKey") != key or run.get("runId") != key or run.get("mode") != "shadow"
            or {c["runtime"] for c in collectors} != (SUBMITTERS | ({"external"} if with_dm else set()))
            or any(c.get("errors") or (c["runtime"] == "external" and c.get("agentOrProfile") != "owner-dm")
                   for c in collectors)):
        raise AgentXRejected("Wrong run, incomplete coding collection or unexpected source")
    if not finished:
        if run.get("status") != "collecting":
            raise AgentXRejected("Expected an untouched collection")
        return
    summary = run["summary"]
    empty = summary.get("noEligibleObservations") is True and summary.get("modelCalled") is False
    if (run.get("status") not in ("ready_for_review", "completed")
            or (not empty and (summary.get("automation") or {}).get("safeWritesEnabled") is not False)
            or any(candidate["status"] not in ("proposed", "parked", "shadowed", "rejected")
                   for candidate in run["candidates"])):
        raise AgentXRejected("Unverified shadow completion")


def reconcile(args, client):
    state = default_state_dir()
    key = "memory-review-" + datetime.now(timezone.utc).strftime("%Y%m%d")
    print(f"reconcile {key}", flush=True)
    try:
        if not os.environ.get("AGENTX_LLM_MEMORY_REVIEW_TOKEN", "").strip():
            raise ValueError("Missing memory review credential")
        dm = None
        if args.hermes_dm_db:
            store = WatermarkStore("hermes", state)
            dm = hermes_dm.collect(args.hermes_dm_db, os.environ.get("AGENTX_MEMORY_REVIEW_OWNER_IDS"),
                                   store, check_only=args.check)
        if args.check:
            return 0
        client.require_manual_review()
        require_sources(client.get_run(key), key)
    except Exception as exc:
        # No call capable of changing the run has been attempted.
        print(f"preflight refused: {exc}")
        return 2

    client.accepted_dm = set()
    if dm is not None:
        payload = [obs.to_payload() for obs in dm.observations]
        receipt = client.submit_observations(key, dm.collector_payload(), payload)
        if (receipt.get("runId") != key or receipt.get("rejected") != []
                or receipt["accepted"] + receipt["duplicates"] != len(payload)):
            print("unverified owner DM submission")
            return 1
        print(f"owner DM accepted={receipt['accepted']} duplicates={receipt['duplicates']}")
        client.accepted_dm = {obs.text for obs in dm.observations}
        if dm.stagedWatermarks:
            store.commit(dm.stagedWatermarks)
    if _finish_run(client, key, state, args):
        return 1
    require_sources(client.get_run(key), key, finished=True, with_dm=dm is not None)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True)
    parser.add_argument("--hermes-dm-db", type=Path)
    parser.add_argument("--check", action="store_true", help="Validate local configuration and schema only")
    parser.set_defaults(agentx_url="http://127.0.0.1:3180", max_tokens=synthesis.DEFAULT_MAX_TOKENS,
                        inference_timeout=synthesis.DEFAULT_TIMEOUT_S)
    args = parser.parse_args()
    return reconcile(args, ShadowClient(args.agentx_url))


if __name__ == "__main__":
    raise SystemExit(main())
