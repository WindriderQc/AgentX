"""Cancellable HTTP worker for streamed cloned voices.

Pocket TTS supplies the generator, sample rate and model identity. This module
has no model dependency and never loads an engine. Audio and request text are
never written to disk.
"""
from __future__ import annotations

import base64
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler
import json
from pathlib import Path
import queue
import re
import threading

import numpy as np


@dataclass
class Job:
    id: str
    text: str
    voice: str
    language: str = ""
    output: queue.Queue = field(default_factory=lambda: queue.Queue(maxsize=2))
    cancelled: threading.Event = field(default_factory=threading.Event)


ENDING_LOOKBACK = 1920   # 40 ms at 48 kHz, including any final silence
CLICK_FADE = 240         # 5 ms at 48 kHz
TAIL_SILENCE = 5760      # 120 ms at 48 kHz
LEAD_SILENCE = 3840      # 80 ms at 48 kHz, like Kokoro's pad: players start late on a fresh output
REFERENCE_RATE = 48000   # the durations above are counted at this rate


def at_rate(samples: int, rate: int) -> int:
    """The same duration at another sample rate."""
    return samples * rate // REFERENCE_RATE


def soften_ending(audio: np.ndarray, rate: int = REFERENCE_RATE) -> np.ndarray:
    """Soften a hard cut without treating quiet phonemes as trailing silence."""
    audio = audio.copy()
    if not audio.size:
        return audio
    end = audio.size
    # Generated padding can be exact silence or a quiet constant DC offset.
    # A varying final consonant may be much quieter than the preceding vowel.
    if abs(audio[-1]) <= 0.005:
        signal = np.flatnonzero(audio != audio[-1])
        if not signal.size:
            return audio
        end = int(signal[-1]) + 1
        if abs(audio[end - 1] - audio[-1]) <= 0.005:
            return audio
    size = min(max(1, at_rate(CLICK_FADE, rate)), end)
    envelope = 0.5 + 0.5 * np.cos(np.linspace(0, np.pi, size)) if size > 1 else 0
    audio[end - size:end] *= envelope
    audio[end:] = 0
    return audio


class Worker:
    def __init__(self, generate, voice: str, voices: dict[str, str] | None = None, *, soften_final: bool = True,
                 sample_rate: int = REFERENCE_RATE, model: str = "kyutai/pocket-tts", tag: str = "pocket", languages: tuple[str, ...] = ()):
        """``voice`` is the default id; ``voices`` maps every served id to its display name.
        ``sample_rate`` is the rate of the audio ``generate`` yields; ``model`` and ``tag``
        name the engine in ``/health`` and in the log. ``generate(text, voice, language)``
        yields one job's audio; ``language`` is the job's declared language code, or ``""``
        when the worker declares no languages."""
        self.generate = generate
        self.voice = voice
        self.voices = voices or {voice: voice}
        self.soften_final = soften_final
        self.sample_rate = sample_rate
        self.model = model
        self.tag = tag
        self.languages = tuple(language for language in languages if language in {"fr", "en"})
        self.ready = False
        self.pending = queue.Queue()
        self.active = {}
        self.lock = threading.Lock()

    def submit(self, payload):
        voice = payload.get("voice")
        if voice not in self.voices:
            raise ValueError("Unknown voice")
        text, request_id = payload.get("text"), payload.get("id")
        if not isinstance(text, str) or not text.strip() or not isinstance(request_id, str) or not request_id:
            raise ValueError("A request id and nonempty text are required")
        language = str(payload.get("language") or (self.languages[0] if self.languages else "")).lower().replace("_", "-").split("-")[0]
        if language and language not in self.languages:
            raise ValueError("The worker does not serve the requested language")
        job = Job(request_id, text, voice, language)
        with self.lock:
            if request_id in self.active:
                raise ValueError("Request already active")
            self.active[request_id] = job
        self.pending.put(job)
        return job

    def cancel(self, request_id):
        with self.lock:
            job = self.active.get(request_id)
            if job is not None:
                job.cancelled.set()

    @staticmethod
    def send(job, event):
        while not job.cancelled.is_set():
            try:
                job.output.put(event, timeout=0.02)
                return True
            except queue.Full:
                pass
        return False

    def execute(self, job):
        stream = None
        frames, total, generated_samples = 0, 0, 0
        try:
            if not self.send(job, dict(type="meta", protocol="voix-pcm-v1", sample_rate=self.sample_rate,
                                       encoding="f32le", channels=1, voice=job.voice)):
                return
            def emit(audio):
                nonlocal frames, total
                frames += 1
                total += audio.size
                return self.send(job, dict(type="audio", sequence=frames, samples=int(audio.size),
                                           pcm=base64.b64encode(audio.tobytes()).decode()))

            # Lead-in silence first: a player that has just resumed its output clipped the
            # first syllable (a greeting is often the first audio of a session).
            if not emit(np.zeros(at_rate(LEAD_SILENCE, self.sample_rate), dtype="<f4")):
                return
            stream = self.generate(job.text, job.voice, job.language)
            # Retain only the ending window, rather than a complete model chunk.
            # Most of the first generated chunk can reach playback immediately.
            pending = np.empty(0, dtype="<f4")
            retain = max(1, at_rate(ENDING_LOOKBACK, self.sample_rate)) if self.soften_final else 0
            while not job.cancelled.is_set():
                try:
                    chunk = next(stream)
                except StopIteration:
                    break
                audio = np.asarray(chunk, dtype="<f4").reshape(-1)
                if not audio.size or not np.isfinite(audio).all():
                    raise ValueError("Invalid generated audio")
                generated_samples += audio.size
                combined = np.concatenate((pending, audio)) if pending.size else audio
                ready = max(0, combined.size - retain)
                if ready and not emit(combined[:ready]):
                    return
                pending = combined[ready:].copy()
            if generated_samples and not job.cancelled.is_set():
                if pending.size and not emit(soften_ending(pending, self.sample_rate)):
                    return
                if not emit(np.zeros(at_rate(TAIL_SILENCE, self.sample_rate), dtype="<f4")):
                    return
            # Padding is transport audio, not evidence that the model spoke.
            if generated_samples and not job.cancelled.is_set():
                self.send(job, dict(type="done", frames=frames, samples=int(total)))
            elif not job.cancelled.is_set():
                self.send(job, dict(type="error", message="No audio generated"))
        except Exception as exc:
            # Log only the error class; model errors can contain private text.
            print(f"[{self.tag}] synthesis failed: {type(exc).__name__}", flush=True)
            self.send(job, dict(type="error", message="Synthesis failed"))
        finally:
            if stream is not None:
                stream.close()
            with self.lock:
                self.active.pop(job.id, None)


def handler_for(worker):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self, status, body):
            raw = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            if self.path != "/health":
                return self.respond(404, {"error": "Not found"})
            self.respond(200, dict(ready=worker.ready, model=worker.model, voice=worker.voice,
                                   voices=[{"id": key, "name": name} for key, name in worker.voices.items()],
                                   sample_rate=worker.sample_rate, streaming=True, languages=list(worker.languages)))

        def do_DELETE(self):
            prefix = "/v1/requests/"
            if not self.path.startswith(prefix):
                return self.respond(404, {"error": "Not found"})
            worker.cancel(self.path[len(prefix):])
            self.respond(200, {"ok": True})

        def do_POST(self):
            if self.path != "/v1/stream":
                return self.respond(404, {"error": "Not found"})
            if not worker.ready:
                return self.respond(503, {"error": "Voice is warming up"})
            try:
                payload = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
                job = worker.submit(payload)
            except (ValueError, TypeError, AttributeError):
                return self.respond(400, {"error": "Invalid speech request or voice"})
            try:
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson")
                self.send_header("Connection", "close")
                self.end_headers()
                while not job.cancelled.is_set():
                    try:
                        event = job.output.get(timeout=0.05)
                    except queue.Empty:
                        continue
                    self.wfile.write(json.dumps(event, separators=(",", ":")).encode() + b"\n")
                    self.wfile.flush()
                    if event["type"] in ("done", "error"):
                        return
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                job.cancelled.set()
                self.close_connection = True
    return Handler


VOICE_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def load_voices(directory) -> dict[str, dict]:
    """Read named audio references: ``<id>.wav`` and optional ``<id>.name``.

    Pocket clones from audio alone; transcript files beside a reference are
    ignored and never read.
    """
    voices = {}
    for wav in sorted(Path(directory).glob("*.wav")):
        if not VOICE_ID.match(wav.stem):
            continue
        label = wav.with_suffix(".name")
        name = label.read_text(encoding="utf-8").strip()[:80] if label.exists() else ""
        voices[wav.stem] = {
            "name": name or wav.stem,
            "options": {"reference_wav_path": str(wav)},
        }
    return voices
