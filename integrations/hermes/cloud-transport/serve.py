"""Serve a single Hermes profile through its native standalone API adapter.

The gateway's canonical session worker can omit provider/model on unlocked
API runs. The standalone adapter records the serving agent's actual pair,
including after a provider switch. Core owns consultation continuity.
"""
import asyncio
import os
from pathlib import Path
import signal

from dotenv import load_dotenv


async def serve():
    load_dotenv(Path(os.environ["HERMES_HOME"]) / ".env", override=False)
    from hermes_cli.config import load_config
    from gateway.config import PlatformConfig
    from gateway.status import publish_runtime_status, write_runtime_status
    from gateway.platforms.api_server import APIServerAdapter
    from tools.mcp.manager import discover_mcp_tools, shutdown_all_managers

    profile = load_config()
    api = profile["gateway"]["api_server"]
    if not api.get("enabled") or not os.environ.get("API_SERVER_KEY"):
        raise RuntimeError("An authenticated API profile is required")
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    adapter = APIServerAdapter(PlatformConfig(enabled=True, extra=api))
    try:
        loaded = await asyncio.to_thread(discover_mcp_tools)
        if profile.get("mcp_servers") and not loaded:
            raise RuntimeError("No profile tools discovered")
        if not await adapter.connect():
            raise RuntimeError("Hermes API unavailable")
        # With no messaging runner, this process owns the listener lifecycle.
        while not stop.is_set():
            if not adapter.is_connected:
                raise RuntimeError("Hermes API listener stopped")
            publish_runtime_status(gateway_state="running", active_agents=adapter._active_structured_run_count())
            try:
                await asyncio.wait_for(stop.wait(), 5)
            except asyncio.TimeoutError:
                pass
    finally:
        await adapter.disconnect()
        await asyncio.to_thread(shutdown_all_managers)
        await asyncio.to_thread(write_runtime_status, gateway_state="stopped", active_agents=0)


if __name__ == "__main__":
    asyncio.run(serve())
