"""Sensitive-data minimisation (before the model) and safe output handling (after it)."""
from __future__ import annotations

import re
import unicodedata

# Secrets: always redacted, whatever AI_REDACT_PII says.
_SECRET_PATTERNS = [
    re.compile(r"\bsk-[A-Za-z0-9_\-]{16,}\b"),                       # provider-style API keys
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),                               # AWS access key id
    re.compile(r"\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\b"),  # JWT
    re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._\-]{16,}"),
    re.compile(r"(?i)\b(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*\S{6,}"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
]
_EMAIL = re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b")
_PHONE = re.compile(r"(?<!\w)(?:\+?\d[\d\s().\-]{8,}\d)(?!\w)")
_CARD = re.compile(r"\b(?:\d[ -]?){13,19}\b")

_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2066-\u2069]")  # escapes only: never literal bidi characters in source
_HTML_TAG = re.compile(r"</?[A-Za-z][^>]*>")
_MD_IMAGE = re.compile(r"!\[[^\]]*\]\([^)]*\)")
_MD_LINK = re.compile(r"\[([^\]]+)\]\(([^)]*)\)")
_BARE_URL = re.compile(r"(?i)\b(?:https?://|ftp://|data:|javascript:)\S+")


def normalise_text(text: str) -> str:
    """NFKC-normalise and strip control / bidi-override characters."""
    text = unicodedata.normalize("NFKC", text)
    text = _CONTROL.sub("", text)
    return re.sub(r"[ \t]+", " ", text).strip()


def redact_secrets(text: str) -> str:
    for pattern in _SECRET_PATTERNS:
        text = pattern.sub("[REDACTED_SECRET]", text)
    return text


_UUID = re.compile(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b")


def redact_pii(text: str) -> str:
    # UUIDs are identifiers, not personal data; their digit runs must not be mistaken for card/phone numbers.
    held: list[str] = []

    def hold(m: re.Match) -> str:
        held.append(m.group(0))
        return f"\x00U{len(held) - 1}\x00"

    text = _UUID.sub(hold, text)
    text = _EMAIL.sub("[EMAIL]", text)
    text = _CARD.sub("[NUMBER]", text)
    text = _PHONE.sub("[PHONE]", text)
    return re.sub(r"\x00U(\d+)\x00", lambda m: held[int(m.group(1))], text)


def minimise_for_model(text: str, *, pii: bool) -> str:
    """What may be sent to a (possibly third-party) model."""
    text = redact_secrets(normalise_text(text))
    return redact_pii(text) if pii else text


def sanitise_output(text: str) -> str:
    """Make model output safe to display as plain text.

    The UI renders output as text, never as HTML or Markdown, so this is defence in depth:
    it removes HTML, markdown images (a classic data-exfiltration channel via image URLs),
    external links and bare URLs, and re-redacts secrets that the model may have echoed.
    """
    text = _CONTROL.sub("", text)
    text = _HTML_TAG.sub("", text)
    text = _MD_IMAGE.sub("", text)
    text = _MD_LINK.sub(lambda m: m.group(1) if not m.group(2).startswith("/") else m.group(0), text)
    text = _BARE_URL.sub("[link removed]", text)
    return redact_secrets(text).strip()
