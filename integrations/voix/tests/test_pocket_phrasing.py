import asyncio
import base64
from dataclasses import replace
import json

import httpx
import numpy as np
import pytest

from app.cancel import CancelToken
from app.tts import voxcpm
from app.tts.pocket_phrasing import pocket_phrases
from app.tts.transport import pcm_events


PALETTE = "Rouge... vert... bleu... orange... violet... jaune... blanc... noir... rose... gris."
REPLY = "Voici la palette : " + PALETTE + " On referme la boîte."
EXPECTED = ["Voici la palette :", "Rouge.", "vert.", "bleu.", "orange.", "violet.", "jaune.",
            "blanc.", "noir.", "rose.", "gris.", "On referme la boîte."]


@pytest.mark.parametrize("pause", ["...", "…"])
def test_paced_phrases_emit_each_item_before_resuming_the_original_prose(pause):
    text = REPLY.replace("... ", pause + "\t")
    assert [fragment.strip() for fragment in pocket_phrases(text)] == EXPECTED


def test_short_phrases_retain_words_accents_and_the_last_question():
    text = "Tout d’abord : bleu clair… rouge foncé… gris-vert… couleur d'or… blanc cassé ? Ensuite, continue."
    assert [p.strip() for p in pocket_phrases(text)] == [
        "Tout d’abord :", "bleu clair.", "rouge foncé.", "gris-vert.", "couleur d'or.",
        "blanc cassé?", "Ensuite, continue.",
    ]


def test_multiple_lists_and_a_final_item_at_end_of_input():
    text = "A… B… C… D… E. Une pause... puis on reprend. F… G… H… I… J"
    assert [p.strip() for p in pocket_phrases(text)] == [
        "A.", "B.", "C.", "D.", "E.", "Une pause... puis on reprend.", "F.", "G.", "H.", "I.", "J.",
    ]


@pytest.mark.parametrize("text", [
    "Attends... je termine ma phrase. Merci !",
    "Rouge… vert… bleu.",
    "B2.7, 12.5 et 05:30. Le chemin est ./dossier.../notes.",
    "Reviens dans un instant... le temps de me préparer... puis nous irons marcher.",
    "Un premier point. Un second. Un troisième. Un quatrième. Un cinquième.",
])
def test_ordinary_text_is_one_unchanged_request(text):
    assert pocket_phrases(text) == [text]


def worker(monkeypatch, *, failed_phrase=None):
    calls = []
    released = []

    def handle(request):
        if request.method == "DELETE":
            released.append(request.url.path.split("/")[-1])
            return httpx.Response(200)
        payload = json.loads(request.content)
        calls.append(payload)
        audio = np.array([len(calls) / 100], dtype="<f4")
        events = [
            dict(type="meta", protocol="voix-pcm-v1", voice=payload["voice"], encoding="f32le",
                 channels=1, sample_rate=24000),
            dict(type="audio", sequence=1, samples=1, pcm=base64.b64encode(audio.tobytes()).decode()),
        ]
        if len(calls) != failed_phrase:
            events.append(dict(type="done", frames=1, samples=1))
        return httpx.Response(200, text="\n".join(map(json.dumps, events)) + "\n")

    client = httpx.AsyncClient
    monkeypatch.setattr(voxcpm, "settings", replace(voxcpm.settings, voxcpm_base_url="http://worker"))
    monkeypatch.setattr(voxcpm.httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handle), **kw))
    return calls, released


def test_buffered_speech_keeps_every_worker_sample_in_order(monkeypatch):
    calls, released = worker(monkeypatch)
    audio, rate, _ = voxcpm.synthesize(REPLY, voice="narrator", language="fr")
    assert [c["text"].strip() for c in calls] == EXPECTED
    assert all(c["voice"] == "narrator" and c["language"] == "fr" for c in calls)
    assert len({c["id"] for c in calls}) == len(EXPECTED)
    assert rate == 24000 and not released
    np.testing.assert_allclose(audio, np.arange(1, len(EXPECTED) + 1) / 100)


def test_count_groups_and_a_labelled_identifier_share_one_pocket_stream(monkeypatch):
    calls, released = worker(monkeypatch)
    text = "Décompte : un... deux... trois... quatre... cinq... six... sept... huit... neuf... dix. Le code est B2.7."
    voxcpm.synthesize(text, voice="narrator", language="fr-CA")
    assert [c["text"].strip() for c in calls] == [
        "Décompte : un... deux... trois...",
        "quatre... cinq... six...",
        "sept... huit... neuf... dix. Le code est bé deux point sept.",
    ]
    assert not released


@pytest.mark.parametrize("language", ["en", None])
def test_other_and_undeclared_languages_keep_the_original_request(monkeypatch, language):
    calls, _ = worker(monkeypatch)
    voxcpm.synthesize(REPLY, voice="narrator", language=language)
    assert [c["text"] for c in calls] == [REPLY]


@pytest.mark.asyncio
async def test_pcm_stream_exposes_one_ordered_utterance(monkeypatch):
    calls, released = worker(monkeypatch)
    profile = {"provider": "voxcpm", "voice": "narrator", "language": "fr"}
    events = [json.loads(e) async for e in pcm_events(REPLY, profile)]
    assert [c["text"].strip() for c in calls] == EXPECTED
    assert [e["type"] for e in events] == ["meta", *["audio"] * len(EXPECTED), "done"]
    assert [e["sequence"] for e in events[1:-1]] == list(range(1, len(EXPECTED) + 1))
    assert events[-1]["samples"] == events[-1]["frames"] == len(EXPECTED)
    assert not released


@pytest.mark.asyncio
async def test_an_incomplete_phrase_releases_only_it_and_never_starts_the_next(monkeypatch):
    calls, released = worker(monkeypatch, failed_phrase=2)
    with pytest.raises(RuntimeError, match="before completion"):
        async for _ in voxcpm.stream(REPLY, voice="narrator", language="fr-CA"):
            pass
    assert [c["text"].strip() for c in calls] == EXPECTED[:2]
    assert released == [calls[-1]["id"]]


@pytest.mark.asyncio
async def test_stop_between_phrases_prevents_new_synthesis(monkeypatch):
    calls, _ = worker(monkeypatch)
    cancel = CancelToken()
    with pytest.raises(asyncio.CancelledError):
        async for _ in voxcpm.stream(REPLY, voice="narrator", language="fr", cancel=cancel):
            cancel.set()
    assert [c["text"].strip() for c in calls] == EXPECTED[:1]
