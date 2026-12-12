"""Bounded concurrency, retries with bounded backoff, rate limiting and a circuit breaker."""
from __future__ import annotations

import asyncio
import random
import time
from collections import defaultdict, deque
from typing import Awaitable, Callable, TypeVar

T = TypeVar("T")


class Overloaded(Exception):
    """Too many in-flight AI calls; the caller should retry later."""


class RateLimited(Exception):
    def __init__(self, retry_after_s: int):
        super().__init__("rate_limited")
        self.retry_after_s = retry_after_s


class CircuitOpen(Exception):
    pass


async def retry_async(
    fn: Callable[[], Awaitable[T]],
    *,
    attempts: int,
    base_s: float,
    cap_s: float,
    is_retryable: Callable[[Exception], bool],
    deadline_s: float | None = None,
    on_retry: Callable[[int, Exception], None] | None = None,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> T:
    """Exponential backoff with full jitter. Total attempts = attempts + 1, bounded by deadline."""
    started = time.monotonic()
    last: Exception | None = None
    for attempt in range(attempts + 1):
        try:
            return await fn()
        except Exception as exc:  # noqa: BLE001 - classification is delegated to is_retryable
            last = exc
            if attempt >= attempts or not is_retryable(exc):
                raise
            delay = random.uniform(0, min(cap_s, base_s * (2**attempt)))
            retry_after = getattr(exc, "retry_after_s", None)
            if retry_after:
                delay = min(cap_s, max(delay, float(retry_after)))
            if deadline_s is not None and time.monotonic() - started + delay > deadline_s:
                raise
            if on_retry:
                on_retry(attempt + 1, exc)
            await sleep(delay)
    assert last is not None
    raise last


class BoundedExecutor:
    """Caps concurrent model/tool work. Waiting longer than queue_wait_s sheds load."""

    def __init__(self, limit: int, queue_wait_s: float):
        self._sem = asyncio.Semaphore(limit)
        self._wait = queue_wait_s
        self.limit = limit
        self.inflight = 0

    async def __aenter__(self):
        try:
            await asyncio.wait_for(self._sem.acquire(), timeout=self._wait)
        except asyncio.TimeoutError as exc:
            raise Overloaded() from exc
        self.inflight += 1
        return self

    async def __aexit__(self, *_exc):
        self.inflight -= 1
        self._sem.release()


class RateLimiter:
    """Sliding-window limiter keyed by user. In-process: the API gateway's Redis limiter is the
    cross-instance control; this is a second, per-instance line of defence."""

    def __init__(self, per_minute: int, clock: Callable[[], float] = time.monotonic):
        self.per_minute = per_minute
        self._hits: dict[str, deque[float]] = defaultdict(deque)
        self._clock = clock

    def check(self, key: str) -> None:
        now = self._clock()
        window = self._hits[key]
        while window and now - window[0] >= 60:
            window.popleft()
        if len(window) >= self.per_minute:
            raise RateLimited(max(1, int(60 - (now - window[0]))))
        window.append(now)


class CircuitBreaker:
    def __init__(self, failures: int, reset_s: float, clock: Callable[[], float] = time.monotonic):
        self.failures_to_open = failures
        self.reset_s = reset_s
        self._clock = clock
        self._failures = 0
        self._opened_at: float | None = None

    @property
    def state(self) -> str:
        if self._opened_at is None:
            return "closed"
        if self._clock() - self._opened_at >= self.reset_s:
            return "half_open"
        return "open"

    def before_call(self) -> None:
        if self.state == "open":
            raise CircuitOpen()

    def record_success(self) -> None:
        self._failures = 0
        self._opened_at = None

    def record_failure(self) -> None:
        self._failures += 1
        if self._failures >= self.failures_to_open or self.state == "half_open":
            self._opened_at = self._clock()
