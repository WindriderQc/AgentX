"""Socket-activated CPU transcription only. Run with python -m app.standby."""
from __future__ import annotations

import ipaddress
import os
from pathlib import Path
import socket
import time

import uvicorn

TRANSCRIBE = "/v1/audio/transcriptions"
PATHS = frozenset((TRANSCRIBE, TRANSCRIBE + "/controls"))


def configure(env):
    # No implicit downloads, CUDA probes, synthesis engines or startup warmup.
    allowed = ipaddress.ip_address(env["VOIX_STT_CLIENT_IP"])
    idle = int(env.get("VOIX_STT_IDLE_SECONDS", "90"))
    if not 10 <= idle <= 3600:
        raise ValueError("VOIX_STT_IDLE_SECONDS must be between 10 and 3600")
    model = Path(env["WHISPER_MODEL"])
    if not all((model / f).is_file() for f in ("model.bin", "config.json", "tokenizer.json")):
        raise ValueError("The standby requires an installed local recognition directory")
    env.update(WHISPER_DEVICE="cpu", WHISPER_COMPUTE_TYPE="int8", CUDA_VISIBLE_DEVICES="",
               HF_HUB_OFFLINE="1", VOIX_STARTUP_WARMUP="false", WHISPER_SINGLE_PASS="true")
    return allowed, idle


def recognition_only(allowed, application):
    """Expose the normal recognition handler, including its admission and cancellation."""
    async def dispatch(scope, receive, send):
        client = scope.get("client")
        if not client or ipaddress.ip_address(client[0]) != allowed:
            status = 403
        elif scope["path"] not in PATHS or scope["method"] != "POST":
            status = 404
        else:
            # With no optional control grammar, preserve the full utterance.
            return await application({**scope, "path": TRANSCRIBE, "raw_path": TRANSCRIBE.encode()}, receive, send)
        await send({"type": "http.response.start", "status": status, "headers": [(b"connection", b"close")]})
        await send({"type": "http.response.body", "body": b""})

    return dispatch


class IdleServer(uvicorn.Server):
    """Drain idle workers. The socket manager keeps the listening descriptor."""
    def __init__(self, config, idle_seconds):
        super().__init__(config)
        self.idle_seconds = idle_seconds
        self.last_busy = time.monotonic()
        self.completed = 0

    def idle(self, now):
        state = self.server_state
        if state.connections or state.tasks or self.completed != state.total_requests:
            self.last_busy, self.completed = now, state.total_requests
            return False
        return now - self.last_busy >= self.idle_seconds

    async def on_tick(self, counter):
        return await super().on_tick(counter) or self.idle(time.monotonic())


def main():
    if os.environ.get("LISTEN_PID") != str(os.getpid()) or os.environ.get("LISTEN_FDS") != "1":
        raise RuntimeError("A single systemd listening socket is required")
    allowed, idle = configure(os.environ)
    # Import the shared application only after fixing the CPU and offline settings.
    from app.service import app
    config = uvicorn.Config(recognition_only(allowed, app), interface="asgi3", workers=1,
                            lifespan="off", proxy_headers=False, access_log=False, ws="none",
                            timeout_keep_alive=2)
    with socket.socket(fileno=3) as listener:
        IdleServer(config, idle).run(sockets=[listener])


if __name__ == "__main__":
    main()
