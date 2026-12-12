"""Prometheus metrics. Labels are low-cardinality; never put user ids, prompts or tenants in labels."""
from __future__ import annotations

from prometheus_client import CollectorRegistry, Counter, Gauge, Histogram, generate_latest

REGISTRY = CollectorRegistry()

REQUESTS = Counter("ai_requests_total", "AI requests by route and outcome", ["route", "status"], registry=REGISTRY)
REQUEST_LATENCY = Histogram(
    "ai_request_latency_seconds", "End-to-end AI request latency", ["route"],
    buckets=(0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30), registry=REGISTRY,
)
PROVIDER_LATENCY = Histogram(
    "ai_provider_latency_seconds", "Model provider call latency", ["provider"],
    buckets=(0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30), registry=REGISTRY,
)
PROVIDER_ERRORS = Counter("ai_provider_errors_total", "Provider failures", ["provider", "code"], registry=REGISTRY)
TOKENS = Counter("ai_tokens_total", "Tokens used", ["direction"], registry=REGISTRY)
COST = Counter("ai_estimated_cost_usd_total", "Estimated spend in USD", registry=REGISTRY)
FALLBACKS = Counter("ai_fallback_total", "Fallback or degraded responses", ["kind"], registry=REGISTRY)
RETRIEVAL_HITS = Histogram("ai_retrieval_hits", "Chunks returned per retrieval", buckets=(0, 1, 2, 3, 4, 6, 8, 12), registry=REGISTRY)
RETRIEVAL_TOP_SCORE = Histogram(
    "ai_retrieval_top_score", "Top similarity score per retrieval",
    buckets=(0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1.0), registry=REGISTRY,
)
NO_EVIDENCE = Counter("ai_no_evidence_total", "Questions with no authorised evidence", registry=REGISTRY)
GUARD_EVENTS = Counter("ai_guard_events_total", "Security guard activations", ["kind"], registry=REGISTRY)
TOOL_CALLS = Counter("ai_tool_calls_total", "Agent tool calls", ["tool", "outcome"], registry=REGISTRY)
AGENT_RUNS = Counter("ai_agent_runs_total", "Agent runs by terminal/interrupt status", ["status"], registry=REGISTRY)
INFLIGHT = Gauge("ai_inflight_requests", "In-flight AI calls", registry=REGISTRY)
BREAKER_STATE = Gauge("ai_circuit_breaker_open", "1 when the provider circuit is open", ["provider"], registry=REGISTRY)
INDEX_DOCS = Counter("ai_index_documents_total", "Indexing outcomes", ["outcome"], registry=REGISTRY)


def render() -> bytes:
    return generate_latest(REGISTRY)
