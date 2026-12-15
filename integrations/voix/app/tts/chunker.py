"""Clause chunker — splits reply text into speakable clauses.

Text is accumulated and a clause is flushed as soon as a boundary is reached
(. ! ? ; :, or a long comma) past a minimum length, so a streamed reply starts
speaking after its first sentence instead of after its last.

Pure stdlib so it's unit-testable without any models.
"""
from __future__ import annotations

from typing import Iterable

# strong boundaries always flush; comma flushes only past min_chars
_STRONG = ".!?;:\n"
_SOFT = ","


class ClauseChunker:
    def __init__(self, min_chars: int = 40, *, sentence_only: bool = False) -> None:
        self.min_chars = min_chars
        self._strong = ".!?\n" if sentence_only else _STRONG
        self._soft = "" if sentence_only else _SOFT
        self._buf: list[str] = []
        self._held_boundary = False

    def feed(self, text: str) -> list[str]:
        """Add a delta, waiting one character when punctuation could be inside a number."""
        ready: list[str] = []
        for ch in text:
            if self._held_boundary:
                left, mark = self._buf[-2:]
                inside_number = ch.isdecimal() or (mark == "." and left.isdecimal() and ch.isalpha())
                if not inside_number:
                    ready.append(self.flush())
                self._held_boundary = False

            previous = self._buf[-1] if self._buf else ""
            self._buf.append(ch)
            if ch not in self._strong:
                if ch not in self._soft or len(self._buf) < self.min_chars:
                    continue
                if len("".join(self._buf).strip()) < max(1, self.min_chars // 4):
                    continue
            # A decimal, clock, or identifier can span multiple deltas.
            if (ch == "." and previous.isalnum()) or (ch in ",:" and previous.isdecimal()):
                self._held_boundary = True
            else:
                clause = self.flush()
                if clause:
                    ready.append(clause)
        return ready

    def flush(self) -> str | None:
        """Return whatever's left at end-of-stream (the final partial clause)."""
        clause = "".join(self._buf).strip()
        self._buf.clear()
        self._held_boundary = False
        return clause or None


def chunk_all(tokens: Iterable[str], *, min_chars: int = 40) -> list[str]:
    """Sync helper for tests."""
    chunker = ClauseChunker(min_chars=min_chars)
    out: list[str] = []
    for tok in tokens:
        out.extend(chunker.feed(tok))
    tail = chunker.flush()
    if tail:
        out.append(tail)
    return out
