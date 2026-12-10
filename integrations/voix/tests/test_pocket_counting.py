import asyncio

import numpy as np
import pytest

from app.cancel import CancelToken
from app.tts import voxcpm
from app.tts.pocket_counting import counting_segments


def test_only_paced_consecutive_french_counts_are_grouped_without_losing_text():
    text = "Je commence : un... deux... trois... quatre... cinq... six... sept... huit... neuf... dix. Voilà."
    segments = counting_segments(text, "fr-fr")
    assert segments == ["Je commence : un... deux... trois... ", "quatre... cinq... six... ", "sept... huit... neuf... dix. Voilà."]
    assert "".join(segments) == text
    assert counting_segments("6, 5, 4, 3, 2, 1.", "fr") == ["6, 5, 4, ", "3, 2, 1."]
    for prose in ("Un, deux, trois.", "1, 2, 3, 7, 9.", "Lot B1, B2, B3, B4, B5.",
                  "1,2,3,4,5", "12.5, 6, 7, 8, 9.", "six, sept, huit, neuf, dİx."):
        assert counting_segments(prose, "fr") == [prose]
    assert counting_segments(text, "en") == [text]


@pytest.mark.asyncio
async def test_cancellation_after_a_count_segment_prevents_the_next_request(monkeypatch):
    seen, closed = [], []
    async def segment(text, voice, language, cancel, started):
        seen.append(text)
        try:
            yield np.ones(3, dtype="<f4"), 24000, 1.0
            cancel.set()
        finally:
            closed.append(text)
    monkeypatch.setattr(voxcpm, "_stream_segment", segment)
    frames = voxcpm.stream("1, 2, 3, 4, 5, 6.", language="fr", cancel=CancelToken())
    _, rate, _ = await anext(frames)
    assert rate == 24000
    with pytest.raises(asyncio.CancelledError):
        await anext(frames)
    assert seen == closed == ["1, 2, 3, "]


def test_whole_file_synthesis_preserves_every_count_group_in_order(monkeypatch):
    calls = []
    async def segment(text, voice, language, cancel, started):
        calls.append((voice, language, text))
        yield np.array([len(calls)], dtype="<f4"), 24000, 1.0
    monkeypatch.setattr(voxcpm, "_stream_segment", segment)
    audio, rate, _ = voxcpm.synthesize("1, 2, 3, 4, 5, 6, 7, 8, 9, 10.", voice="narrator", language="fr")
    assert calls == [("narrator", "fr", text) for text in ["1, 2, 3, ", "4, 5, 6, ", "7, 8, 9, 10."]]
    assert rate == 24000
    np.testing.assert_array_equal(audio, [1, 2, 3])
