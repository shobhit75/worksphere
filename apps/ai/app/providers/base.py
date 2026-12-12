"""Provider-agnostic model boundary. Business code depends only on these types."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import AsyncIterator, Literal, Protocol


class ProviderError(Exception):
    """A model/embedding provider failure. Never carries response bodies (they can echo prompts)."""

    def __init__(self, code: str, *, retryable: bool = False, retry_after_s: int | None = None):
        super().__init__(code)
        self.code = code
        self.retryable = retryable
        self.retry_after_s = retry_after_s


class ProviderUnavailable(Exception):
    def __init__(self, codes: list[str]):
        super().__init__("provider_unavailable")
        self.codes = codes


class MidStreamFailure(Exception):
    """The provider failed after tokens were already emitted."""


@dataclass
class ChatMessage:
    role: Literal["system", "user", "assistant"]
    content: str


@dataclass
class CompletionRequest:
    messages: list[ChatMessage]
    purpose: Literal["answer", "decide"] = "answer"
    max_tokens: int = 500
    temperature: float = 0.0
    json_mode: bool = False


@dataclass
class TokenUsage:
    input_tokens: int = 0
    output_tokens: int = 0


@dataclass
class Completion:
    text: str
    usage: TokenUsage
    provider: str
    model: str
    fallback_used: bool = False


@dataclass
class StreamEvent:
    text: str = ""
    usage: TokenUsage | None = None
    provider: str | None = None
    model: str | None = None
    fallback: bool = False


class LLMProvider(Protocol):
    name: str
    model: str

    async def complete(self, req: CompletionRequest) -> Completion: ...

    def stream(self, req: CompletionRequest) -> AsyncIterator[StreamEvent]: ...


def approx_tokens(text: str) -> int:
    return max(1, (len(text) + 3) // 4)
