"""One optional resident GPU batch for weak short video dictation, with no model downloads."""
import io
import sys
import threading
import wave
from types import SimpleNamespace

import numpy as np
import pytest

from app import service
from app.stt import french_review, whisper
from app.stt.requests import RecognitionCancelled


GUIDE = "monte,le,son,baisse,de,avance,une,page,recule"
KEY = ("cuda", "test")


def audio():
    raw = io.BytesIO()
    with wave.open(raw, "wb") as stream:
        stream.setparams((1, 2, 16000, 0, "NONE", ""))
        stream.writeframes(np.pad(np.tile(np.array([-3000, 3000], "<i2"), 3200), 3200).tobytes())
    return raw.getvalue()


@pytest.fixture
def gpu(monkeypatch):
    model = object()
    monkeypatch.setattr(whisper, "_active_backend", lambda: KEY)
    monkeypatch.setattr(whisper, "_models", {KEY: model})
    monkeypatch.setattr(whisper, "_build_model", lambda *_: pytest.fail("review started a model"))
    monkeypatch.setattr(french_review, "open_words", lambda *_: pytest.fail("started a CPU review"))
    monkeypatch.setattr(service.app.state, "french_dictation_review", french_review.FrenchReview(None, None),
                        raising=False)
    return model


def transcript(text="Note le son.", score=-.7):
    value = whisper._transcript(text, "fr", {"device": "cuda", "segments": 1, "avgLogProbability": score})
    value.segments = [dict(start=.1, end=.7, text=text)]
    return value


def examine(text, cancel=None):
    original = audio()
    adjusted, _ = service._video_input(original, "volumeUp,volumeDown")
    assert adjusted != original
    return service._review_video(adjusted, text, GUIDE, cancel, original=original)


@pytest.mark.parametrize("primary,other,expected", [
    ("Note le son.", ["Monte le son.", "Monte, le, son."], "monte le son"),
    ("Agence une page", ["Avance une page", "Avance une page"], "avance une page"),
    ("Note le son.", ["Monte le son.", "Baisse le son."], None),
    ("Note le son.", ["Monte le son."], None),
    ("Note le son.", ["Monte le sang."] * 2, None),
    ("Baisse le sang.", ["Monte le son."] * 2, None),
    ("Pas de son.", ["Monte le son."] * 2, None),
    ("Moins le son.", ["Monte le son."] * 2, None),
    ("Moins de son.", ["Monte le son."] * 2, None),
    ("Note le son.", ["Monte le son maintenant."] * 2, None),
    ("Ne change rien.", ["Monte le son."] * 2, None),
    ("Note le son.", [], None)
])
def test_batch_requires_agreement_and_preserves_context(monkeypatch, gpu, primary, other, expected):
    original = transcript(primary)
    calls = []
    monkeypatch.setattr(whisper, "_review_segments",
                        lambda model, views, token: calls.append((model, views)) or other)
    result = examine(original)
    (engine, (leveled, raw)), = calls
    assert engine is gpu and raw == audio() and raw != leveled
    assert result.evidence["videoReviewMs"] >= 0
    if expected is None:
        assert result is original and "videoAcousticReview" not in result.evidence
    else:
        assert result == expected and result.evidence["videoAcousticReview"]
        assert result.segments == [dict(start=.1, end=.7, text=expected)]
        assert original.segments[0]["text"] == primary


@pytest.mark.parametrize("text,score", [
    ("Pause.", -.8), ("Continue.", -.8), ("Monte, le son.", -.8),
    ("Baisse le son.", -.85), ("Note le son.", -.2), ("Ne monte pas le son.", -.9)
])
def test_normal_path_never_requests_a_batch(gpu, monkeypatch, text, score):
    monkeypatch.setattr(whisper, "review_video", lambda *_: pytest.fail("unexpected batch"))
    original = transcript(text, score)
    assert examine(original) is original and "videoReviewMs" not in original.evidence


def test_unavailable_busy_or_cancelled_review(gpu, monkeypatch):
    original = transcript()
    token = threading.Event()
    def fail(*_):
        raise RuntimeError("offline")
    monkeypatch.setattr(whisper, "_review_segments", fail)
    assert examine(original) is original
    token.set()
    with pytest.raises(RecognitionCancelled):
        examine(original, token)
    monkeypatch.setattr(whisper, "_review_segments", lambda *_: pytest.fail("no slot"))
    busy = threading.Lock()
    monkeypatch.setattr(whisper, "_inference_lock", busy)
    with busy:
        assert examine(original) is original
    monkeypatch.setattr(whisper, "_models", {})
    assert examine(original) is original


@pytest.mark.parametrize("case", ["pair", "silence", "split", "partial", "mismatch", "weak", "same-view", "no-speech", "cancel"])
def test_recheck_uses_real_boundaries_and_one_unprompted_batch(gpu, monkeypatch, case):
    token = threading.Event()
    detected, calls = [], []

    def detect(data, options):
        assert options == whisper._vad_parameters()
        detected.append(data)
        if len(detected) == 2 and case in ("silence", "split"):
            return [] if case == "silence" else [dict(start=0, end=3000), dict(start=5000, end=8000)]
        if case == "mismatch" and len(detected) == 2:
            return [dict(start=1600, end=8400)]
        return [dict(start=400, end=8400)]

    class Batch:
        def __init__(self, model):
            assert model is gpu

        def transcribe(self, data, **kwargs):
            calls.append(kwargs)
            assert not kwargs.get("initial_prompt") and not kwargs.get("hotwords")
            assert kwargs["language"] == "fr" and kwargs["batch_size"] == 2
            assert kwargs["clip_timestamps"] == [dict(start=0, end=.5), dict(start=.5, end=1)]
            np.testing.assert_array_equal(data, np.repeat([1., 2.], 8000))
            if case == "cancel":
                token.set()
            return iter([SimpleNamespace(start=0 if case == "same-view" else index * .5,
                                        end=.25 if case == "partial" else (index + 1) * .5,
                                        avg_logprob=-.9 if case == "weak" else -.2,
                                        no_speech_prob=.9 if case == "no-speech" else .01,
                                        text="Avance une page.") for index in range(2)]), None

    def decode(file, sampling_rate):
        assert sampling_rate == 16000
        return np.full(9600, float(file.read()), dtype=np.float32)

    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(
        BatchedInferencePipeline=Batch, decode_audio=decode))
    monkeypatch.setitem(sys.modules, "faster_whisper.vad", SimpleNamespace(
        VadOptions=dict, get_speech_timestamps=detect))
    if case == "cancel":
        with pytest.raises(RecognitionCancelled):
            whisper.review_video((b"1", b"2"), token)
    else:
        expected = ["Avance une page."] * 2 if case == "pair" else []
        assert whisper.review_video((b"1", b"2"), token) == expected
    assert len(detected) == 2 and len(calls) == (0 if case in ("silence", "split", "mismatch") else 1)


def test_upload_routes_only_uncertain_video_speech_to_a_resident_batch(monkeypatch, gpu):
    primary, batches = [], []

    def decode(stream, **options):
        primary.append(options)
        return transcript(), 1

    def recheck(model, recordings, cancel):
        batches.append(recordings)
        return ["Monte le son."] * len(recordings)

    monkeypatch.setattr(whisper, "transcribe_path", decode)
    monkeypatch.setattr(whisper, "_review_segments", recheck)
    raw = audio()
    for lang, args, expected in [
        ("fr-CA", dict(video_actions="volumeUp,volumeDown", video_vocabulary=GUIDE), "monte le son"),
        ("fr", dict(video_vocabulary=GUIDE), "Note le son."),
        ("en", dict(video_actions="volumeUp,volumeDown", video_vocabulary=GUIDE), "Note le son."),
        ("fr", {}, "Note le son.")
    ]:
        text, _ = service._transcribe_bytes(raw, "mic.wav", lang, **args)
        assert text == expected
    assert len(primary) == 4 and len(batches) == 1
    assert len(batches[0]) == 2 and batches[0][1] == raw
