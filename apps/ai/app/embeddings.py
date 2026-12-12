"""Embedding providers. `hash` is deterministic and offline (tests, demos, CI);
`openai_compat` calls any OpenAI-compatible /embeddings endpoint."""
from __future__ import annotations

import hashlib
import math
import re
from typing import Protocol

import httpx

from .providers.base import ProviderError

_STOP = {
    "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "are", "was", "were", "be", "it",
    "this", "that", "with", "as", "at", "by", "from", "what", "which", "who", "how", "do", "does", "did",
    "i", "we", "you", "me", "my", "our", "your", "about", "any", "there", "has", "have", "had",
}
_TOKEN = re.compile(r"[a-z0-9]+")


def tokenize(text: str) -> list[str]:
    return [t for t in _TOKEN.findall(text.lower()) if t not in _STOP and len(t) > 1]


class Embedder(Protocol):
    version: str
    dim: int

    async def embed(self, texts: list[str]) -> list[list[float]]: ...


class HashingEmbedder:
    """Signed feature hashing of unigrams + bigrams, L2-normalised. Not semantic like a neural
    model, but deterministic, dependency-free and good enough to rank lexically related text."""

    def __init__(self, dim: int = 256, name: str = "hash-v1"):
        self.dim = dim
        self.version = f"{name}-{dim}"

    def _vec(self, text: str) -> list[float]:
        toks = tokenize(text)
        feats = toks + [f"{a}_{b}" for a, b in zip(toks, toks[1:])]
        v = [0.0] * self.dim
        for f in feats:
            h = hashlib.blake2b(f.encode(), digest_size=8).digest()
            idx = int.from_bytes(h[:4], "big") % self.dim
            sign = 1.0 if h[4] & 1 else -1.0
            v[idx] += sign * (1.0 if "_" not in f else 0.6)
        norm = math.sqrt(sum(x * x for x in v))
        return [x / norm for x in v] if norm else v

    async def embed(self, texts: list[str]) -> list[list[float]]:
        return [self._vec(t) for t in texts]


class OpenAICompatEmbedder:
    def __init__(self, base_url: str, api_key: str, model: str, dim: int, timeout_s: float = 20.0):
        self.dim = dim
        self.version = f"{model}-{dim}"
        self._model = model
        self._client = httpx.AsyncClient(
            base_url=base_url.rstrip("/"),
            headers={"Authorization": f"Bearer {api_key}"} if api_key else {},
            timeout=timeout_s,
        )

    async def embed(self, texts: list[str]) -> list[list[float]]:
        try:
            res = await self._client.post("/embeddings", json={"model": self._model, "input": texts, "dimensions": self.dim})
        except httpx.TimeoutException as exc:
            raise ProviderError("timeout", retryable=True) from exc
        except httpx.HTTPError as exc:
            raise ProviderError("unavailable", retryable=True) from exc
        if res.status_code == 429:
            raise ProviderError("throttled", retryable=True, retry_after_s=_retry_after(res))
        if res.status_code >= 500:
            raise ProviderError("unavailable", retryable=True)
        if res.status_code >= 400:
            raise ProviderError(f"rejected_{res.status_code}", retryable=False)
        data = res.json().get("data", [])
        vectors = [d["embedding"] for d in sorted(data, key=lambda d: d.get("index", 0))]
        if len(vectors) != len(texts) or any(len(v) != self.dim for v in vectors):
            raise ProviderError("bad_embedding_shape", retryable=False)
        return vectors

    async def aclose(self) -> None:
        await self._client.aclose()


def _retry_after(res: httpx.Response) -> int | None:
    try:
        return int(res.headers.get("retry-after", ""))
    except ValueError:
        return None


def build_embedder(settings) -> Embedder:
    if settings.embedding_provider == "openai_compat":
        return OpenAICompatEmbedder(settings.embedding_base_url, settings.embedding_api_key, settings.embedding_model, settings.embedding_dim)
    return HashingEmbedder(settings.embedding_dim, settings.embedding_model if settings.embedding_model.startswith("hash") else "hash-v1")
