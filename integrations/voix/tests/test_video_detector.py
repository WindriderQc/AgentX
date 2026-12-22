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


@pytest.mark.parametrize("initial,score,retry,second_score,expected", [
    ("Pause, continue.", -.68, "Pause.", -.3, "Pause."),
    ("Pause, continue.", -.68, "Continue.", -.1, "Pause, continue."),
    ("Pause, continue.", -.68, "Pause.", -.6, "Pause, continue."),
    ("Pause, continue.", -.68, "Pause la vidéo.", -.1, "Pause, continue."),
    ("Pause, continue.", -.68, "", -.1, "Pause, continue."),
    ("Pause, continue.", -.3, None, 0, "Pause, continue."),
    ("Continue, pause.", -.8, None, 0, "Continue, pause."),
    ("Pause, continue, encore.", -.8, None, 0, "Pause, continue, encore."),
    ("Pas de pause, continue.", -.8, None, 0, "Pas de pause, continue."),
    ("Pause.", -.8, None, 0, "Pause."),
    ("Merci.", -.8, None, 0, "Merci."),
])
def test_only_a_weak_copy_of_adjacent_guide_terms_can_get_a_second_context(
        monkeypatch, initial, score, retry, second_score, expected):
    calls = []

    def recognize(audio, **options):
        calls.append((audio.read(), options))
        word, value = (initial, score) if len(calls) == 1 else (retry, second_score)
        assert word is not None
        return whisper._transcript(word, "fr", {"segments": 1, "avgLogProbability": value}), 1

    monkeypatch.setattr(whisper, "transcribe_path", recognize)
    monkeypatch.setattr(service.app.state, "french_dictation_review", None, raising=False)
    assert transcribe() == expected
    assert len(calls) == (1 if retry is None else 2)
    if retry is not None:
        assert calls[0][0] == calls[1][0]
        assert calls[0][1] == {"language": "fr", "video_prompt": "Lecteur vidéo. Pause, continue."}
        assert calls[1][1] == {"language": "fr", "video_prompt": "Lecteur vidéo. Continue, pause."}


@pytest.mark.parametrize("silence", [0, 2400])
def test_do_not_shorten_a_long_or_interrupted_request(monkeypatch, silence):
    rate = 16000
    samples = np.zeros(rate, dtype="<i2")
    segment = 4400 if not silence else 2400
    for start in (2000, 2000 + segment + silence):
        samples[start:start + segment] = 3600 * np.sin(np.arange(segment) * .1)
    payload = io.BytesIO()
    with wave.open(payload, "wb") as audio:
        audio.setparams((1, 2, rate, 0, "NONE", ""))
        audio.writeframes(samples.tobytes())
    text = whisper._transcript("Pause, continue.", "fr", {"segments": 1, "avgLogProbability": -.75})
    assert service._video_guide_echo(text, "pause,continue", payload.getvalue()) is None
