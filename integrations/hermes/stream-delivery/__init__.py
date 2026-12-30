"""Opt-in Hermes API profile support for AgentX's delivery contract.

Hermes maps a broken stream to a synthetic length response. Its public
request hooks cannot distinguish that response from a real token limit.
Intercept only the native decision to append a continuation to the turn.
"""
from functools import wraps
from inspect import signature
import logging

LOG = logging.getLogger("agentx.stream_delivery")


def _interrupted(state, message):
    agent = state.agent
    platform = getattr(agent, "platform", None)
    content = getattr(message, "content", None)
    return (
        state.is_stub
        and isinstance(getattr(state.response, "_clean_eof", None), bool)
        and state.finish_reason == "length"
        and getattr(platform, "value", platform) == "api_server"
        and not getattr(agent, "_parent_session_id", None)
        and getattr(agent, "provider", None) == "custom"
        and getattr(agent, "model", None) == "agentx-primary"
        and getattr(agent, "api_mode", None) == "chat_completions"
        and not getattr(agent, "_hold_stream", False)
        and not getattr(state.response, "_content_filter_terminated", False)
        and not getattr(state.response, "_overflow_terminal", False)
        and isinstance(content, str) and bool(content.strip())
    )


def install(native):
    original = native._continue_text
    if getattr(original, "_agentx_stream_delivery", False) is True:
        return
    # Refuse incompatible versions at registration, before handling a turn.
    if not isinstance(native._Trunc.is_stub, property):
        raise RuntimeError("Unsupported Hermes partial stream marker")
    signature(original).bind(None, None, None)
    signature(native._Trunc.end_turn).bind(None, "", "", failed=True, failure=("truncated", False))
    signature(native.collapse_continuation_trail).bind(None, [], 0, finish_reason="length", parts=[])

    @wraps(original)
    def continue_text(st, _retry, assistant_message):
        if not _interrupted(st, assistant_message):
            return original(st, _retry, assistant_message)

        # Use the same transcript cleanup as native continuation exhaustion.
        # Keep earlier genuine length fragments, but never enqueue a user nudge.
        partial = native.collapse_continuation_trail(
            st.agent, st.messages, st.current_turn_user_idx, finish_reason="length",
            parts=[*st.truncated_response_parts, (assistant_message.content, True)],
        )
        st.agent._ephemeral_reasoning_off = False
        LOG.warning("AgentX API stream interrupted after delivery, ending turn without continuation")
        return st.end_turn(partial, "AgentX stream interrupted after partial delivery",
                           failed=True, failure=("truncated", False))

    continue_text._agentx_stream_delivery = True
    native._continue_text = continue_text
    LOG.info("AgentX stream delivery guard installed")


def register(ctx):
    from agent import chat_completion_helpers, turn_truncation
    from . import history

    history.install(chat_completion_helpers)
    install(turn_truncation)
