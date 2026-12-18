import base64
import threading

import numpy as np
import pytest

from app.tts import voxcpm
from app.tts.pocket_server import make_language_router, prepare_states, stream_voice, voice_presets
from app.tts.cloned_voice_worker import LEAD_SILENCE, TAIL_SILENCE, Worker, at_rate, soften_ending


class FakeModel:
    """Stands in for the speech model: yields three chunks unless it is told to stop."""

    def __init__(self):
        self.stops = []

    def generate_audio_stream(self, state, text, stop=None):
        self.stops.append(stop)
        for value in (0.1, 0.2, 0.3):
            if stop.is_set():
                return
            yield np.full(480, value, dtype=np.float64)


def test_the_generator_yields_float32_and_stops_the_model_when_its_reader_leaves():
    model = FakeModel()
    chunks = list(stream_voice(model, "state", "Bonjour."))
    assert [c.dtype for c in chunks] == [np.dtype("<f4")] * 3 and all(c.ndim == 1 for c in chunks)
    assert model.stops[0].is_set(), "a finished stream releases the model too"
    reader = stream_voice(model, "state", "Bonjour.")
    next(reader)
    assert not model.stops[1].is_set()
    reader.close()
    assert model.stops[1].is_set(), "a reader that leaves early stops generation"


def test_a_worker_at_another_rate_declares_it_and_keeps_the_same_silence_durations():
    def generate(text, voice, language=""):
        yield np.full(2000, 0.5, dtype=np.float32)
        yield np.full(2000, 0.5, dtype=np.float32)
    worker = Worker(generate, "narrator", sample_rate=24000, model="kyutai/pocket-tts", tag="pocket")
    job = worker.submit(dict(id="a", text="Bonjour.", voice="narrator"))
    thread = threading.Thread(target=worker.execute, args=(job,))
    thread.start()
    events = []
    while not events or events[-1]["type"] not in {"done", "error"}:
        events.append(job.output.get(timeout=1))
    thread.join(timeout=1)
    assert events[0]["sample_rate"] == 24000
    audio = [np.frombuffer(base64.b64decode(e["pcm"]), dtype="<f4") for e in events if e["type"] == "audio"]
    lead, tail = at_rate(LEAD_SILENCE, 24000), at_rate(TAIL_SILENCE, 24000)
    assert (lead, tail) == (1920, 2880), "80 ms and 120 ms at 24 kHz"
    assert [len(a) for a in audio] == [lead, 1040, 2000, 960, tail]
    assert abs(audio[3][-1]) < 0.01 and audio[3][0] == np.float32(0.5), "the final chunk still ends softly"
    assert events[-1] == {"type": "done", "frames": 5, "samples": lead + 4000 + tail}
    # The fade is a duration: half as many samples at half the rate.
    half = soften_ending(np.ones(4000, dtype=np.float32), 24000)
    full = soften_ending(np.ones(4000, dtype=np.float32))
    assert np.count_nonzero(half < 0.999) < np.count_nonzero(full < 0.999)


def test_the_client_accepts_the_rate_a_worker_declares_and_refuses_an_unknown_one():
    def meta(rate):
        return dict(type="meta", protocol="voix-pcm-v1", voice="narrator", encoding="f32le", sample_rate=rate, channels=1)
    decoder = voxcpm.Decoder("narrator")
    decoder.accept(meta(24000))
    assert decoder.rate == 24000
    for rate in (0, 11025, "24000", None):
        with pytest.raises(ValueError):
            voxcpm.Decoder("narrator").accept(meta(rate))


@pytest.mark.parametrize("sample_rate", [24000, 48000])
def test_empty_generation_fails_despite_padding_and_releases_the_request(sample_rate):
    closed = []

    def generate(text, voice, language=""):
        try:
            if text == "Following":
                yield np.full(100, 0.1, dtype=np.float32)
        finally:
            closed.append(text)

    worker = Worker(generate, "narrator", sample_rate=sample_rate)

    def consume(text):
        job = worker.submit(dict(id="same-request", text=text, voice="narrator"))
        thread = threading.Thread(target=worker.execute, args=(job,), daemon=True)
        thread.start()
        events = []
        try:
            while not events or events[-1]["type"] not in ("done", "error"):
                events.append(job.output.get(timeout=1))
        finally:
            worker.cancel(job.id)
            thread.join(timeout=1)
        assert not thread.is_alive()
        assert not worker.active
        return events

    events = consume("Empty")
    assert [event["type"] for event in events] == ["meta", "audio", "error"]
    audio = np.frombuffer(base64.b64decode(events[1]["pcm"]), dtype="<f4")
    assert audio.size == at_rate(LEAD_SILENCE, sample_rate) and not audio.any()
    decoder = voxcpm.Decoder("narrator")
    decoder.accept(events[0])
    decoder.accept(events[1])
    with pytest.raises(RuntimeError, match="synthesis failed"):
        decoder.accept(events[-1])
    assert not decoder.done
    assert consume("Following")[-1]["type"] == "done"
    assert closed == ["Empty", "Following"]


def test_the_language_router_routes_each_request_to_its_own_model():
    class LangModel:
        def __init__(self):
            self.seen = []

        def generate_audio_stream(self, state, text, stop=None):
            self.seen.append((state, text))
            yield np.full(8, 0.5, dtype=np.float32)

    fr, en = LangModel(), LangModel()
    models = {"french": fr, "english": en}
    states = {"french": {"narrator": "state-fr"}, "english": {"narrator": "state-en"}}
    generate = make_language_router(models, states, "french")
    list(generate("Bonjour.", "narrator", "fr"))
    list(generate("Hello.", "narrator", "en"))
    list(generate("Sans langue.", "narrator", ""))
    assert fr.seen == [("state-fr", "Bonjour."), ("state-fr", "Sans langue.")]
    assert en.seen == [("state-en", "Hello.")]


def test_a_bilingual_worker_passes_the_job_language_to_its_generator():
    seen = []

    def generate(text, voice, language=""):
        seen.append(language)
        yield np.full(2000, 0.5, dtype=np.float32)

    worker = Worker(generate, "narrator", sample_rate=24000, languages=("fr", "en"))
    assert worker.languages == ("fr", "en")

    def consume(language):
        payload = {"id": f"job-{len(seen)}", "text": "Hello.", "voice": "narrator"}
        if language:
            payload["language"] = language
        job = worker.submit(payload)
        thread = threading.Thread(target=worker.execute, args=(job,), daemon=True)
        thread.start()
        events = []
        while not events or events[-1]["type"] not in {"done", "error"}:
            events.append(job.output.get(timeout=1))
        thread.join(timeout=1)
        assert events[-1]["type"] == "done"

    consume("fr-CA")  # normalized to fr by submit
    consume("en")
    consume("")       # omitted language falls back to the first declared one
    assert seen == ["fr", "en", "fr"]


def test_presets_are_scoped_to_one_voice_and_language_and_keep_the_public_voice_ids():
    class Echo:
        def get_state_for_audio_prompt(self, source):
            return source

    refs = {key: {"options": {"reference_wav_path": key + ".wav"}} for key in ("first", "second")}
    presets = voice_presets(["en:first=alba", "en:second=anna"], ("english", "french"), refs, {"alba", "anna"})
    assert prepare_states(Echo(), "english", refs, presets) == {"first": "alba", "second": "anna"}
    assert prepare_states(Echo(), "french", refs, presets) == {"first": "first.wav", "second": "second.wav"}
    del presets["english", "first"]
    assert prepare_states(Echo(), "english", refs, presets) == {"first": "first.wav", "second": "anna"}


@pytest.mark.parametrize("entries", [
    ["fr:first=alba"], ["en:unknown=alba"], ["english:first=alba"],
    ["en:first=./file.wav"], ["en:first=https://example.org/audio"], ["en:first=unknown"],
    ["en:first=alba", "en:first=anna"], [""], ["en:first"], ["en:first=alba=anna"],
])
def test_preset_rejects_disabled_languages_unknown_ids_ambiguous_and_external_sources(entries):
    with pytest.raises(ValueError):
        voice_presets(entries, ("english",), {"first"}, {"alba", "anna"})
