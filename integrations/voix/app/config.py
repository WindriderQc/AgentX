"""Speech service settings, read once from the environment (and a local .env)."""
from __future__ import annotations

import json
import math
import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv


# Only this service's own file: never the .env of the repository around it.
if not os.getenv("VOIX_SKIP_DOTENV"):
    load_dotenv(Path(__file__).resolve().parent.parent / ".env")

TTS_PROVIDERS = ("kokoro", "windows_sapi", "voxcpm")


def _get_bool(name: str, default: bool) -> bool:
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def _get_int(name: str, default: int) -> int:
    value = os.getenv(name)
    if value is None or not value.strip():
        return default
    return int(value)


def _get_float(name: str, default: float) -> float:
    value = os.getenv(name)
    if value is None or not value.strip():
        return default
    return float(value)


@dataclass(frozen=True)
class Settings:
    # Default language of a request that names none (recognition warm-up, Pocket TTS).
    voix_language: str
    voix_startup_warmup: bool
    # Recognition (faster-whisper).
    whisper_model: str
    whisper_device: str
    whisper_compute_type: str
    whisper_cpu_fallback: bool
    whisper_vad_threshold: float
    whisper_hotwords: str
    whisper_initial_prompt: str
    # Instance-provided transcript corrections (a JSON file outside the repository).
    stt_corrections_path: str
    # Synthesis.
    tts_provider: str
    tts_output_rate: int
    kokoro_voice: str
    kokoro_language: str
    kokoro_onnx_provider: str
    kokoro_pad_ms: int
    kokoro_model_path: str
    kokoro_voices_path: str
    windows_sapi_voice: str
    windows_sapi_rate: int
    voxcpm_base_url: str = ""
    voxcpm_voice: str = "nestor-a"
    voxcpm_voice_name: str = "Voice A · Pocket TTS"
    voxcpm_timeout_seconds: float = 60.0
    # One active synthesis engine; old client choices migrate without running another engine.
    tts_pocket_only: bool = False
    tts_voice_aliases: dict[str, str] = field(default_factory=dict)
    # Matches the browser proxy's existing default request budget. This bounds
    # waiting only; it does not interrupt an already running native decoder.
    whisper_queue_timeout_seconds: float = 120.0
    # CPU decoding only; zero preserves faster-whisper's thread default.
    whisper_cpu_threads: int = 0
    whisper_single_pass: bool = False

    def validate(self) -> None:
        if self.whisper_cpu_threads < 0:
            raise ValueError("WHISPER_CPU_THREADS must be non-negative")
        if not math.isfinite(self.whisper_queue_timeout_seconds) or self.whisper_queue_timeout_seconds <= 0:
            raise ValueError("WHISPER_QUEUE_TIMEOUT_SECONDS must be finite and positive")
        if not 0 < self.whisper_vad_threshold < 1:
            raise ValueError("WHISPER_VAD_THRESHOLD must be between 0 and 1")
        if self.tts_provider not in TTS_PROVIDERS:
            raise ValueError(f"TTS_PROVIDER must be one of {sorted(TTS_PROVIDERS)}")
        if self.tts_output_rate <= 0:
            raise ValueError("TTS_OUTPUT_RATE must be positive")
        if self.voxcpm_timeout_seconds <= 0:
            raise ValueError("VOXCPM_TIMEOUT_SECONDS must be positive")
        if not isinstance(self.tts_voice_aliases, dict) or any(
            not isinstance(key, str) or key.split("|", 1)[0] not in TTS_PROVIDERS
            or "|" not in key or not isinstance(value, str) or not value
            or len(value) > 120 or any(ord(char) < 32 for char in key + value)
            for key, value in self.tts_voice_aliases.items()
        ):
            raise ValueError("TTS_VOICE_ALIASES must map provider|old-voice to a new voice id")
        if self.tts_pocket_only and (self.tts_provider != "voxcpm" or not self.voxcpm_base_url):
            raise ValueError("Pocket-only synthesis requires TTS_PROVIDER=voxcpm and VOXCPM_BASE_URL")


def load_settings() -> Settings:
    settings = Settings(
        voix_language=os.getenv("VOIX_LANGUAGE", "fr"),
        voix_startup_warmup=_get_bool("VOIX_STARTUP_WARMUP", True),
        whisper_model=os.getenv("WHISPER_MODEL", "large-v3-turbo"),
        whisper_device=os.getenv("WHISPER_DEVICE", "cuda"),
        whisper_compute_type=os.getenv("WHISPER_COMPUTE_TYPE", "float16"),
        whisper_single_pass=_get_bool("WHISPER_SINGLE_PASS", False),
        whisper_cpu_threads=_get_int("WHISPER_CPU_THREADS", 0),
        whisper_queue_timeout_seconds=_get_float("WHISPER_QUEUE_TIMEOUT_SECONDS", 120.0),
        whisper_cpu_fallback=_get_bool("WHISPER_CPU_FALLBACK", True),
        whisper_vad_threshold=_get_float("WHISPER_VAD_THRESHOLD", 0.85),
        # Product names only. An instance adds its own names (people, places)
        # through its external environment, never in this repository.
        whisper_hotwords=os.getenv("WHISPER_HOTWORDS", "Nestor, AgentX, OpenClaw, VoiX").strip(),
        whisper_initial_prompt=os.getenv(
            "WHISPER_INITIAL_PROMPT",
            "Conversation en français québécois avec Nestor. "
            "Noms propres : Nestor, AgentX, OpenClaw et VoiX.",
        ).strip(),
        stt_corrections_path=os.getenv("VOIX_STT_CORRECTIONS_PATH", "").strip(),
        tts_provider=os.getenv("TTS_PROVIDER", "kokoro").strip().lower().replace("-", "_"),
        tts_output_rate=_get_int("TTS_OUTPUT_RATE", 24000),
        kokoro_voice=os.getenv("KOKORO_VOICE", "af_sarah"),
        kokoro_language=os.getenv("KOKORO_LANGUAGE", "fr-fr"),
        kokoro_onnx_provider=os.getenv("ONNX_PROVIDER", "CPUExecutionProvider"),
        kokoro_pad_ms=_get_int("KOKORO_PAD_MS", 60),
        kokoro_model_path=os.getenv("KOKORO_MODEL_PATH", ""),
        kokoro_voices_path=os.getenv("KOKORO_VOICES_PATH", ""),
        windows_sapi_voice=os.getenv("WINDOWS_SAPI_VOICE", ""),
        windows_sapi_rate=_get_int("WINDOWS_SAPI_RATE", 0),
        voxcpm_base_url=os.getenv("VOXCPM_BASE_URL", "").strip().rstrip("/"),
        voxcpm_voice=os.getenv("VOXCPM_VOICE", "nestor-a").strip(),
        voxcpm_voice_name=os.getenv("VOXCPM_VOICE_NAME", "").strip() or "Voice A · Pocket TTS",
        voxcpm_timeout_seconds=_get_float("VOXCPM_TIMEOUT_SECONDS", 60.0),
        tts_pocket_only=_get_bool("TTS_POCKET_ONLY", False),
        tts_voice_aliases=json.loads(os.getenv("TTS_VOICE_ALIASES", "{}")),
    )
    settings.validate()
    return settings


settings = load_settings()
