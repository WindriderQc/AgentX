"""One tool-free Hermes Secretary turn in an ephemeral home, never a mailbox client."""
import json
import os
from pathlib import Path
import sys
import uuid

import hermes_yaml as yaml


def require(value):
    if not value:
        raise ValueError("Unverified Secretary turn")


def profile_inputs(profile, base):
    config = yaml.safe_load((profile / "config.yaml").read_text(encoding="utf8"))
    model = config["model"]
    require(config["gateway"]["api_server"]["model_name"] == "secretary")
    require(model["provider"] == "custom" and model["api_mode"] == "chat_completions"
            and model["default"] == "agentx-primary" and model["base_url"].rstrip("/") == base
            and model["key_env"] == "AGENTX_LOCAL_API_KEY")
    soul = (profile / "SOUL.md").read_text(encoding="utf8").strip()
    require(soul and len(soul) <= 32000)
    return soul


def unique(pairs):
    require(len(dict(pairs)) == len(pairs))
    return dict(pairs)


def extract(reply):
    require(reply.get("completed") is True and reply.get("api_calls") == 1
            and not any(reply.get(k) for k in ("failed", "interrupted", "error", "response_reused"))
            and reply.get("turn_exit_reason") == "text_response(finish_reason=stop)")
    require(not any(m.get("tool_calls") or m.get("function_call") or m.get("role") == "tool"
                    for m in reply["messages"]))
    # Only a completed, tool-free turn can report a rejected extraction.
    # A lost or partial response still leaves the original intent open.
    require(isinstance(reply.get("final_response"), str))
    try:
        result = json.loads(reply["final_response"], object_pairs_hook=unique)
    except ValueError:
        return None
    return result if isinstance(result, dict) else None


def main(request):
    base = request["baseUrl"]
    soul = profile_inputs(Path(request["profile"]), base)
    if request.get("check") is True:
        from importlib.util import find_spec
        require(find_spec("run_agent"))
        return {"checked": True}
    identity = str(uuid.UUID(request["turnId"]))
    require(identity == request["turnId"])
    # Derive the model and identity from the consultation profile. Never load
    # its reader credentials, sessions, tools, personal memory or background jobs.
    config = dict(
        model=dict(provider="custom", default="agentx-primary", api_mode="chat_completions",
                   base_url=base, default_headers={"X-Request-Id": identity, "X-AgentX-Caller": "hermes-secretary"}),
        agent=dict(api_max_retries=1, auto_recovery_cycles=0, environment_probe=False, coding_context="off"),
        compression={"enabled": False}, memory=dict(memory_enabled=False, user_profile_enabled=False),
        auxiliary=dict(title_generation={"enabled": False}, background_review={"enabled": False}),
        approvals={"unattended_mode": "deny"}, skills=dict(project_discovery=False, auto_load=[]),
        mcp_servers={}, platform_toolsets=dict(cli=[]), fallback_providers=[])
    home = Path(os.environ["HERMES_HOME"])
    with (home / "config.yaml").open("x") as f:
        json.dump(config, f)
    with (home / "SOUL.md").open("x") as f:
        f.write(soul)
    from run_agent import AIAgent
    instructions = (request["system"] + "\nScheduled extraction mode. AgentX already read the source. "
                    "No tools or conversation are available. Your entire reply must be one JSON object. "
                    "Start with { and end with }. No Markdown, code fences or surrounding text.")
    response_format = {"type": "json_schema", "json_schema": {
        "name": "secretary_extraction", "strict": True, "schema": request["schema"]}}
    agent = AIAgent(
        provider="custom", model="agentx-primary", base_url=base, api_mode="chat_completions",
        api_key=request["token"], session_id=identity, enabled_toolsets=[], max_iterations=1,
        quiet_mode=True, skip_memory=True, skip_context_files=True, skip_background_review=True,
        load_soul_identity=True, ephemeral_system_prompt=instructions,
        reasoning_config={"enabled": False},
        request_overrides={"extra_body": {"temperature": 0, "response_format": response_format,
                                          "reasoning_effort": "none"}})
    try:
        require(not agent.tools and agent.session_id == identity)
        reply = agent.run_conversation(request["message"], task_id=identity)
        answer = extract(reply)
        if answer is None:
            return {"turnId": identity, "invalidOutput": True}
        return {"turnId": identity, "answer": answer}
    finally:
        agent.close()


if __name__ == "__main__":
    os.umask(0o077)
    output = os.dup(1)
    os.dup2(2, 1)
    try:
        result = main(json.load(sys.stdin))
        with os.fdopen(output, "w") as stream:
            json.dump(result, stream, allow_nan=False)
    except Exception:
        sys.exit(1)
