"""The optional spoken-controls adapter still mounts on the slim speech service."""
import importlib
import io
import json
import sys
import types
import wave

import numpy as np
import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

import app.service as service  # noqa: E402


class FakeRecognizer:
    """Stands in for Vosk: hears the word given as the model, with full confidence."""

    def __init__(self, model, _rate, _grammar):
        self.heard = model.heard

    def SetWords(self, _value):
        pass

    def AcceptWaveform(self, _data):
        return False

    def FinalResult(self):
        return json.dumps({"text": self.heard, "result": [{"word": self.heard, "conf": 1.0}]})


def wav(seconds=0.1, rate=16000, *, channels=1, width=2):
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as audio:
        audio.setnchannels(channels)
        audio.setsampwidth(width)
        audio.setframerate(rate)
        audio.writeframes(bytes(channels * width * int(rate * seconds)))
    return buffer.getvalue()


@pytest.fixture
def adapter(tmp_path, monkeypatch):
    vosk = types.ModuleType("vosk")
    vosk.Model = lambda _directory: types.SimpleNamespace(heard="stop")
    vosk.KaldiRecognizer = FakeRecognizer
    vosk.SetLogLevel = lambda _level: None
    monkeypatch.setitem(sys.modules, "vosk", vosk)
    monkeypatch.setenv("VOIX_CONTROL_MODEL_DIR", str(tmp_path))
    routes = list(service.app.router.routes)
    sys.modules.pop("agentx_voix_controls", None)
    module = importlib.import_module("agentx_voix_controls")
    try:
        yield module
    finally:
        # The adapter adds its routes to the shared application: take them back.
        service.app.router.routes[:] = routes
        sys.modules.pop("agentx_voix_controls", None)


def test_adapter_adds_its_two_routes_to_the_speech_service(adapter):
    assert adapter.app is service.app
    client = TestClient(adapter.app)
    assert client.get("/api/voice-controls/status").json() == {
        "ready": True, "recognizer": "vosk", "controls": ["stop"], "audioStored": False}
    assert client.get("/health").json()["status"] == "ok"


def test_a_spoken_stop_answers_as_a_control_and_ordinary_speech_as_text(adapter, monkeypatch):
    decoded = []
    def transcribe(raw, filename, language, **kwargs):
        decoded.append((raw, language))
        return ("bonjour", 5.0)
    monkeypatch.setattr(adapter, "_transcribe_bytes", transcribe)
    client = TestClient(adapter.app)
    upload = {"file": ("mic.wav", wav(), "audio/wav")}
    stopped = client.post("/v1/audio/transcriptions/controls", files=upload).json()
    assert stopped["control"] == "stop" and stopped["text"] == ""
    assert decoded == []
    adapter.control.model.heard = "[unk]"
    spoken = client.post("/v1/audio/transcriptions/controls", files=upload, data={"language": "fr"}).json()
    assert spoken["text"] == "bonjour" and "control" not in spoken
    assert spoken["language"] == "fr" and spoken["model"] == service.settings.whisper_model
    assert decoded == [(wav(), "fr")]


@pytest.mark.parametrize("route", ["/v1/audio/transcriptions", "/v1/audio/transcriptions/controls"])
@pytest.mark.parametrize("requested,decoder_language", [
    ("fr-CA", "fr"), ("fr_CA", "fr"), ("fr", "fr"), ("en", "en"), ("fr-en", None), ("auto", None),
])
def test_short_upload_language_reaches_decoder_and_selects_prompt(adapter, monkeypatch, route, requested, decoder_language):
    from app.stt import whisper

    calls = []
    def decode(audio, **options):
        calls.append(options)
        info = types.SimpleNamespace(language=options["language"] or "en")
        return iter([types.SimpleNamespace(start=0, end=.1, text="OK")]), info

    adapter.control.model.heard = "[unk]"
    monkeypatch.setattr(whisper, "_get_model", lambda *_args: types.SimpleNamespace(transcribe=decode))
    response = TestClient(adapter.app).post(route, files={"file": ("mic.wav", wav())}, data={"language": requested})
    assert response.status_code == 200
    body = response.json()
    assert len(calls) == 1
    assert calls[0]["language"] == decoder_language
    assert calls[0]["initial_prompt"] == (whisper.settings.whisper_initial_prompt if decoder_language == "fr"
                                         else whisper.settings.whisper_hotwords)
    assert body["language"] == requested
    assert body["detectedLanguage"] == (decoder_language or "en")
    assert body["recognition"]["requestedLanguage"] == (decoder_language or requested)
    assert body["recognition"]["languageSource"] == ("requested" if decoder_language else "detected")


VIDEO_ACTIONS = "pause,resume,mute,unmute,seek,volumeUp,volumeDown"
VIDEO_PROMPT = "Video player: pause, resume, mute, unmute, seek, volume up, volume down."
VIDEO_VOCABULARY = "pause,continue,monte,le,son,baisse"


@pytest.mark.parametrize("peak,seconds,padding,actions,expected", [
    (.09, .4, .2, VIDEO_ACTIONS, .8),
    (.001, .4, .2, VIDEO_ACTIONS, None),
    (.09, .8, 0, VIDEO_ACTIONS, None),
    (.94, .4, .2, VIDEO_ACTIONS, None),
    (.09, .4, .2, None, None),
    (.09, 2.1, .2, VIDEO_ACTIONS, None),
], ids=["quiet-phrase", "low-noise", "steady-hum", "loud", "ordinary-dictation", "long"])
def test_level_at_decoder_for_video_upload(monkeypatch, peak, seconds, padding, actions, expected):
    from app.stt import whisper

    rate = 48000
    tone = np.sin(2 * np.pi * 250 * np.arange(int(rate * seconds)) / rate)
    samples = np.pad(np.rint(tone * peak * 32767).astype("<i2"), int(rate * padding))
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as clip:
        clip.setparams((1, 2, rate, 0, "NONE", ""))
        clip.writeframes(samples.tobytes())

    received = []

    def decode(audio, **_options):
        with wave.open(audio, "rb") as clip:
            assert (clip.getnchannels(), clip.getsampwidth(), clip.getframerate()) == (1, 2, rate)
            assert clip.getnframes() == len(samples) + (round(.025 * rate) if expected else 0)
            received.append(np.frombuffer(clip.readframes(clip.getnframes()), dtype="<i2"))
        return "", 1.0

    monkeypatch.setattr(whisper, "transcribe_path", decode)
    service._transcribe_bytes(buffer.getvalue(), "mic.wav", "fr", video_actions=actions)
    actual, = received
    if expected is None:
        np.testing.assert_array_equal(actual, samples)
    else:
        # Preserve every input sample after the silent lead-in.
        assert not actual[:round(.025 * rate)].any()
        actual = actual[round(.025 * rate):]
        np.testing.assert_allclose(actual / 32768, samples / np.max(np.abs(samples)) * expected, atol=2 / 32768)


@pytest.fixture(params=["/v1/audio/transcriptions", "/v1/audio/transcriptions/controls"], ids=["ordinary", "controls"])
def video_upload(adapter, monkeypatch, request):
    from app.stt import whisper

    adapter.control.model.heard = "[unk]"
    client = TestClient(adapter.app)

    def upload(payload, language="fr", actions=VIDEO_ACTIONS, *, speech=True, vocabulary=None, detected="es"):
        calls = []

        def decode(audio, **options):
            assert audio.read() == payload
            calls.append(options)
            info = types.SimpleNamespace(language=options["language"] or detected,
                                         all_language_probs=[("es", .8), ("fr", .15), ("en", .05)],
                                         duration_after_vad=.5 if speech else 0)

            def words():
                assert speech and info.language in {"fr", "en"}
                yield types.SimpleNamespace(start=0, end=.5, text="Ne mets pas la vidéo en pause.")
            return words(), info

        monkeypatch.setattr(whisper, "_get_model", lambda *_args: types.SimpleNamespace(transcribe=decode))
        headers = {} if actions is None else {"X-AgentX-Video-Actions": actions}
        if vocabulary is not None:
            headers["X-AgentX-Video-Vocabulary"] = vocabulary
        response = client.post(request.param, files={"file": ("mic.wav", payload, "audio/wav")},
                               data={"language": language}, headers=headers)
        assert response.status_code == 200
        return response.json(), calls
    return upload


@pytest.fixture
def video_reviews(monkeypatch):
    calls = []

    def review(raw, text, vocabulary, cancel, *, original=None):
        calls.append((raw, str(text), vocabulary, cancel, original))
        return text

    monkeypatch.setattr(service, "_review_video", review, raising=False)
    return calls


@pytest.mark.parametrize("language", ["fr", "fr-en"])
def test_video_vocabulary_reaches_review_once_for_short_french_speech(video_upload, video_reviews, language):
    clip = wav(.8)
    body, _ = video_upload(clip, language, vocabulary=VIDEO_VOCABULARY)
    assert body["detectedLanguage"] == "fr"
    assert body["text"] == "Ne mets pas la vidéo en pause."
    (raw, text, vocabulary, cancel, _), = video_reviews
    assert (raw, text, vocabulary) == (clip, body["text"], VIDEO_VOCABULARY)
    assert cancel is not None


@pytest.mark.parametrize("seconds,options", [
    (.8, {"actions": None}), (2.5, {}), (.8, {"language": "en"}),
    (.8, {"language": "fr-en", "detected": "en"}), (.8, {"speech": False}),
    (.8, {"vocabulary": None}), (.8, {"vocabulary": ""}),
], ids=["no-actions", "long", "english", "detected-english", "silence", "absent", "empty"])
def test_video_review_excludes_ineligible_turns(video_upload, video_reviews, seconds, options):
    video_upload(wav(seconds), **{"vocabulary": VIDEO_VOCABULARY, **options})
    assert video_reviews == []


def test_standalone_stop_skips_video_review(adapter, video_reviews, monkeypatch):
    monkeypatch.setattr(adapter, "_transcribe_bytes", lambda *_a, **_kw: pytest.fail("Stop reached dictation"))
    response = TestClient(adapter.app).post(
        "/v1/audio/transcriptions/controls", files={"file": ("mic.wav", wav(.8))}, data={"language": "fr"},
        headers={"X-AgentX-Video-Actions": VIDEO_ACTIONS, "X-AgentX-Video-Vocabulary": VIDEO_VOCABULARY},
    )
    assert response.status_code == 200 and response.json()["control"] == "stop"
    assert video_reviews == []


@pytest.mark.parametrize("requested,decoders", [
    ("fr", ["fr"]), ("en", ["en"]), ("fr-en", [None, "fr"]),
])
def test_short_video_context_guides_decoding_without_interpreting_the_request(video_upload, requested, decoders):
    body, calls = video_upload(wav(2.4, 48000), requested)
    assert body["text"] == "Ne mets pas la vidéo en pause." and "control" not in body
    assert [call["language"] for call in calls] == decoders
    for call in calls:
        assert call["initial_prompt"] == VIDEO_PROMPT
        assert call["hotwords"] is None
        assert call["without_timestamps"] is True and call["temperature"] == 0.0
        assert call["vad_filter"] is True
        assert call["vad_parameters"]["threshold"] == service.settings.whisper_vad_threshold


@pytest.mark.parametrize("actions,clip", [
    (None, wav()), ("pause, resume", wav()), ("pause2", wav()), ("pause,,resume", wav()),
    (VIDEO_ACTIONS, wav(2.41)), (VIDEO_ACTIONS, b"not a PCM upload"),
    (VIDEO_ACTIONS, wav(channels=2)), (VIDEO_ACTIONS, wav(width=1)),
], ids=["absent", "space", "digit", "empty-action", "long", "non-wav", "stereo", "8-bit"])
def test_video_context_excludes_invalid_headers_and_unsupported_uploads(video_upload, actions, clip):
    _, calls = video_upload(clip, actions=actions)
    call, = calls
    assert call["initial_prompt"] == service.settings.whisper_initial_prompt
    assert call["hotwords"] == service.settings.whisper_hotwords
    assert not call.get("without_timestamps")


def test_video_context_cannot_turn_silence_into_an_action_or_a_language_retry(video_upload):
    body, calls = video_upload(wav(.9), "fr-en", speech=False)
    assert len(calls) == 1 and calls[0]["vad_filter"] is True
    assert body["text"] == "" and "control" not in body
    assert body["recognition"]["segments"] == 0


def test_standalone_stop_still_works_when_general_gpu_recognition_is_unavailable(adapter, monkeypatch):
    def unavailable(*_args, **_kwargs):
        raise service.RecognitionUnavailable("private decoder detail")
    monkeypatch.setattr(adapter, "_transcribe_bytes", unavailable)
    client = TestClient(adapter.app)
    upload = {"file": ("mic.wav", wav(), "audio/wav")}
    stopped = client.post("/v1/audio/transcriptions/controls", files=upload,
                          headers={"X-AgentX-Video-Actions": VIDEO_ACTIONS}, data={"language": "fr"})
    assert stopped.status_code == 200 and stopped.json()["control"] == "stop"
    adapter.control.model.heard = "stop [unk]"
    request = client.post("/v1/audio/transcriptions/controls", files=upload)
    assert request.status_code == 503 and request.json()["code"] == "STT_GPU_UNAVAILABLE"
    assert "private" not in request.text


def test_stop_keeps_its_own_admission_when_normal_recognition_is_full(adapter, monkeypatch):
    from contextlib import ExitStack
    from app.stt.admission import recognition_lane
    monkeypatch.setattr(adapter, '_transcribe_bytes', lambda *_args, **_kwargs: pytest.fail('full recognition lane started a decoder'))
    client = TestClient(adapter.app)
    with ExitStack() as stack:
        for _ in range(recognition_lane.capacity):
            stack.enter_context(recognition_lane.admit())
        stopped = client.post('/v1/audio/transcriptions/controls', files={'file': ('mic.wav', wav(), 'audio/wav')})
        assert stopped.status_code == 200 and stopped.json()['control'] == 'stop'
        adapter.control.model.heard = '[unk]'
        ordinary = client.post('/v1/audio/transcriptions/controls', files={'file': ('mic.wav', wav(), 'audio/wav')})
        assert ordinary.status_code == 503 and ordinary.json()['code'] == 'STT_BUSY'


def test_full_control_admission_refuses_before_parsing_audio(adapter, monkeypatch):
    from contextlib import ExitStack
    from app.stt.admission import control_lane
    monkeypatch.setattr(adapter, 'audio_form', lambda *_: pytest.fail('busy control lane parsed an upload'))
    with ExitStack() as stack:
        for _ in range(control_lane.capacity):
            stack.enter_context(control_lane.admit())
        response = TestClient(adapter.app).post('/v1/audio/transcriptions/controls', files={'file': ('mic.wav', wav(), 'audio/wav')})
        assert response.status_code == 503 and response.json()['code'] == 'STT_BUSY'


def test_control_adapter_keeps_general_recognition_evidence_but_never_borrows_it_for_stop(adapter, monkeypatch):
    from app.stt.whisper import _transcript
    evidence = {"schema": 1, "queueMs": 10, "decodeMs": 20, "languageSource": "requested"}
    monkeypatch.setattr(adapter, "_transcribe_bytes", lambda *_args, **_kwargs: (_transcript("Oui", "fr", evidence), 30))
    client = TestClient(adapter.app)
    upload = {"file": ("mic.wav", wav(), "audio/wav")}
    adapter.control.model.heard = "[unk]"
    assert client.post("/v1/audio/transcriptions/controls", files=upload).json()["recognition"] == evidence
    adapter.control.model.heard = "stop"
    stopped = client.post("/v1/audio/transcriptions/controls", files=upload).json()
    assert stopped["control"] == "stop" and "recognition" not in stopped


@pytest.mark.parametrize("heard,effective", [("stop", "vosk-command"), ("[unk]", None)])
def test_controls_name_the_recognizer_that_ran_instead_of_the_requested_model(adapter, monkeypatch, heard, effective):
    decoded = []

    def transcribe(*_args, **_kwargs):
        decoded.append(True)
        return "Bonjour.", 5.0

    adapter.control.model.heard = heard
    monkeypatch.setattr(adapter, "_transcribe_bytes", transcribe)
    body = TestClient(adapter.app).post(
        "/v1/audio/transcriptions/controls",
        files={"file": ("mic.wav", wav(), "audio/wav")},
        data={"model": "requested-model-not-loaded", "language": "fr"},
    ).json()
    actual = effective or service.settings.whisper_model
    assert body["model"] == actual and body["effectiveModel"] == actual
    assert body["requestedModel"] == "requested-model-not-loaded"
    assert decoded == ([] if heard == "stop" else [True])


def test_video_review_uses_only_independent_open_dictation(monkeypatch):
    from app.stt import french_review
    from app.stt.whisper import _transcript

    review = types.SimpleNamespace(model=object(), factory=object())
    monkeypatch.setattr(service.app.state, "french_dictation_review", review, raising=False)
    clip = wav(.8)
    calls = []

    def listen(model, factory, rate, samples):
        # No list of choices, prompt or grammar is sent to the second engine.
        calls.append((model, factory))
        return [{"word": word, "conf": .96} for word in "monte le son".split()]

    monkeypatch.setattr(french_review, "open_words", listen)
    text = _transcript("Note le son.", "fr", {"segments": 1, "avgLogProbability": -.75})
    text.segments = [{"text": str(text), "start": .1, "end": .7}]
    result = service._review_video(clip, text, VIDEO_VOCABULARY, None)
    assert result == "monte le son" and result.language == "fr"
    assert result.segments == [{"text": str(result), "start": .1, "end": .7}]
    assert result.evidence["videoAcousticReview"] and result.evidence["normalizationChanged"]
    assert text.segments[0]["text"] == "Note le son."
    assert calls == [(review.model, review.factory)]


@pytest.mark.parametrize("original,score,words,confidence,vocabulary", [
    ("Baisse le son.", -.85, "monte le son", 1, VIDEO_VOCABULARY),
    ("Baisse le sang.", -.85, "monte le son", 1, VIDEO_VOCABULARY),
    ("Ne monte pas le son.", -.85, "monte le son", 1, VIDEO_VOCABULARY),
    ("Note le son.", -.85, "monte le son", .89, VIDEO_VOCABULARY),
    ("Note le son.", -.85, "monte autre chose", 1, VIDEO_VOCABULARY),
    ("Note le son.", -.85, "monte le son", 1, "monte le son"),
    ("Note le son.", -.85, "monte le son", 1, "pause,continue"),
    ("Note le son.", -.25, "monte le son", 1, VIDEO_VOCABULARY),
    ("Merci.", -.9, "pause", 1, VIDEO_VOCABULARY),
    ("Note le son.", -.85, None, 1, VIDEO_VOCABULARY),
])
def test_video_review_preserves_dictation_on_disagreement(monkeypatch, original, score, words, confidence, vocabulary):
    from app.stt import french_review
    from app.stt.whisper import _transcript

    review = types.SimpleNamespace(model=object(), factory=object())
    monkeypatch.setattr(service.app.state, "french_dictation_review", review, raising=False)

    def listen(*_args):
        if words is None:
            raise RuntimeError("optional recognizer unavailable")
        return [{"word": word, "conf": confidence} for word in words.split()]

    monkeypatch.setattr(french_review, "open_words", listen)
    text = _transcript(original, "fr", {"segments": 1, "avgLogProbability": score})
    assert service._review_video(wav(.8), text, vocabulary, None) is text


@pytest.fixture
def quiet_video_clip():
    rate = 16000
    tone = np.sin(2 * np.pi * 250 * np.arange(int(rate * .4)) / rate)
    samples = np.pad(np.rint(tone * 3000).astype("<i2"), rate // 5)
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as clip:
        clip.setparams((1, 2, rate, 0, "NONE", ""))
        clip.writeframes(samples.tobytes())
    return buffer.getvalue()


def test_video_review_receives_the_unmodified_upload_alongside_the_decoder_clip(
        monkeypatch, quiet_video_clip, video_reviews):
    from app.stt import whisper

    decoded = []

    def decode(audio, **_options):
        decoded.append(audio.read())
        return whisper._transcript("Note le son.", "fr"), 1

    monkeypatch.setattr(whisper, "transcribe_path", decode)
    service._transcribe_bytes(quiet_video_clip, "mic.wav", "fr", video_actions=VIDEO_ACTIONS,
                              video_vocabulary=VIDEO_VOCABULARY)
    (leveled, _, vocabulary, _, original), = video_reviews
    assert original == quiet_video_clip and vocabulary == VIDEO_VOCABULARY
    assert leveled != original and len(leveled) == len(original)
    assert decoded == [service._detector_input(leveled)]


@pytest.mark.parametrize("primary,original_words,leveled_score,original_score,accept", [
    ("Note le son.", "monte le son", .60, .60, True),
    ("Note de son.", "monte le son", .60, .65, True),
    ("Note le son.", "baisse le son", .70, .70, False),
    ("Note le son.", "monte le son", .49, .85, False),
    ("Note le son.", "monte le son", .85, .49, False),
    ("Baisse le sang.", "monte le son", .70, .70, False),
], ids=["agreement", "short-function-word", "disagreement", "weak-leveled", "weak-original", "direction"])
def test_video_review_compares_free_dictation_on_both_recordings(
        monkeypatch, quiet_video_clip, primary, original_words, leveled_score, original_score, accept):
    from app.stt import french_review
    from app.stt.whisper import _transcript

    review = types.SimpleNamespace(model=object(), factory=object())
    monkeypatch.setattr(service.app.state, "french_dictation_review", review, raising=False)
    leveled, _ = service._video_input(quiet_video_clip, VIDEO_ACTIONS)
    source = french_review.pcm_clip(quiet_video_clip)
    adjusted = french_review.pcm_clip(leveled)
    assert len(source[1]) == len(adjusted[1]) and adjusted[1] != source[1]
    calls = []

    def listen(model, factory, rate, samples):
        assert model is review.model and factory is review.factory
        clip = (rate, samples)
        assert clip in (source, adjusted)
        calls.append(clip)
        words, score = (original_words, original_score) if clip == source else ("monte le son", leveled_score)
        return [{"word": word, "conf": score if i == 1 else .95} for i, word in enumerate(words.split())]

    monkeypatch.setattr(french_review, "open_words", listen)
    text = _transcript(primary, "fr", {"segments": 1, "avgLogProbability": -.85})
    result = service._review_video(leveled, text, VIDEO_VOCABULARY + ",de", None, original=quiet_video_clip)
    if accept:
        assert result == "monte le son" and result.evidence["videoAcousticReview"]
        assert len(calls) == 2 and set(calls) == {source, adjusted}
    else:
        assert result is text


@pytest.mark.parametrize("language,vocabulary,expected", [
    ("fr", VIDEO_VOCABULARY, "Lecteur vidéo. Continue, baisse, monte, pause, son, le."),
    ("fr", "baisse,le,son,pause,monte,le,son,continue", "Lecteur vidéo. Continue, baisse, monte, pause, son, le."),
    ("fr-CA", "nouveau,terme,alpha", "Lecteur vidéo. Nouveau, alpha, terme."),
    ("fr", "pause, arbitrary message", VIDEO_PROMPT),
    ("fr", "mot," * 20 + "mot", VIDEO_PROMPT),
    ("en", VIDEO_VOCABULARY, VIDEO_PROMPT),
    ("fr-en", VIDEO_VOCABULARY, VIDEO_PROMPT),
])
def test_video_context_follows_the_selected_language_and_validated_guide(video_upload, language, vocabulary, expected):
    body, calls = video_upload(wav(.8), language, vocabulary=vocabulary)
    assert body["text"] == "Ne mets pas la vidéo en pause." and "control" not in body
    for call in calls:
        assert call["initial_prompt"] == expected
        assert call["hotwords"] is None and call["vad_filter"] is True


def test_guide_alone_cannot_activate_video_recognition(video_upload):
    body, calls = video_upload(wav(.8), actions=None, vocabulary=VIDEO_VOCABULARY)
    assert body["text"] == "Ne mets pas la vidéo en pause."
    assert calls[0]["initial_prompt"] == service.settings.whisper_initial_prompt


@pytest.mark.parametrize("primary", ["Pas de son.", "Moins de son.", "Range le pain."])
def test_video_guide_never_overrides_confident_dictation(monkeypatch, quiet_video_clip, primary):
    from app.stt import french_review
    from app.stt.whisper import _transcript

    review = types.SimpleNamespace(model=object(), factory=object())
    monkeypatch.setattr(service.app.state, "french_dictation_review", review, raising=False)
    leveled, _ = service._video_input(quiet_video_clip, VIDEO_ACTIONS)
    monkeypatch.setattr(french_review, "open_words", lambda *_: pytest.fail("unexpected second pass"))
    text = _transcript(primary, "fr", {"segments": 1, "avgLogProbability": -.29})
    assert service._review_video(leveled, text, VIDEO_VOCABULARY + ",de", None, original=quiet_video_clip) is text
