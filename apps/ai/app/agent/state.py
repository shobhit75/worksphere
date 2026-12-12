"""Typed agent state. Everything needed to resume a run lives here and is checkpointed."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

from ..schemas import AgentStatus, Proposal, ProposalOutcome

Node = Literal["decide", "run_read", "stage_write", "await_approval", "finalize", "done"]


class ObsRecord(BaseModel):
    step: int
    tool: str
    ok: bool
    summary: str
    result_json: str = ""


class PendingCall(BaseModel):
    tool: str
    args: dict[str, Any]


class AgentState(BaseModel):
    thread_id: str
    organisation_id: str
    user_id: str
    role: str
    correlation_id: str
    goal: str

    node: Node = "decide"
    status: AgentStatus = "running"
    iteration: int = 0           # model decisions taken; bounded by AI_AGENT_MAX_STEPS
    transitions: int = 0         # total node executions; hard upper bound against any loop bug
    invalid_decisions: int = 0
    consecutive_failures: int = 0
    pending: PendingCall | None = None
    seen_calls: list[str] = Field(default_factory=list)
    observations: list[ObsRecord] = Field(default_factory=list)
    proposals: list[Proposal] = Field(default_factory=list)
    outcomes: list[ProposalOutcome] = Field(default_factory=list)
    message: str = ""
    reason: str | None = None
    input_tokens: int = 0
    output_tokens: int = 0
    provider: str = ""
    model: str = ""
    fallback_used: bool = False
    prompt_version: str = ""
