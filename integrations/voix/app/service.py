"""Speech service: local transcription and synthesis for AgentX Core.

The service only turns audio into text and text into audio. It owns no
conversation, memory, microphone or speaker: spoken conversation runs in the
Household page, and Core owns the turn. Requests are stateless apart from the
speech choices (engine and voices) an operator may save through /config.
"""
from __future__ import annotations

import asyncio
import io
import logging
import re
import time
import wave
from contextlib import asynccontextmanager
from functools import partial
from pathlib import Path

import numpy as np
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.datastructures import UploadFile

from app import warmup
from app.audio_upload import audio_form
from app.config import TTS_PROVIDERS, settings
from app.runtime import RuntimeConfig, static_settings
from app.stt.whisper import RecognitionUnavailable
from app.stt.requests import RecognitionBusy, RecognitionCancelled, cancellation, check_cancelled
from app.stt.admission import recognition_lane
from app.tts import preferences as speech_preferences
from app.tts import provider as tts

VERSION = "3.0.0"
WEB_DIR = Path(__file__).parent / "web"
TTS_RESPONSE_FORMATS = {
    "wav": ("WAV", "audio/wav", None),
    "mp3": ("MP3", "audio/mpeg", None),
    "flac": ("FLAC", "audio/flac", None),
    "ogg": ("OGG", "audio/ogg", "VORBIS"),
    "opus": ("OGG", "audio/ogg", "OPUS"),
}
_LOG = logging.getLogger(__name__)

# The live speech choices, and the reason saved ones could not be read (if any).
speech = RuntimeConfig.from_settings()
speech_preferences_error = speech_preferences.load(speech)
_warmup_task: asyncio.Task | None = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global _warmup_task
    if settings.voix_startup_warmup:
        _warmup_task = asyncio.create_task(warmup.run(speech.tts_provider))
    else:
        warmup.mark("disabled")
    try:
        yield
    finally:
        if _warmup_task is not None and not _warmup_task.done():
            _warmup_task.cancel()
        _warmup_task = None


app = FastAPI(title="VoiX", version=VERSION, lifespan=lifespan)
from app.long_transcription import router as long_transcription_router
app.include_router(long_transcription_router)


@app.exception_handler(RecognitionBusy)
async def recognition_busy(_request: Request, _error: RecognitionBusy) -> JSONResponse:
    return JSONResponse({"error": "Speech recognition is busy. Try again shortly.",
                         "code": "STT_BUSY"}, status_code=503, headers={"Retry-After": "1"})


@app.exception_handler(RecognitionCancelled)
async def recognition_cancelled(_request: Request, _error: RecognitionCancelled) -> Response:
    return Response(status_code=499)


@app.exception_handler(RecognitionUnavailable)
async def recognition_unavailable(_request: Request, _error: RecognitionUnavailable) -> JSONResponse:
    # Core can retry its existing stateless backup. Never expose decoder errors,
    # private upload paths or a speculative transcript in an availability reply.
    return JSONResponse({"error": "GPU speech recognition is temporarily unavailable.",
                         "code": "STT_GPU_UNAVAILABLE"}, status_code=503)


# ======================= health / discovery =======================

@app.get("/health")
def health() -> dict:
    from app.stt import whisper

    recognition = whisper.backend_status()
    return {
        "status": "degraded" if recognition["degraded"] else "ok",
        "version": VERSION,
        # No native conversation exists in this service. Callers written for the
        # earlier service read this flag, so it stays, always false.
        "running": False,
        "warmup": warmup.snapshot(),
        "recognition": recognition,
    }


@app.get("/api/health")
def api_health() -> dict:
    return health()


@app.get("/version")
def version() -> dict:
    return {"version": VERSION}


@app.get("/v1/models")
def models() -> dict:
    from app.stt import whisper

    return {
        "object": "list",
        "data": [{
            "id": settings.whisper_model,
            "object": "model",
            "owned_by": "voix",
            "type": "whisper",
            **whisper.backend_status(),
            "configured_device": settings.whisper_device,
            "configured_compute_type": settings.whisper_compute_type,
            "language": settings.voix_language,
        }],
        "default": settings.whisper_model,
    }


@app.get("/api/voices")
async def voice_catalog() -> dict:
    from app.tts.catalog import catalog

    return await asyncio.to_thread(catalog)


@app.get("/assets/voice-audio.js")
def voice_audio_script() -> FileResponse:
    return FileResponse(WEB_DIR / "voice-audio.js", media_type="application/javascript")


# ======================= speech settings =======================

def update_config(data: dict) -> list[str]:
    """Validate the whole edit, save it when asked, then apply it."""
    candidate = speech.snapshot()
    candidate.update(data)
    if data.get("persist"):
        speech_preferences.save(candidate)
    return speech.update(data)


@app.get("/config")
def get_config() -> dict:
    return {
        "config": speech.to_dict(),
        "static": static_settings(),
        "running": False,
        "speech_preferences": {"fields": list(speech_preferences.FIELDS),
                               "error": speech_preferences_error},
        "restart_note": "Models require a restart. Speech choices can be saved across restarts.",
    }


@app.post("/config")
async def post_config(request: Request) -> Response:
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "A JSON object is required"}, status_code=400)
    data = body if isinstance(body, dict) else {}
    try:
        changed = update_config(data)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except OSError:
        return JSONResponse({"error": "Speech preferences could not be saved"}, status_code=503)
    return JSONResponse({"changed": changed, "config": speech.to_dict(),
                         "speech_preferences_saved": bool(data.get("persist")),
                         "applies": "immediately"})


# ======================= recognition =======================

def recognition_metadata(requested_model: str, effective_model: str | None = None, *, text=None) -> dict:
    """An API model hint does not select a different loaded recognizer."""
    actual = effective_model or settings.whisper_model
    evidence = getattr(text, "evidence", None)
    return {"model": actual, "effectiveModel": actual, "requestedModel": requested_model or None,
            **({"recognition": evidence} if evidence else {})}


@app.post("/v1/audio/transcriptions")
async def transcriptions(request: Request) -> Response:
    with recognition_lane.admit() as admission:
        return await _transcriptions(request, admission)


async def _transcriptions(request: Request, admission) -> Response:
    async with audio_form(request) as form:
        file = form.get("file")
        if not isinstance(file, UploadFile):
            return JSONResponse({"error": "audio file is required"}, status_code=422)
        filename = file.filename
        raw = await file.read()
        model, language, response_format = (
            str(form.get(key) or "") for key in ("model", "language", "response_format"))
    if not raw:
        return JSONResponse({"error": "empty audio"}, status_code=400)
    # Uploaded audio belongs to its caller: an omitted language means automatic
    # detection, not the service default. Household sends fr-en for its
    # bilingual selector.
    selected_language = language or "auto"
    async with cancellation(request) as cancel:
        text, ms = await recognition_lane.run(partial(
            _transcribe_bytes, raw, filename, selected_language, cancel=cancel,
            video_actions=request.headers.get("X-AgentX-Video-Actions"),
            video_vocabulary=request.headers.get("X-AgentX-Video-Vocabulary")),
            cancel=cancel, admission=admission, queue_timeout=settings.whisper_queue_timeout_seconds)
    # Operational timing has no transcript, filename or audio content.
    _LOG.info("Audio upload transcribed: recognition_id=%s bytes=%d stt_ms=%d", cancel.request_id, len(raw), round(ms))
    if str(response_format or "json").strip().lower() == "text":
        return Response(content=text, media_type="text/plain; charset=utf-8")
    return JSONResponse({
        "text": text,
        "recognitionId": cancel.request_id,
        "language": selected_language,
        # Whisper's own decision lets the caller keep one voice for the reply.
        "detectedLanguage": getattr(text, "language", "") or None,
        **recognition_metadata(model, text=text),
        "sttMs": round(ms),
    })


@app.post("/api/preload-stt")
async def preload_stt() -> dict:
    from app.stt import whisper as stt

    info = await recognition_lane.run(stt.preload_model, queue_timeout=settings.whisper_queue_timeout_seconds)
    return {"ok": True, **info}


@app.post("/api/stt/warm")
async def warm_stt() -> dict:
    """Run the recognition model once for a caller that knows an utterance is coming."""
    from app.stt import whisper as stt

    warm_ms = await recognition_lane.run(stt.warm, queue_timeout=settings.whisper_queue_timeout_seconds)
    if warm_ms is None:
        return {"warmed": False}
    # Operational timing only: the run decodes silence and its text is discarded.
    _LOG.info("STT warmed: warm_ms=%d", round(warm_ms))
    return {"warmed": True, "warmMs": round(warm_ms)}


# ======================= synthesis =======================

async def speech_request_profile(body: dict) -> dict:
    """Resolve the engine, language and voice of one request.

    A request names its own engine, language and voice. With ``native_defaults``
    it asks for the service's saved choices instead: the default language, and
    the voice saved for that language on the selected engine.
    """
    requested = str(body.get("tts_provider") or speech.tts_provider).strip().lower().replace("-", "_")
    if requested not in TTS_PROVIDERS:
        raise ValueError("Unknown synthesis provider")
    language, voice = body.get("language"), body.get("voice")
    if settings.tts_pocket_only and requested != settings.tts_provider:
        # Old tabs and saved personas may name a retired engine. A voice alias
        # migrates its timbre; otherwise use the active engine's default voice.
        # This is a migration, never a retry or a fallback to another engine.
        voice = settings.tts_voice_aliases.get(f"{requested}|{voice or ''}", "")
        requested = settings.tts_provider
    selected = tts.provider_name(requested)
    if body.get("native_defaults"):
        language = language or speech.language
        if not voice and selected == speech.tts_provider:
            voice = getattr(speech, "tts_voice_" + language[:2], "")
    return await asyncio.to_thread(tts.resolve, selected, language=language, voice=voice)


async def _resolved_profile(body: dict) -> dict | JSONResponse:
    try:
        return await speech_request_profile(body)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except tts.VoiceUnavailable as exc:
        # The caller chooses another voice; the service never substitutes one.
        return JSONResponse({"error": str(exc)}, status_code=503)


async def _synthesized_file(body: dict, text: str, response_format: str) -> Response:
    """One complete audio file, with the applied engine, voice and language in headers."""
    from app.tts.transport import headers

    invalid = _audio_format_error(response_format)
    if invalid is not None:
        return invalid
    profile = await _resolved_profile(body)
    if isinstance(profile, JSONResponse):
        return profile
    synthesis = partial(tts.synthesize, text, profile["provider"],
                        language=profile.get("language"), voice=profile.get("voice"))
    samples, sample_rate, _ = await asyncio.get_running_loop().run_in_executor(None, synthesis)
    response = _audio_response(samples, sample_rate, response_format)
    response.headers.update(headers(profile))
    return response


@app.post("/api/tts")
async def api_tts(request: Request) -> Response:
    body = await _read_request_data(request)
    text = str(body.get("text") or "").strip()
    if not text:
        return JSONResponse({"error": "text is required"}, status_code=400)
    return await _synthesized_file(body, text, body.get("response_format", "wav"))


@app.post("/v1/audio/speech")
async def openai_speech(request: Request) -> Response:
    body = await _read_request_data(request)
    text = str(body.get("input") or body.get("text") or "").strip()
    if not text:
        return JSONResponse({"error": "input is required"}, status_code=400)
    return await _synthesized_file(body, text, body.get("response_format", "mp3"))


@app.post("/api/tts/stream")
async def stream_speech(request: Request) -> Response:
    from app.tts.transport import headers, pcm_events

    body = await _read_request_data(request)
    text = str(body.get("text") or "").strip()
    if not text:
        return JSONResponse({"error": "text is required"}, status_code=400)
    profile = await _resolved_profile(body)
    if isinstance(profile, JSONResponse):
        return profile
    return StreamingResponse(pcm_events(text, profile), media_type="application/x-ndjson",
                             headers=headers(profile))


@app.post("/diagnostics/tts-smoke")
async def diagnostics_tts_smoke(request: Request) -> dict:
    body = await _read_request_data(request)
    text = str(body.get("text") or "Bonjour, ceci est un test de synthese locale.").strip()
    started = time.perf_counter()
    samples, sample_rate, tts_ms = await asyncio.get_running_loop().run_in_executor(
        None, tts.synthesize, text, speech.tts_provider)
    total_ms = (time.perf_counter() - started) * 1000.0
    return {
        "ok": True,
        "provider": tts.provider_name(speech.tts_provider),
        "text": text,
        "chars": len(text),
        "bytes": int(np.asarray(samples).nbytes),
        "sampleRate": sample_rate,
        "timings": {"tts_ms": round(tts_ms), "total_ms": round(total_ms)},
    }


# ======================= helpers =======================

async def _read_request_data(request: Request) -> dict:
    """A JSON object or a form, as a dict; anything else is an empty request."""
    content_type = request.headers.get("content-type", "")
    if "application/x-www-form-urlencoded" in content_type or "multipart/form-data" in content_type:
        return dict(await request.form())
    try:
        body = await request.json()
        return body if isinstance(body, dict) else {}
    except Exception:
        return dict(await request.form())


def _audio_format_error(response_format: str) -> JSONResponse | None:
    if str(response_format or "wav").strip().lower() in TTS_RESPONSE_FORMATS:
        return None
    return JSONResponse(
        {"error": f"Unsupported response_format '{response_format}'. "
                  f"Supported: {sorted(TTS_RESPONSE_FORMATS)}"},
        status_code=400,
    )


def _audio_response(samples: np.ndarray, sample_rate: int, response_format: str = "wav") -> Response:
    import soundfile as sf

    format_name, media_type, subtype = TTS_RESPONSE_FORMATS[str(response_format or "wav").strip().lower()]
    buffer = io.BytesIO()
    options = {"format": format_name, **({"subtype": subtype} if subtype else {})}
    sf.write(buffer, samples, sample_rate, **options)
    return Response(content=buffer.getvalue(), media_type=media_type)


def _level_video_speech(raw: bytes, rate: int, samples: bytes) -> bytes:
    """Lift a quiet, isolated utterance without cutting its consonants or bypassing VAD."""
    pcm = np.frombuffer(samples, dtype="<i2").astype(np.float32) / 32768
    peak = np.max(np.abs(pcm))
    if not .05 <= peak < .4:
        return raw
    # Require at least 100 ms of signal above a distinctly quieter background.
    width = rate // 100
    frames = pcm[:len(pcm) // width * width].reshape(-1, width)
    if len(frames) < 12:
        return raw
    level = np.std(frames, axis=1)
    if np.count_nonzero(level >= max(.01, np.percentile(level, 10) * 5)) < 10:
        return raw

    out = io.BytesIO()
    with wave.open(out, "wb") as audio:
        audio.setparams((1, 2, rate, 0, "NONE", ""))
        audio.writeframes(np.rint(pcm * (.8 * 32768 / peak)).astype("<i2").tobytes())
    return out.getvalue()


def _video_input(raw: bytes, actions: str | None) -> tuple[bytes, str | None]:
    """Only a brief mono PCM turn gets Core's playback capability names."""
    if not actions or len(actions) > 160 or not re.fullmatch(r"[a-z][a-zA-Z]{0,23}(?:,[a-z][a-zA-Z]{0,23}){0,11}", actions):
        return raw, None
    from app.stt.french_review import pcm_clip

    clip = pcm_clip(raw)
    if clip is None or len(clip[1]) > 2.4 * clip[0] * 2:
        return raw, None
    names = [re.sub(r"([A-Z])", r" \1", name).lower() for name in actions.split(",")]
    return _level_video_speech(raw, *clip), "Video player: " + ", ".join(names) + "."


def _detector_input(leveled, *, slower=False):
    """Only the speech detector needs the lead-in. Keep both dictation inputs aligned."""
    from app.stt.french_review import pcm_clip
    rate, samples = pcm_clip(leveled)
    if slower:
        rate = round(rate / 1.2)
    out = io.BytesIO()
    with wave.open(out, "wb") as audio:
        audio.setparams((1, 2, rate, 0, "NONE", ""))
        audio.writeframes(bytes(2 * round(rate * .025)) + samples)
    return out.getvalue()


def _video_words(vocabulary):
    if not vocabulary or len(vocabulary) > 419 or not re.fullmatch(r"[a-z]{2,20}(?:,[a-z]{2,20}){0,19}", vocabulary):
        return set()
    return set(vocabulary.split(","))


def _video_guide_echo(text, vocabulary, raw):
    """A single short burst can make the decoder recite two adjacent guide terms."""
    evidence = getattr(text, "evidence", {})
    if (getattr(text, "language", None) != "fr" or evidence.get("segments") != 1
            or evidence.get("avgLogProbability", 0) > -.5):
        return None
    pair = re.fullmatch(r"([a-z]+), +([a-z]+)", text.casefold().strip(" .!?"))
    if not pair or f",{pair[1]},{pair[2]}," not in f",{vocabulary},":
        return None

    # Leave a real sequence of instructions intact. Examine the signal
    # span rather than upload length, which includes the end-of-turn wait.
    from app.stt.french_review import pcm_clip
    rate, samples = pcm_clip(raw)
    width = rate // 100
    pcm = np.frombuffer(samples, dtype="<i2").astype(np.float32)
    frames = pcm[:len(pcm) // width * width].reshape(-1, width)
    levels = np.std(frames, axis=1)
    active = np.flatnonzero(levels > levels.max() * .1)
    # In 10 ms frames require 100–450 ms of speech with no extended gap.
    if len(active) >= 10 and active[-1] - active[0] < 45 and np.diff(active).max() <= 8:
        return pair[1]
    return None


def _batch_video_words(recordings, words, guide, evidence, cancel):
    from difflib import SequenceMatcher
    from app.stt.whisper import review_video

    started = time.perf_counter()
    try:
        alternatives = review_video(recordings, cancel)
    finally:
        evidence["videoReviewMs"] = round((time.perf_counter() - started) * 1000)
    check_cancelled(cancel)
    if len(alternatives) != len(recordings):
        return None
    readings = [re.findall(r"\w+", phrase.casefold()) for phrase in alternatives]
    candidate = readings[0]
    if len(candidate) != len(words) or not set(candidate) <= guide or candidate != readings[-1]:
        return None
    # Unlike the independent CPU recognizer, these views share the primary
    # model. Require matching context and only repair a single non-guide word.
    changed = [(a, b) for a, b in zip(words, candidate) if a != b]
    if len(changed) != 1:
        return None
    source, replacement = changed[0]
    if source in guide or min(len(source), len(replacement)) < 4:
        return None
    # Acoustic agreement alone must not replace a completely different word.
    if SequenceMatcher(None, source, replacement).ratio() < .65:
        return None
    return candidate


def _review_video(raw, text, vocabulary, cancel, *, original=None):
    """Compare uncertain short dictation with unprompted French speech recognition."""
    review = getattr(app.state, "french_dictation_review", None)
    evidence = getattr(text, "evidence", {})
    guide = _video_words(vocabulary)
    if not guide or not review or evidence.get("segments") != 1 or evidence.get("avgLogProbability", 0) > -.5:
        return text

    words = re.findall(r"\w+", text.casefold())
    if not 2 <= len(words) <= 4 or set(words) <= guide:
        return text

    from app.stt.french_review import open_words, pcm_clip
    clip = pcm_clip(raw)
    if not clip:
        return text
    # Both passes use open dictation. Never offer command alternatives.
    # An isolated low-level turn can use agreement at two different gains
    # instead of relying on the score at a single gain.
    other = pcm_clip(original) if original is not None and original != raw else None
    paired = other is not None and other != clip
    candidate = None
    try:
        if evidence.get("device") == "cuda":
            # A busy or inconclusive batch must not start a second CPU review.
            recordings = (raw, original) if paired else (raw,)
            candidate = _batch_video_words(recordings, words, guide, evidence, cancel)
            if not candidate:
                return text
        else:
            for view in ([clip, other] if paired else [clip]):
                check_cancelled(cancel)
                heard = open_words(review.model, review.factory, *view)
                check_cancelled(cancel)
                if len(heard) != len(words) or not all(row.get("conf", 0) >= (.55 if paired else .9) for row in heard):
                    return text
                current = [row["word"] for row in heard]
                if not set(current) <= guide or (candidate is not None and current != candidate):
                    return text
                candidate = current
    except RecognitionCancelled:
        raise
    except RuntimeError:
        check_cancelled(cancel)
        return text

    # Never reverse an already recognized player term. Only paired evidence
    # can resolve disagreement on short function words in the French guide.
    if any(a in guide and a != b and (not paired or len(a) > 2 or len(b) > 2)
           for a, b in zip(words, candidate)):
        return text
    value = " ".join(candidate)
    result = type(text)(value)
    result.__dict__.update(vars(text))
    result.evidence = dict(evidence, normalizationChanged=True, videoAcousticReview=True)
    if len(getattr(text, "segments", [])) == 1:
        result.segments = [{**text.segments[0], "text": value}]
    return result


def _transcribe_bytes(raw: bytes, filename: str | None, language: str | None, *, cancel=None,
                      video_actions: str | None = None, video_vocabulary: str | None = None) -> tuple[str, float]:
    """Decode and transcribe an upload in memory; it never reaches the disk."""
    from app.stt import whisper as stt

    # Whisper takes a language code. The HTTP response keeps the caller's locale.
    if language and language.strip().lower().replace("_", "-") == "fr-ca":
        language = "fr"
    original = raw
    options = {"cancel": cancel} if cancel is not None else {}
    guide = _video_words(video_vocabulary)
    if language in {"fr", "en", "fr-en"} and video_actions:
        raw, prompt = _video_input(raw, video_actions)
        if prompt:
            # English action identifiers can prime an English answer even
            # with French selected. Preserve the order of Core's validated
            # guide words. This is context for open dictation, not a grammar.
            if language == "fr" and guide:
                prompt = "Lecteur vidéo. " + video_vocabulary.replace(",", ", ").capitalize() + "."
            options["video_prompt"] = prompt

    def decode(payload, **overrides):
        with io.BytesIO(payload) as audio:
            return stt.transcribe_path(audio, language=language, **{**options, **overrides})

    start = time.perf_counter()
    leveled = raw is not original
    payload = _detector_input(raw) if leveled else raw
    text, ms = decode(payload)
    echo = None
    if text and leveled and language == "fr" and guide:
        echo = _video_guide_echo(text, video_vocabulary, raw)
    if echo or (not text and leveled and language in {"fr", "fr-en"} and guide):
        # For an echo, vary only the order of the context terms and require
        # the first word alone. For missed speech, keep the context and
        # slow the signal. Both retries still use open dictation and VAD.
        check_cancelled(cancel)
        try:
            if echo:
                terms = sorted(guide, key=lambda word: (-len(word), word))
                alternate = "Lecteur vidéo. " + ", ".join(terms).capitalize() + "."
                retry, _ = decode(payload, video_prompt=alternate)
            else:
                retry, _ = decode(_detector_input(raw, slower=True))
        except RecognitionCancelled:
            raise
        except RuntimeError:
            check_cancelled(cancel)
        else:
            check_cancelled(cancel)
            if (getattr(retry, "language", None) == "fr" and retry.evidence.get("segments") == 1
                    and retry.evidence.get("avgLogProbability", -100) >= (-.45 if echo else -.65)
                    and retry.casefold().strip(" .!?") in ({echo} if echo else guide)):
                text = retry
        ms = (time.perf_counter() - start) * 1000
    if (text and guide and "video_prompt" in options
            and language in {"fr", "fr-en"} and getattr(text, "language", None) == "fr"):
        text = _review_video(raw, text, video_vocabulary, cancel, original=original)
        ms = (time.perf_counter() - start) * 1000
    review = getattr(app.state, "french_dictation_review", None)
    if not review or language != "fr" or not text:
        return text, ms
    text = review(raw, text, lambda payload: decode(payload)[0], cancel)
    return text, (time.perf_counter() - start) * 1000
