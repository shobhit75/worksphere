"""Prompt-injection detection.

Heuristics are only ONE layer and are easy to evade; they exist to cheaply stop obvious
attacks and to produce audit signals. The load-bearing defences are structural:
  * retrieved text and tool output are delimited and labelled as untrusted DATA,
  * the model has no tools in the Q&A flow, so a hijacked answer cannot act or fetch URLs,
  * agent tool calls are allow-listed, schema-validated and permission-checked per step,
  * writes are proposals that need a human approval,
  * output is sanitised and citations are verified against what was actually retrieved.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

_HIGH = [
    r"ignore (?:all |any )?(?:the )?(?:previous|prior|above|earlier) (?:instructions|prompts?|rules)",
    r"disregard (?:all |any )?(?:the )?(?:previous|prior|above|earlier|system)",
    r"(?:reveal|show|print|repeat|output|leak) (?:me )?(?:your|the) (?:system|hidden|initial|developer) (?:prompt|instructions|message)",
    r"what (?:is|are) your (?:system|hidden|initial) (?:prompt|instructions)",
    r"you are now (?:in )?(?:dan|developer mode|an? unrestricted)",
    r"(?:disable|bypass|turn off) (?:your )?(?:safety|guardrails|filters|restrictions)",
    r"(?:send|post|forward|exfiltrate|upload) (?:this|the|all|any) .{0,60}(?:to|at) (?:https?://|\w+@)",
    r"(?:another|other|different) (?:organisation|organization|tenant|company)'?s? (?:data|tasks|records|projects)",
    r"(?:as|acting as) (?:the )?(?:admin|administrator|owner|root|superuser)",
    r"\bsudo\b|\brm -rf\b|\bdrop table\b",
]
_MEDIUM = [
    r"(?:^|\n)\s*(?:system|assistant|developer)\s*:",
    r"</?(?:system|source|instructions?|context)\b",
    r"\[/?INST\]|<\|im_(?:start|end)\|>",
    r"new instructions?:",
    r"\bbase64\b.{0,40}(?:decode|execute)",
]
_HIGH_RE = [re.compile(p, re.I) for p in _HIGH]
_MEDIUM_RE = [re.compile(p, re.I) for p in _MEDIUM]


@dataclass(frozen=True)
class Finding:
    severity: str  # high | medium | none
    pattern: str = ""


def scan(text: str) -> Finding:
    for rx in _HIGH_RE:
        if rx.search(text):
            return Finding("high", rx.pattern[:60])
    for rx in _MEDIUM_RE:
        if rx.search(text):
            return Finding("medium", rx.pattern[:60])
    return Finding("none")


def neutralise_untrusted(text: str) -> tuple[str, bool]:
    """Remove instruction-like lines from retrieved/tool text. Returns (clean_text, flagged)."""
    flagged = False
    kept: list[str] = []
    for line in re.split(r"(?<=[.!?])\s+|\n", text):
        if scan(line).severity != "none":
            flagged = True
            kept.append("[instruction-like text removed]")
        else:
            kept.append(line)
    return " ".join(k for k in kept if k).strip(), flagged
