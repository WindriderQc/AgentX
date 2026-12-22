"""Only a short, isolated turn can get a second open speech-detection pass."""
import io
import wave

import numpy as np
import pytest

from app import service
from app.stt import whisper
from app.stt.requests import RecognitionCancelled


def short_clip():
    samples = np.zeros(16000, dtype="<i2")
    samples[4000:10000] = 3600 * np.sin(np.arange(6000) * .1)
    out = io.BytesIO()
    with wave.open(out, "wb") as clip:
        clip.setparams((1, 2, 16000, 0, "NONE", ""))
        clip.writeframes(samples.tobytes())
    return out.getvalue()


def transcribe():
    return service._transcribe_bytes(short_clip(), "mic.wav", "fr",
                                     video_actions="pause,resume", video_vocabulary="pause,continue")[0]


@pytest.mark.parametrize("word,language,score,expected", [
    ("Pause.", "fr", -.4, "Pause."), ("Continue !", "fr", -.4, "Continue !"),
    ("Continue.", "en", -.2, ""), ("Pause.", "fr", -.95, ""),
    ("Ne continue pas.", "fr", -.1, ""), ("Merci.", "fr", -.1, ""), ("", "fr", -.1, ""),
])
def test_empty_recognition_one_retry_keeps_the_detector(monkeypatch, word, language, score, expected):
    options_seen = []

    def recognize(audio, **options):
        with wave.open(audio) as clip:
            options_seen.append((options, clip.getframerate()))
        if len(options_seen) == 1:
            return whisper._transcript("", None), 2
        return whisper._transcript(word, language, {"segments": 1, "avgLogProbability": score}), 3

    monkeypatch.setattr(whisper, "transcribe_path", recognize)
    monkeypatch.setattr(service.app.state, "french_dictation_review", None, raising=False)
    assert transcribe() == expected
    first, second = options_seen
    assert first[0] == second[0] and first[0]["language"] == "fr"
    assert first[1] == 16000 and second[1] == round(16000 / 1.2)


def test_retry_cannot_swallow_cancellation(monkeypatch):
    calls = []

    def recognize(*_args, **_kwargs):
        if calls:
            raise RecognitionCancelled()
        calls.append(1)
        return whisper._transcript("", None), 2

    monkeypatch.setattr(whisper, "transcribe_path", recognize)
    with pytest.raises(RecognitionCancelled):
        transcribe()
