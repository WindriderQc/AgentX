"""Say known product names the French way while preserving the written reply."""
import re


# Written name (lower case) -> French spoken spelling. Add a name only after
# someone has heard the voice say it wrong.
_SPOKEN = {"hermes": "Hermès"}
# A name inside a path, address, file or compound identifier is not prose.
_NAME = re.compile(
    r"(?<![\w./\\@:#-])(?:" + "|".join(map(re.escape, _SPOKEN)) + r")(?![\w/\\@#-]|[.:][\w/\\])",
    re.IGNORECASE,
)


def pronounce_names(text: str, language: str | None) -> str:
    if (language or "").lower().replace("_", "-").split("-")[0] != "fr":
        return text
    return _NAME.sub(lambda match: _SPOKEN[match[0].lower()], text)
