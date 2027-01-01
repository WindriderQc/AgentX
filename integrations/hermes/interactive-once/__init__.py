"""Limit foreground grants to one call on a dedicated Hermes gateway."""
from functools import wraps
from inspect import signature
import logging


def install(gate):
    original = gate._ask_human
    if getattr(original, "_agentx_once", False) is True:
        return
    supported = "once_only" in signature(original).parameters
    if not supported:
        logging.getLogger(__name__).warning("Interactive approvals require native one-shot support")

    @wraps(original)
    def ask(*args, **kwargs):
        # This is downstream of the native deny floor, detached-fork checks
        # and unattended resolution. Never mint or persist a decision here.
        if not supported:
            return gate._blocked("Single-use confirmation unavailable on this runtime.",
                                 pattern_key=kwargs["pattern_key"], description=kwargs["description"])
        kwargs["once_only"] = True
        return original(*args, **kwargs)

    ask._agentx_once = True
    gate._ask_human = ask


def register(ctx):
    from approval import gate
    install(gate)
