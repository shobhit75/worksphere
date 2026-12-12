"""Runtime configuration. Everything is externalised to environment variables.

No provider credential has a default value and none is ever logged or baked into an image.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field


def _bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _int(name: str, default: int) -> int:
    return int(os.getenv(name, default))


def _float(name: str, default: float) -> float:
    return float(os.getenv(name, default))


@dataclass(frozen=True)
class Settings:
    env: str = "development"
    service_name: str = "worksphere-ai"

    # --- service-to-service auth (the Node API signs short-lived tokens with this) ---
    service_secret: str = ""
    service_issuer: str = "worksphere-api"
    service_audience: str = "worksphere-ai"

    # --- data stores ---
    database_url: str = ""
    retriever: str = "memory"  # memory | pgvector
    vector_search_mode: str = "exact"  # exact (always correct, tenant-bounded scan) | ann (HNSW; see docs/ai/data-model.md)

    # --- chat provider (primary + optional fallback), both OpenAI-compatible or "mock" ---
    provider: str = "mock"  # mock | openai_compat
    provider_base_url: str = ""
    provider_api_key: str = field(default="", repr=False)
    model: str = "mock-extractive-1"
    fallback_provider: str = "none"  # none | mock | openai_compat
    fallback_base_url: str = ""
    fallback_api_key: str = field(default="", repr=False)
    fallback_model: str = ""

    # --- embeddings ---
    embedding_provider: str = "hash"  # hash | openai_compat
    embedding_base_url: str = ""
    embedding_api_key: str = field(default="", repr=False)
    embedding_model: str = "hash-v1"
    embedding_dim: int = 256

    # --- limits / resilience ---
    max_input_chars: int = 2000
    max_context_chars: int = 6000
    max_output_tokens: int = 600
    provider_timeout_s: float = 30.0
    max_retries: int = 2
    backoff_base_s: float = 0.4
    backoff_cap_s: float = 4.0
    max_concurrency: int = 8
    queue_wait_s: float = 2.0
    rate_limit_per_min: int = 30
    breaker_failures: int = 4
    breaker_reset_s: float = 20.0
    top_k: int = 6
    min_score: float = 0.12
    agent_max_steps: int = 6
    agent_max_writes: int = 3
    tool_timeout_s: float = 5.0
    tool_max_result_chars: int = 4000

    # --- behaviour flags ---
    redact_pii: bool = True
    retrieval_enabled: bool = True
    agent_enabled: bool = True
    prompt_dir: str = "prompts"
    # Deterministic fault injection for incident drills. Refused in production.
    mock_fault: str = "none"  # none | outage | slow | garbage | flaky

    # --- cost estimation (USD per 1K tokens) for budgets/alerts ---
    price_in_per_1k: float = 0.0
    price_out_per_1k: float = 0.0

    @property
    def embedding_version(self) -> str:
        return f"{self.embedding_model}-{self.embedding_dim}"

    @classmethod
    def from_env(cls) -> "Settings":
        s = cls(
            env=os.getenv("AI_ENV", os.getenv("NODE_ENV", "development")),
            service_secret=os.getenv("AI_SERVICE_SECRET", ""),
            database_url=os.getenv("AI_DATABASE_URL", ""),
            retriever=os.getenv("AI_RETRIEVER", "memory"),
            vector_search_mode=os.getenv("AI_VECTOR_SEARCH_MODE", "exact"),
            provider=os.getenv("AI_PROVIDER", "mock"),
            provider_base_url=os.getenv("AI_BASE_URL", ""),
            provider_api_key=os.getenv("AI_API_KEY", ""),
            model=os.getenv("AI_MODEL", "mock-extractive-1"),
            fallback_provider=os.getenv("AI_FALLBACK_PROVIDER", "none"),
            fallback_base_url=os.getenv("AI_FALLBACK_BASE_URL", ""),
            fallback_api_key=os.getenv("AI_FALLBACK_API_KEY", ""),
            fallback_model=os.getenv("AI_FALLBACK_MODEL", ""),
            embedding_provider=os.getenv("AI_EMBEDDING_PROVIDER", "hash"),
            embedding_base_url=os.getenv("AI_EMBEDDING_BASE_URL", os.getenv("AI_BASE_URL", "")),
            embedding_api_key=os.getenv("AI_EMBEDDING_API_KEY", os.getenv("AI_API_KEY", "")),
            embedding_model=os.getenv("AI_EMBEDDING_MODEL", "hash-v1"),
            embedding_dim=_int("AI_EMBEDDING_DIM", 256),
            max_input_chars=_int("AI_MAX_INPUT_CHARS", 2000),
            max_context_chars=_int("AI_MAX_CONTEXT_CHARS", 6000),
            max_output_tokens=_int("AI_MAX_OUTPUT_TOKENS", 600),
            provider_timeout_s=_float("AI_PROVIDER_TIMEOUT_S", 30.0),
            max_retries=_int("AI_MAX_RETRIES", 2),
            backoff_base_s=_float("AI_BACKOFF_BASE_S", 0.4),
            backoff_cap_s=_float("AI_BACKOFF_CAP_S", 4.0),
            max_concurrency=_int("AI_MAX_CONCURRENCY", 8),
            queue_wait_s=_float("AI_QUEUE_WAIT_S", 2.0),
            rate_limit_per_min=_int("AI_RATE_LIMIT_PER_MIN", 30),
            breaker_failures=_int("AI_BREAKER_FAILURES", 4),
            breaker_reset_s=_float("AI_BREAKER_RESET_S", 20.0),
            top_k=_int("AI_TOP_K", 6),
            min_score=_float("AI_MIN_SCORE", 0.12),
            agent_max_steps=_int("AI_AGENT_MAX_STEPS", 6),
            agent_max_writes=_int("AI_AGENT_MAX_WRITES", 3),
            tool_timeout_s=_float("AI_TOOL_TIMEOUT_S", 5.0),
            tool_max_result_chars=_int("AI_TOOL_MAX_RESULT_CHARS", 4000),
            redact_pii=_bool("AI_REDACT_PII", True),
            retrieval_enabled=_bool("AI_RETRIEVAL_ENABLED", True),
            agent_enabled=_bool("AI_AGENT_ENABLED", True),
            prompt_dir=os.getenv("AI_PROMPT_DIR", "prompts"),
            mock_fault=os.getenv("AI_MOCK_FAULT", "none"),
            price_in_per_1k=_float("AI_PRICE_IN_PER_1K", 0.0),
            price_out_per_1k=_float("AI_PRICE_OUT_PER_1K", 0.0),
        )
        s.validate()
        return s

    def validate(self) -> None:
        if self.env == "production":
            if len(self.service_secret) < 32:
                raise RuntimeError("AI_SERVICE_SECRET must be at least 32 characters in production")
            if self.mock_fault != "none":
                raise RuntimeError("AI_MOCK_FAULT is not allowed in production")
            if self.provider == "mock":
                raise RuntimeError("AI_PROVIDER=mock is not allowed in production")
        if self.provider == "openai_compat" and not self.provider_base_url:
            raise RuntimeError("AI_BASE_URL is required for AI_PROVIDER=openai_compat")
        if self.retriever == "pgvector" and not self.database_url:
            raise RuntimeError("AI_DATABASE_URL is required for AI_RETRIEVER=pgvector")
        if self.embedding_dim <= 0 or self.embedding_dim > 2000:
            raise RuntimeError("AI_EMBEDDING_DIM out of range")
