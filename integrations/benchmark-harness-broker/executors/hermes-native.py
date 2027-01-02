"""One ephemeral Hermes conversation. Only the parent process can reach Core."""
import copy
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


def refusal(name, arguments, tools):
    """Say why a file call may not run here, or return None. The model reads this text."""
    try:
        args = json.loads(arguments or "{}")
    except ValueError:
        args = None
    if not isinstance(args, dict):
        return "ARGUMENTS_INVALID", "the arguments must be one JSON object"
    allowed = next(t["function"]["parameters"]["properties"] for t in tools if t["function"]["name"] == name)
    if set(args) - set(allowed):
        return "ARGUMENT_UNKNOWN", "only these arguments are accepted: " + ", ".join(sorted(allowed))
    if not isinstance(args.get("path"), str) or not args["path"]:
        return "PATH_MISSING", "`path` must name one file in the project"
    # Hermes expands a leading tilde.
    if args["path"].startswith("~") or not os.path.normpath(os.path.join("/work", args["path"])).startswith("/work/"):
        return "PATH_OUTSIDE", "`path` must stay inside the project; use a relative path"
    return None


class Cell(AIAgent):
    """Use Hermes' own tool loop. Replace its non-streaming transport and answer
    a call outside the cell's policy with an error, so the model can correct it."""

    def _repair_tool_call(self, tool_name):
        # Hermes asks once per unknown name and answers the call itself when this finds no match.
        repaired = super()._repair_tool_call(tool_name)
        if not repaired:
            send({"kind": "refused", "tool": tool_name, "code": "UNKNOWN_TOOL"})
        return repaired

    def _execute_tool_calls(self, assistant_message, messages, *args, **kwargs):
        # Hermes has settled names and arguments by now, so check what would really run.
        runnable, refused = [], []
        for call in assistant_message.tool_calls:
            reason = refusal(call.function.name, call.function.arguments, self.tools)
            if reason:
                refused.append((call, *reason))
            else:
                runnable.append(call)
        if runnable:
            batch = copy.copy(assistant_message)
            batch.tool_calls = runnable
            super()._execute_tool_calls(batch, messages, *args, **kwargs)
        for call, code, text in refused:
            send({"kind": "refused", "tool": call.function.name, "code": code})
            messages.append({"role": "tool", "name": call.function.name, "tool_call_id": call.id,
                             "content": json.dumps({"error": "Call not run: " + text + "."})})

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
            or result["provider"] != "custom"
            or result["requested_model"] != ALIAS or result["model"] != ALIAS
            or result["served_model"] not in (None, ALIAS)):
        raise SystemExit("incomplete conversation")
    # Hermes omits the tally when no call ran. It names the tools it blocked, not each call.
    names = result.get("tool_calls_refused_names", [])
    for _ in range(result.get("tool_calls_refused", 0)):
        send({"kind": "refused", "tool": names[0] if len(names) == 1 else "several", "code": "HERMES_BLOCKED"})
    send({"kind": "result", "output": result["final_response"],
          "turns": result["api_calls"], "toolCalls": result.get("tool_calls_attempted", 0)})


if __name__ == "__main__":
    main()
