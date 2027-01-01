"""Preserve short items when a French speaker asks for deliberate pauses."""
import re

from app.tts.pocket_counting import counting_segments
from app.tts.pocket_identifiers import pronounce_codes
from app.tts.pocket_names import pronounce_names


# A decimal point or an identifier is not a pause. Require a space or the end
# of the utterance after punctuation, as in the text the caller will speak.
_BOUNDARY = re.compile(r"(?:(?P<pause>\.{3}|…)|[.!?;:])(?=\s|$)|\Z")
_WORD = r"[^\W_]+(?:[-'’][^\W_]+)*"
_SHORT_ITEM = re.compile(rf"{_WORD}(?:\s+{_WORD}){{0,2}}")


def pocket_phrases(text: str) -> list[str]:
    """Give every item in a sustained series its own complete spoken phrase.

    Pocket may skip the last item of a group before continuing with the next
    phrase. A worker request per item also supplies the pause through its
    normal lead and tail audio. Only the spoken projection changes punctuation.
    """
    if "..." not in text and "…" not in text:
        return [text]

    phrases = []
    items = []
    start = run_start = run_end = copied_until = 0
    for boundary in _BOUNDARY.finditer(text):
        item = text[start:boundary.start()].strip()
        short = _SHORT_ITEM.fullmatch(item)
        pause = boundary.lastgroup == "pause"
        if short and (pause or items):
            if not items:
                run_start = start
            mark = boundary.group()
            items.append(item + (mark if mark in (".", "!", "?") else "."))
            run_end = boundary.end()
        if not short or not pause:
            if len(items) >= 5:
                prefix = text[copied_until:run_start]
                if prefix.strip():
                    phrases.append(prefix)
                phrases.extend(items)
                copied_until = run_end
            items.clear()
        start = boundary.end()

    tail = text[copied_until:]
    if not phrases or tail.strip():
        phrases.append(tail)
    return phrases


def speech_phrases(text: str, language: str | None = None) -> list[str]:
    base_language = str(language or "").lower().replace("_", "-").split("-", 1)[0]
    if base_language != "fr":
        return [text]
    # Resolve code labels in the full utterance, then preserve the qualified
    # count groups when splitting any remaining explicitly paced list.
    spoken = pronounce_names(pronounce_codes(text, base_language), base_language)
    return [phrase for group in counting_segments(spoken, base_language) for phrase in pocket_phrases(group)]
