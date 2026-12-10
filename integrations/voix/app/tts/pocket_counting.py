"""Bound long, explicitly paced French counts passed to the Pocket voice."""
import re


_NUMBERS = ("zéro", "un", "deux", "trois", "quatre", "cinq", "six", "sept",
            "huit", "neuf", "dix", "onze", "douze", "treize", "quatorze",
            "quinze", "seize")
_VALUES = {word: i for i, word in enumerate(_NUMBERS)}
_ITEM = r"(?<![\w'-])(?<!\d[.,])(?:" + "|".join(_NUMBERS) + r"|0|[1-9][0-9]?)(?![\w'-]|[.,]\d)"
_ITEM_RE = re.compile(_ITEM, re.IGNORECASE)
_PAUSE = r"(?:\s*,\s+|\s*(?:\.{3}|…)\s*)"
_COUNT = re.compile(_ITEM + "(?:" + _PAUSE + _ITEM + "){4,}", re.IGNORECASE)


def counting_segments(text, language):
    """Split a count at its own pauses. Keep the original words and other prose."""
    if not str(language or "").lower().startswith("fr"):
        return [text]
    cuts = [0]
    for run in _COUNT.finditer(text):
        items = list(_ITEM_RE.finditer(text, run.start(), run.end()))
        values = [int(m[0]) if m[0].isdecimal() else _VALUES.get(m[0].lower()) for m in items]
        if None in values:
            continue
        step = values[1] - values[0]
        if abs(step) != 1 or any(b - a != step for a, b in zip(values, values[1:])):
            continue
        # Groups of three, preserving at least two items in the final group.
        cuts.extend(items[i].start() for i in range(3, len(items) - 1, 3))
    cuts.append(len(text))
    return [text[a:b] for a, b in zip(cuts, cuts[1:])]
