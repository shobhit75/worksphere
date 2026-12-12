"""Client for any OpenAI-compatible /chat/completions endpoint (hosted, vLLM, Ollama, LM Studio...)."""
from __future__ import annotations

import json
from typing import AsyncIterator

import httpx

from .base import Completion, CompletionRequest, ProviderError, StreamEvent, TokenUsage, approx_tokens


class OpenAICompatProvider:
    def __init__(self, *, name: str, base_url: str, api_key: str, model: str, timeout_s: float):
        self.name = name
        self.model = model
        self._client = httpx.AsyncClient(
            base_url=base_url.rstrip("/"),
            headers={"Authorization": f"Bearer {api_key}"} if api_key else {},
            timeout=httpx.Timeout(timeout_s, connect=min(5.0, timeout_s)),
        )

    def _payload(self, req: CompletionRequest, stream: bool) -> dict:
        body: dict = {
            "model": self.model,
            "messages": [{"role": m.role, "content": m.content} for m in req.messages],
            "max_tokens": req.max_tokens,
            "temperature": req.temperature,
            "stream": stream,
        }
        if stream:
            body["stream_options"] = {"include_usage": True}
        if req.json_mode:
            body["response_format"] = {"type": "json_object"}
        return body

    @staticmethod
    def _raise_for(status: int, headers: httpx.Headers) -> None:
        if status == 429:
            try:
                retry_after = int(headers.get("retry-after", ""))
            except ValueError:
                retry_after = None
            raise ProviderError("throttled", retryable=True, retry_after_s=retry_after)
        if status >= 500:
            raise ProviderError("unavailable", retryable=True)
        if status >= 400:
            # Deliberately do not read the body: providers may echo prompt content in errors.
            raise ProviderError(f"rejected_{status}", retryable=False)

    async def complete(self, req: CompletionRequest) -> Completion:
        try:
            res = await self._client.post("/chat/completions", json=self._payload(req, False))
        except httpx.TimeoutException as exc:
            raise ProviderError("timeout", retryable=True) from exc
        except httpx.HTTPError as exc:
            raise ProviderError("unavailable", retryable=True) from exc
        self._raise_for(res.status_code, res.headers)
        try:
            data = res.json()
            text = data["choices"][0]["message"]["content"] or ""
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise ProviderError("bad_response", retryable=False) from exc
        usage = data.get("usage") or {}
        return Completion(
            text=text,
            usage=TokenUsage(usage.get("prompt_tokens") or sum(approx_tokens(m.content) for m in req.messages), usage.get("completion_tokens") or approx_tokens(text)),
            provider=self.name,
            model=self.model,
        )

    async def stream(self, req: CompletionRequest) -> AsyncIterator[StreamEvent]:
        produced = ""
        usage: TokenUsage | None = None
        try:
            async with self._client.stream("POST", "/chat/completions", json=self._payload(req, True)) as res:
                self._raise_for(res.status_code, res.headers)
                async for line in res.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    chunk = line[5:].strip()
                    if chunk == "[DONE]":
                        break
                    try:
                        obj = json.loads(chunk)
                    except json.JSONDecodeError:
                        continue
                    if obj.get("usage"):
                        usage = TokenUsage(obj["usage"].get("prompt_tokens", 0), obj["usage"].get("completion_tokens", 0))
                    for choice in obj.get("choices") or []:
                        delta = (choice.get("delta") or {}).get("content")
                        if delta:
                            produced += delta
                            yield StreamEvent(text=delta)
        except httpx.TimeoutException as exc:
            raise ProviderError("timeout", retryable=True) from exc
        except httpx.HTTPError as exc:
            raise ProviderError("unavailable", retryable=True) from exc
        yield StreamEvent(usage=usage or TokenUsage(sum(approx_tokens(m.content) for m in req.messages), approx_tokens(produced)))

    async def aclose(self) -> None:
        await self._client.aclose()
