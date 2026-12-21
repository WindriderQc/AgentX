"""One ephemeral Hermes conversation. Only the parent process can reach Core."""
import json
import os
import sys

# Hermes and file tools may log. Only explicitly framed messages go to the parent.
wire = os.fdopen(os.dup(1), "w")
os.dup2(2, 1)

from openai.types.chat import ChatCompletion
from run_agent import AIAgent

ALIAS = "agentx-primary"
NAMES = {"patch", "read_file", "write_file"}


def send(message):
    print(json.dumps(message, separators=(",", ":")), file=wire, flush=True)


class Cell(AIAgent):
    """Use Hermes' own tool loop and replace only its non-streaming transport."""

    def _interruptible_api_call(self, api_kwargs):
        if api_kwargs["model"] != ALIAS or api_kwargs.get("tools") != self.tools:
            raise SystemExit("transport changed")
        send({"kind": "turn", "messages": api_kwargs["messages"], "tools": self.tools})
        return ChatCompletion.model_validate(json.loads(input()))


def main():
    request = json.loads(input())
    agent = Cell(
        model=ALIAS, provider="custom", api_mode="chat_completions",
        base_url="http://127.0.0.1:1/v1", api_key="local",
        enabled_toolsets=["file"], skip_context_files=True, skip_memory=True,
        skip_background_review=True, quiet_mode=True, cwd="/work",
        max_iterations=request["maxTurns"], max_tokens=request["maxTokens"],
    )
    agent._disable_streaming = True
    agent.tools = sorted(
        (t for t in agent.tools if t["function"]["name"] in NAMES),
        key=lambda t: t["function"]["name"],
    )
    agent.valid_tool_names = {t["function"]["name"] for t in agent.tools}
    if agent.valid_tool_names != NAMES:
        raise SystemExit("missing file tools")
    if request.get("describe"):
        send({"kind": "tools", "tools": agent.tools})
        return
    result = agent.run_conversation(request["prompt"])
    if (not result["completed"] or result["failed"] or result["partial"]
            or result["interrupted"] or result["user_intervened"]
            or result["tool_calls_refused"] or result["provider"] != "custom"
            or result["requested_model"] != ALIAS or result["model"] != ALIAS
            or result["served_model"] not in (None, ALIAS)):
        raise SystemExit("incomplete conversation")
    send({"kind": "result", "output": result["final_response"],
          "turns": result["api_calls"], "toolCalls": result["tool_calls_attempted"]})


if __name__ == "__main__":
    main()
