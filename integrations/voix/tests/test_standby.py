"""No network, audio hardware, models or GPU required."""
import asyncio
from types import SimpleNamespace

import pytest
import uvicorn

from app.standby import IdleServer, TRANSCRIBE, configure, recognition_only


def test_standby_cannot_load_gpu_or_fetch_an_uninstalled_model(tmp_path):
    env = dict(VOIX_STT_CLIENT_IP="127.0.0.1", WHISPER_MODEL=str(tmp_path),
               WHISPER_DEVICE="cuda", VOIX_STARTUP_WARMUP="true")
    with pytest.raises(ValueError):
        configure(env)
    for item in ["model.bin", "config.json", "tokenizer.json"]:
        (tmp_path / item).touch()
    caller, idle = configure(env)
    assert str(caller) == "127.0.0.1" and idle == 90
    assert env["WHISPER_DEVICE"] == "cpu"
    assert env["WHISPER_COMPUTE_TYPE"] == "int8"
    assert env["HF_HUB_OFFLINE"] == "1"
    assert env["WHISPER_SINGLE_PASS"] == "true"
    assert env["VOIX_STARTUP_WARMUP"] == "false"
    for invalid in ["9", "-1", "inf", "3601"]:
        with pytest.raises(ValueError):
            configure(dict(env, VOIX_STT_IDLE_SECONDS=invalid))


@pytest.mark.parametrize("method,path,peer,expected", [
    ("POST", TRANSCRIBE, "127.0.0.1", 200),
    ("POST", TRANSCRIBE + "/controls", "127.0.0.1", 200),
    ("GET", TRANSCRIBE, "127.0.0.1", 404),
    ("POST", "/config", "127.0.0.1", 404),
    ("GET", "/health", "127.0.0.1", 404),
    ("POST", "/api/stt/warm", "127.0.0.1", 404),
    ("POST", TRANSCRIBE, "127.0.0.2", 403),
    ("POST", TRANSCRIBE, None, 403),
])
def test_only_core_can_post_audio_to_the_canonical_route(method, path, peer, expected):
    from ipaddress import ip_address
    events = []

    async def send(event):
        events.append(event)

    async def app(scope, receive, send):
        assert scope["path"] == TRANSCRIBE and scope["raw_path"] == TRANSCRIBE.encode()
        assert receive is source
        await send({"type": "http.response.start", "status": 200})

    source = object()
    request = {"client": (peer, 1234) if peer else None, "method": method, "path": path,
               "headers": [(b"x-forwarded-for", b"127.0.0.1")]}
    handle = recognition_only(ip_address("127.0.0.1"), app)
    asyncio.run(handle(request, source, send))
    assert events[0]["status"] == expected


def test_expiry_waits_for_connections_tasks_and_short_completed_requests():
    server = IdleServer(uvicorn.Config("test:unused"), idle_seconds=60)
    server.last_busy = 0
    server.server_state = state = SimpleNamespace(connections={1}, tasks=set(), total_requests=0)
    assert not server.idle(100)
    state.connections.clear()
    state.tasks.add(2)
    assert not server.idle(200)
    state.tasks.clear()
    state.total_requests += 1
    assert not server.idle(261)
    assert not server.idle(320)
    assert server.idle(321)


def test_standby_does_not_run_extra_temperature_passes(monkeypatch):
    from dataclasses import replace
    from app.stt import whisper
    monkeypatch.setattr(whisper, "settings", replace(whisper.settings, whisper_single_pass=True))

    def transcribe(audio, **opts):
        assert opts["beam_size"] == 5
        assert opts["temperature"] == 0.0
        assert opts["no_repeat_ngram_size"] == 5
        assert opts["language"] == "fr" and opts["vad_filter"]
        return iter([]), SimpleNamespace(duration_after_vad=0, language="fr")

    assert whisper._run(SimpleNamespace(transcribe=transcribe), b"", "fr", vad_filter=True) == ""
