"""Provider chain: per-provider timeout, bounded retries, circuit breaker and ordered fallback."""
from __future__ import annotations

import asyncio
import logging
import random
from typing import AsyncIterator, Callable

from .. import metrics
from ..logging_setup import log
from ..resilience import CircuitBreaker, CircuitOpen, retry_async
from .base import Completion, CompletionRequest, LLMProvider, MidStreamFailure, ProviderError, ProviderUnavailable, StreamEvent
from .mock import MockProvider
from .openai_compat import OpenAICompatProvider

logger = logging.getLogger("ai.providers")


class ProviderChain:
    def __init__(self, providers: list[LLMProvider], *, timeout_s: float, max_retries: int, backoff_base_s: float,
                 backoff_cap_s: float, breaker_failures: int, breaker_reset_s: float,
                 sleep: Callable[[float], "asyncio.Future"] = asyncio.sleep):
        if not providers:
            raise ValueError("at least one provider is required")
        self.providers = providers
        self.timeout_s = timeout_s
        self.max_retries = max_retries
        self.base = backoff_base_s
        self.cap = backoff_cap_s
        self._sleep = sleep
        self.breakers = {p.name + ":" + p.model: CircuitBreaker(breaker_failures, breaker_reset_s) for p in providers}

    @property
    def primary(self) -> LLMProvider:
        return self.providers[0]

    def _key(self, p: LLMProvider) -> str:
        return p.name + ":" + p.model

    def status(self) -> dict[str, str]:
        return {self._key(p): self.breakers[self._key(p)].state for p in self.providers}

    # ---- non-streaming ------------------------------------------------------------------
    async def complete(self, req: CompletionRequest) -> Completion:
        codes: list[str] = []
        for idx, p in enumerate(self.providers):
            br = self.breakers[self._key(p)]
            try:
                br.before_call()
            except CircuitOpen:
                codes.append("circuit_open")
                metrics.BREAKER_STATE.labels(p.name).set(1)
                continue
            try:
                with metrics.PROVIDER_LATENCY.labels(p.name).time():
                    result = await retry_async(
                        lambda p=p: asyncio.wait_for(p.complete(req), timeout=self.timeout_s),
                        attempts=self.max_retries, base_s=self.base, cap_s=self.cap,
                        is_retryable=_retryable, sleep=self._sleep,
                        on_retry=lambda n, e, p=p: log(logger, logging.WARNING, "provider_retry", provider=p.name, attempt=n, code=_code(e)),
                    )
                br.record_success()
                metrics.BREAKER_STATE.labels(p.name).set(0)
                result.fallback_used = idx > 0
                return result
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                code = _code(exc)
                codes.append(code)
                br.record_failure()
                metrics.PROVIDER_ERRORS.labels(p.name, code).inc()
                metrics.BREAKER_STATE.labels(p.name).set(1 if br.state == "open" else 0)
                log(logger, logging.WARNING, "provider_failed", provider=p.name, code=code, next=idx + 1 < len(self.providers))
        raise ProviderUnavailable(codes)

    # ---- streaming ----------------------------------------------------------------------
    async def stream(self, req: CompletionRequest) -> AsyncIterator[StreamEvent]:
        """Retries/fallback happen only BEFORE the first token. After that a failure is surfaced
        as MidStreamFailure so the caller can discard the partial answer and degrade cleanly."""
        codes: list[str] = []
        for idx, p in enumerate(self.providers):
            br = self.breakers[self._key(p)]
            try:
                br.before_call()
            except CircuitOpen:
                codes.append("circuit_open")
                metrics.BREAKER_STATE.labels(p.name).set(1)
                continue
            attempt = 0
            while True:
                started = False
                try:
                    async with asyncio.timeout(self.timeout_s):
                        with metrics.PROVIDER_LATENCY.labels(p.name).time():
                            async for ev in p.stream(req):
                                if not started:
                                    started = True
                                    yield StreamEvent(provider=p.name, model=p.model, fallback=idx > 0)
                                yield ev
                    br.record_success()
                    metrics.BREAKER_STATE.labels(p.name).set(0)
                    return
                except asyncio.CancelledError:
                    raise
                except (ProviderError, TimeoutError) as exc:
                    code = _code(exc)
                    if started:
                        br.record_failure()
                        metrics.PROVIDER_ERRORS.labels(p.name, code).inc()
                        raise MidStreamFailure(code) from exc
                    if _retryable(exc) and attempt < self.max_retries:
                        delay = random.uniform(0, min(self.cap, self.base * (2**attempt)))
                        retry_after = getattr(exc, "retry_after_s", None)
                        if retry_after:
                            delay = min(self.cap, max(delay, float(retry_after)))
                        log(logger, logging.WARNING, "provider_retry", provider=p.name, attempt=attempt + 1, code=code)
                        attempt += 1
                        await self._sleep(delay)
                        continue
                    codes.append(code)
                    br.record_failure()
                    metrics.PROVIDER_ERRORS.labels(p.name, code).inc()
                    metrics.BREAKER_STATE.labels(p.name).set(1 if br.state == "open" else 0)
                    break
        raise ProviderUnavailable(codes)


def _retryable(exc: Exception) -> bool:
    if isinstance(exc, (asyncio.TimeoutError, TimeoutError)):
        return True
    return bool(getattr(exc, "retryable", False))


def _code(exc: Exception) -> str:
    if isinstance(exc, (asyncio.TimeoutError, TimeoutError)):
        return "timeout"
    return getattr(exc, "code", type(exc).__name__)


def build_provider(kind: str, *, base_url: str, api_key: str, model: str, timeout_s: float, fault: str = "none", slow_s: float = 5.0) -> LLMProvider:
    if kind == "mock":
        return MockProvider(model=model or "mock-extractive-1", fault=fault, slow_s=slow_s)
    if kind == "openai_compat":
        return OpenAICompatProvider(name="openai_compat", base_url=base_url, api_key=api_key, model=model, timeout_s=timeout_s)
    raise ValueError(f"unknown provider '{kind}'")


def build_chain(settings) -> ProviderChain:
    providers: list[LLMProvider] = [
        build_provider(settings.provider, base_url=settings.provider_base_url, api_key=settings.provider_api_key,
                       model=settings.model, timeout_s=settings.provider_timeout_s, fault=settings.mock_fault)
    ]
    if settings.fallback_provider not in ("none", ""):
        providers.append(
            build_provider(settings.fallback_provider, base_url=settings.fallback_base_url or settings.provider_base_url,
                           api_key=settings.fallback_api_key or settings.provider_api_key,
                           model=settings.fallback_model or settings.model, timeout_s=settings.provider_timeout_s)
        )
    return ProviderChain(
        providers, timeout_s=settings.provider_timeout_s, max_retries=settings.max_retries,
        backoff_base_s=settings.backoff_base_s, backoff_cap_s=settings.backoff_cap_s,
        breaker_failures=settings.breaker_failures, breaker_reset_s=settings.breaker_reset_s,
    )
