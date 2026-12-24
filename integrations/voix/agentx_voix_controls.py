"""Optional adapter on the existing VoiX process, configured by the instance."""
import asyncio
import os

from fastapi import Request
from fastapi.responses import JSONResponse, Response
from starlette.datastructures import UploadFile
from vosk import KaldiRecognizer, Model, SetLogLevel

from app.service import app, audio_form, _transcribe_bytes, recognition_metadata, settings
from app.stt.admission import control_lane
from voice_control import VoiceControl, recognize
from app.stt.french_review import FrenchReview
from app.stt.requests import cancellation

model_dir = os.environ.get("VOIX_CONTROL_MODEL_DIR", "").strip()
if not model_dir:
    raise RuntimeError("VOIX_CONTROL_MODEL_DIR is required for the voice-control adapter")
SetLogLevel(-1)
control = VoiceControl(Model(model_dir), KaldiRecognizer)
if os.environ.get("VOIX_FR_ACOUSTIC_REVIEW", "").lower() == "true":
    app.state.french_dictation_review = FrenchReview(control.model, KaldiRecognizer)


@app.get("/api/voice-controls/status")
async def status():
    return {"ready": True, "recognizer": "vosk", "controls": ["stop"], "audioStored": False}


@app.post("/v1/audio/transcriptions/controls")
async def transcriptions_with_controls(request: Request):
    with control_lane.admit() as admission:
        return await _transcriptions_with_controls(request, admission)


async def _transcriptions_with_controls(request: Request, admission):
    async with audio_form(request) as form:
        file = form.get("file")
        if not isinstance(file, UploadFile):
            return JSONResponse({"error": "audio file is required"}, status_code=422)
        filename = file.filename
        raw = await file.read()
        model, language, response_format = (str(form.get(key) or "")
                                            for key in ("model", "language", "response_format"))
    if not raw:
        return JSONResponse({"error": "empty audio"}, status_code=400)
    language = language or "auto"
    # Controls stay independent of Whisper's GPU availability and decode queue.
    async with cancellation(request) as cancel:
        command, transcription, elapsed_ms = await recognize(
            asyncio.get_running_loop(), lambda: control.classify(raw),
            lambda: _transcribe_bytes(raw, filename, language, cancel=cancel,
                                      video_actions=request.headers.get("X-AgentX-Video-Actions"),
                                      video_vocabulary=request.headers.get("X-AgentX-Video-Vocabulary")),
            cancel=cancel, admission=admission, queue_timeout=settings.whisper_queue_timeout_seconds)
    if command:
        # This structured control cannot become a user request or a spoken
        # acknowledgement. No general transcription has been started.
        return JSONResponse({"text": "", "control": command, "language": language, "recognitionId": cancel.request_id,
                             **recognition_metadata(model, "vosk-command"), "sttMs": elapsed_ms})
    text, _ = transcription
    if str(response_format or "json").strip().lower() == "text":
        return Response(content=text, media_type="text/plain; charset=utf-8")
    return JSONResponse({"text": text, "language": language, "recognitionId": cancel.request_id, "detectedLanguage": getattr(text, "language", "") or None,
                         **recognition_metadata(model, text=text),
                         "sttMs": elapsed_ms})
