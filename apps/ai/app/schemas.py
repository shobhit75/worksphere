"""Pydantic request/response contracts for the AI service (also published as OpenAPI)."""
from __future__ import annotations

from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class ChatTurn(Strict):
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=2000)


class AskRequest(Strict):
    question: str = Field(min_length=2, max_length=2000)
    history: list[ChatTurn] = Field(default_factory=list, max_length=8)
    project_id: UUID | None = None
    stream: bool = True


class Citation(Strict):
    ref: str = Field(description="Label used inside the answer, e.g. S1")
    document_id: str
    chunk_id: str
    source_type: str
    source_ref: str = Field(description="Console route of the original record")
    title: str
    snippet: str
    score: float


class Usage(Strict):
    input_tokens: int = 0
    output_tokens: int = 0
    estimated_cost_usd: float = 0.0


class Meta(Strict):
    correlation_id: str
    provider: str
    model: str
    prompt_id: str
    prompt_version: str
    embedding_version: str | None = None
    latency_ms: int = 0
    retrieved_chunks: int = 0
    flagged_chunks: int = 0
    fallback_used: bool = False


class AskResponse(Strict):
    answer: str
    citations: list[Citation]
    grounded: bool = Field(description="True only if the answer is backed by at least one retrieved source")
    confidence: float = Field(ge=0, le=1, description="Heuristic from retrieval scores and citation coverage; NOT a probability of correctness")
    degraded: bool = False
    status: Literal["ok", "degraded", "blocked", "no_evidence"] = "ok"
    notice: str = "AI-generated from your project records. Verify important details against the cited sources."
    usage: Usage
    meta: Meta


class AgentRunRequest(Strict):
    goal: str = Field(min_length=3, max_length=1000)
    thread_id: str | None = Field(default=None, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")


class Observation(Strict):
    step: int
    tool: str
    ok: bool
    summary: str


class Proposal(Strict):
    tool: str
    args: dict[str, Any]
    summary: str
    previous_state: dict[str, Any] | None = None
    idempotency_key: str


AgentStatus = Literal["running", "awaiting_approval", "completed", "failed", "escalated"]


class AgentRunResponse(Strict):
    thread_id: str
    status: AgentStatus
    node: str
    steps: int
    observations: list[Observation]
    proposals: list[Proposal]
    message: str
    reason: str | None = None
    notice: str = "Proposed actions are suggestions. Nothing changes until a person approves them."
    usage: Usage
    meta: Meta


class ProposalOutcome(Strict):
    idempotency_key: str
    status: Literal["executed", "rejected", "failed", "compensated"]
    detail: str = Field(default="", max_length=300)


class ResumeRequest(Strict):
    outcomes: list[ProposalOutcome] = Field(min_length=1, max_length=10)


class IndexSourceRequest(Strict):
    source_type: Literal["task", "comment", "project", "workflow_rule"]
    source_id: UUID


class IndexReport(Strict):
    seen: int = 0
    indexed: int = 0
    skipped_unchanged: int = 0
    skipped_empty: int = 0
    duplicates: int = 0
    malformed: int = 0
    deleted: int = 0
    failed: int = 0
    retried: int = 0


class ErrorBody(Strict):
    error: str
    correlation_id: str
    retry_after_s: int | None = None
