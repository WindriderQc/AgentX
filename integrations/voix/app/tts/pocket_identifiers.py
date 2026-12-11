"""Pronounce short French codes while preserving the written reply."""
import re


_DIGITS = "zéro un deux trois quatre cinq six sept huit neuf".split()
_SMALL = _DIGITS + "dix onze douze treize quatorze quinze seize dix-sept dix-huit dix-neuf".split()
_TENS = {2: "vingt", 3: "trente", 4: "quarante", 5: "cinquante", 6: "soixante"}
_LETTERS = dict(zip("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (
    "a", "bé", "cé", "dé", "e", "effe", "gé", "ache", "i", "ji", "ka", "elle",
    "emme", "enne", "o", "pé", "cu", "erre", "esse", "té", "u", "vé", "double vé",
    "ix", "i grec", "zède",
)))
# A leading v/V commonly prefixes a version. Keep short whole numbers with a
# leading zero intact as the zero may be significant in the written code.
_LETTER = r"(?P<letter>[A-UW-Z])"
_DOTTED = r"[0-9]\.[0-9]"
_BARE = re.compile(r"(?P<prefix>\s*)" + _LETTER + rf"(?P<number>{_DOTTED})(?P<suffix>[.!?]?\s*)")
_SPACE = r"[^\S\r\n]"
_LABELLED = re.compile(
    r"(?P<prefix>(?<!\S)(?i:code|identifiant|référence)\b"
    + rf"(?:{_SPACE}*:{_SPACE}*|{_SPACE}+(?:(?i:est|vaut){_SPACE}+)?))"
    + _LETTER + rf"(?P<number>{_DOTTED}|0|[1-9][0-9]?)"
    + r"(?=$|\s|[.!?,;:…»)”]+(?=\s|$))"
)


def _number_name(number: int) -> str:
    if number < 20:
        return _SMALL[number]
    if number == 80:
        return "quatre-vingts"
    if number > 80:
        return "quatre-vingt-" + _SMALL[number - 80]
    tens, unit = divmod(number, 10)
    if tens == 7:
        tens, unit = 6, unit + 10
    if not unit:
        return _TENS[tens]
    join = " et " if unit in (1, 11) else "-"
    return _TENS[tens] + join + _SMALL[unit]


def _pronunciation(match):
    letter = _LETTERS[match["letter"]]
    number = match["number"]
    if "." in number:
        return " ".join((letter, _DIGITS[int(number[0])], "point", _DIGITS[int(number[2])]))
    return letter.capitalize() + " " + _number_name(int(number))


def pronounce_codes(text: str, language: str | None) -> str:
    if (language or "").lower().split("-")[0] != "fr":
        return text
    bare = _BARE.fullmatch(text)
    if bare:
        return bare["prefix"] + _pronunciation(bare) + bare["suffix"]
    return _LABELLED.sub(lambda m: m["prefix"] + _pronunciation(m), text)
