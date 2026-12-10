"""Pronounce the separator in a short, explicitly identified French code."""
import re


_DIGITS = "zéro un deux trois quatre cinq six sept huit neuf".split()
_LETTERS = dict(zip("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (
    "a", "bé", "cé", "dé", "e", "effe", "gé", "ache", "i", "ji", "ka", "elle",
    "emme", "enne", "o", "pé", "cu", "erre", "esse", "té", "u", "vé", "double vé",
    "ix", "i grec", "zède",
)))
# A leading v/V commonly prefixes a version. Only cover the short code shape
# with a single digit on each side of the dot so leading zeroes retain meaning.
_CODE = r"(?P<letter>[A-UW-Z])(?P<first>[0-9])\.(?P<last>[0-9])"
_BARE = re.compile(r"(?P<prefix>\s*)" + _CODE + r"(?P<suffix>[.!?]?\s*)")
_SPACE = r"[^\S\r\n]"
_LABELLED = re.compile(
    r"(?P<prefix>(?<!\S)(?i:code|identifiant|référence)\b"
    + rf"(?:{_SPACE}*:{_SPACE}*|{_SPACE}+(?:(?i:est|vaut){_SPACE}+)?))" + _CODE
    + r"(?=$|\s|[.!?,;:…»”)]+(?=\s|$))"
)


def _pronunciation(match):
    return " ".join((_LETTERS[match["letter"]], _DIGITS[int(match["first"])],
                     "point", _DIGITS[int(match["last"])]))


def pronounce_dotted_codes(text: str, language: str | None) -> str:
    if (language or "").lower().split("-")[0] != "fr":
        return text
    bare = _BARE.fullmatch(text)
    if bare:
        return bare["prefix"] + _pronunciation(bare) + bare["suffix"]
    return _LABELLED.sub(lambda m: m["prefix"] + _pronunciation(m), text)
