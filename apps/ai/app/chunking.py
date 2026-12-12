"""Deterministic, paragraph/sentence-aware chunking."""
from __future__ import annotations

import hashlib
import re

from .redaction import normalise_text


def content_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def estimate_tokens(text: str) -> int:
    # ~4 characters per token for English; good enough for budgets, not for billing.
    return max(1, (len(text) + 3) // 4)


def chunk_text(text: str, *, max_chars: int = 700, overlap: int = 80) -> list[str]:
    """Split on paragraphs, then sentences, packing up to max_chars with a small overlap.

    Returns [] for empty/whitespace-only content so callers can count it as skipped.
    """
    text = "\n".join(normalise_text(p) for p in text.splitlines())
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    if not text:
        return []
    pieces: list[str] = []
    for para in re.split(r"\n\s*\n", text):
        para = para.strip()
        if not para:
            continue
        if len(para) <= max_chars:
            pieces.append(para)
            continue
        pieces.extend(s.strip() for s in re.split(r"(?<=[.!?])\s+", para) if s.strip())

    chunks: list[str] = []
    current = ""
    for piece in pieces:
        while len(piece) > max_chars:  # a single very long sentence: hard split
            head, piece = piece[:max_chars], piece[max_chars:]
            if current:
                chunks.append(current)
                current = ""
            chunks.append(head)
        if not current:
            current = piece
        elif len(current) + 1 + len(piece) <= max_chars:
            current = f"{current} {piece}"
        else:
            chunks.append(current)
            tail = current[-overlap:] if overlap and len(current) > overlap else ""
            current = f"{tail} {piece}".strip() if tail and len(tail) + 1 + len(piece) <= max_chars else piece
    if current:
        chunks.append(current)
    return chunks
