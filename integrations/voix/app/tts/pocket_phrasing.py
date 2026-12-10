"""Keep closely spaced short items intelligible when Pocket regroups sentences."""
import re

from app.tts.pocket_counting import counting_segments
from app.tts.pocket_identifiers import pronounce_dotted_codes


# A decimal point or an identifier is not a pause. Require a space or the end
# of the utterance after punctuation, as in the text the caller will speak.
_BOUNDARY = re.compile(r"(?:(?P<pause>\.{3}|…)|[.!?;:])(?=\s|$)|\Z")
_WORD = r"[^\W_]+(?:[-'’][^\W_]+)*"
_SHORT_ITEM = re.compile(rf"{_WORD}(?:\s+{_WORD}){{0,2}}")


def pocket_phrases(text: str) -> list[str]:
    """Split only sustained runs of short items separated by explicit pauses.

    Slice the source at item boundaries so punctuation, whitespace, and the
    surrounding prose survive intact. Ordinary prose uses one worker request.
    """
    if "..." not in text and "…" not in text:
        return [text]

    cuts = []
    item_ends = []
    start = run_start = 0
    for boundary in _BOUNDARY.finditer(text):
        short = _SHORT_ITEM.fullmatch(text[start:boundary.start()].strip())
        pause = boundary.lastgroup == "pause"
        if short and (pause or item_ends):
            if not item_ends:
                run_start = start
            item_ends.append(boundary.end())
        if not short or not pause:
            if len(item_ends) >= 5:
                # Keep a final group of four together instead of stranding its last item.
                cuts.append(run_start)
                cuts.extend(item_ends[n - 1] for n in range(3, len(item_ends) - 1, 3))
                cuts.append(item_ends[-1])
            item_ends.clear()
        start = boundary.end()

    phrases = []
    start = 0
    content_end = len(text.rstrip())
    for cut in cuts:
        if start < cut < content_end and text[start:cut].strip():
            phrases.append(text[start:cut])
            start = cut
    phrases.append(text[start:])
    return phrases


def speech_phrases(text: str, language: str | None = None) -> list[str]:
    base_language = str(language or "").lower().replace("_", "-").split("-", 1)[0]
    if base_language != "fr":
        return [text]
    # Resolve code labels in the full utterance, then preserve the qualified
    # count groups when splitting any remaining explicitly paced list.
    spoken = pronounce_dotted_codes(text, base_language)
    return [phrase for group in counting_segments(spoken, base_language) for phrase in pocket_phrases(group)]
