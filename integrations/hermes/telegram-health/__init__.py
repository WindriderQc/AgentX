"""Observe successful getUpdates round trips, including empty long polls.

Installed only in a dedicated Hermes gateway. Read the existing adapter on
its event loop. Never start a poller, read a token or handle an update.
"""
import asyncio
from functools import wraps
from inspect import signature
import json
import logging
import os
from pathlib import Path
import tempfile
import time
import weakref

LOG = logging.getLogger("agentx.telegram_health")
SAMPLE_SECONDS = 5


def sample(adapter):
    progress = adapter._polling_last_progress_monotonic
    accepting = (adapter._polling_progress_accepting and not adapter._teardown_started
                 and not adapter._polling_network_error_count and not adapter.has_fatal_error
                 and not getattr(adapter, "_send_path_degraded", False))
    return {"pid": os.getpid(), "observedAt": time.time(),
            "progressAge": None if progress is None else time.monotonic() - progress,
            "accepting": bool(accepting)}


def publish(home, row):
    folder = home / "gateway"
    folder.mkdir(mode=0o700, exist_ok=True)
    if folder.is_symlink():
        raise ValueError("Unexpected health directory")
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        path = Path(tmp) / "telegram-poll.json"
        path.write_text(json.dumps(row, allow_nan=False))
        path.chmod(0o600)
        os.replace(path, folder / path.name)


async def monitor(ref, home):
    warned = False
    while (adapter := ref()) is not None:
        try:
            publish(home, sample(adapter))
            warned = False
        except Exception:
            if not warned:
                LOG.warning("Telegram progress unavailable. The native health check will expire.")
                warned = True
        if getattr(adapter, "_teardown_started", False):
            return
        del adapter
        await asyncio.sleep(SAMPLE_SECONDS)


def install(lifecycle, home):
    original = lifecycle._connect_adapter_bounded
    if getattr(original, "_agentx_polling", False) is True:
        return
    signature(original).bind(None, None, None, is_reconnect=False, initial=True)
    task = None

    @wraps(original)
    async def connect(self, adapter, platform, **kwargs):
        nonlocal task
        try:
            if getattr(platform, "value", platform) == "telegram":
                if task is not None:
                    task.cancel()
                task = asyncio.create_task(monitor(weakref.ref(adapter), home))
        except Exception:
            LOG.warning("Could not attach Telegram progress observation")
        return await original(self, adapter, platform, **kwargs)

    connect._agentx_polling = True
    lifecycle._connect_adapter_bounded = connect
    LOG.info("AgentX Telegram polling observer installed")


def register(ctx):
    from gateway.run_adapters import GatewayAdapterLifecycleMixin
    from hermes_constants import get_hermes_home
    install(GatewayAdapterLifecycleMixin, Path(get_hermes_home()))
