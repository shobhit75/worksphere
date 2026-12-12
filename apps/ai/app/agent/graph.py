"""Explicit agent workflow as a state graph (LangGraph-style, dependency-free).

            +--------+  tool(read)   +----------+
  start --> | decide | ------------> | run_read | --+
            +--------+ <-------------+----------+   |
              |  |  \\  tool(propose_*)  +-------------+   |
              |  |   +----------------> | stage_write | --+--> back to decide
              |  |                      +-------------+
              |  | finish + proposals   +----------------+  resume(outcomes)  +----------+
              |  +--------------------> | await_approval | -----------------> | finalize | --> done
              |   finish, no proposals  +----------------+                    +----------+
              +----------------------------------------------------------------> done (completed)
   any node --> done (escalated)   on: step budget, repeated call, disallowed tool, bad output, tool failures

Guarantees: bounded iteration (steps, writes, total transitions), a checkpoint after every node,
no write ever executes inside this graph (writes are proposals), and the run stops at
`await_approval` until a person decides.
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
import secrets
import uuid
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, ValidationError

from .. import guard, metrics
from ..logging_setup import log
from ..redaction import minimise_for_model
from ..providers.base import ChatMessage, CompletionRequest, ProviderUnavailable
from ..schemas import AgentRunResponse, Meta, Observation, Proposal, ProposalOutcome, Usage
from ..security import Principal
from ..tools.registry import ToolContext
from .checkpoint import ThreadOwnershipError
from .state import AgentState, ObsRecord, PendingCall

logger = logging.getLogger("ai.agent")

ESCALATION_TEXT = {
    "step_budget_exceeded": "I reached my step limit before finishing.",
    "repeated_tool_call": "I started repeating the same action, so I stopped.",
    "tool_not_allowed": "I tried to use a tool that isn't permitted for you, so I stopped.",
    "invalid_model_output": "I couldn't produce a valid next step.",
    "tool_failures": "Several tool calls failed in a row.",
    "write_budget_exceeded": "I proposed more changes than allowed in one run.",
    "model_unavailable": "The AI model is unavailable right now.",
    "agent_disabled": "The agent is currently disabled.",
    "input_blocked": "That request looks like an attempt to change my rules, so I did not act on it.",
}


class Decision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["tool", "finish"]
    tool: str | None = None
    args: dict[str, Any] | None = None
    message: str | None = None


def canonical(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def idempotency_key(org: str, thread_id: str, tool: str, args: dict) -> str:
    """Same run + same tool + same arguments => same key, so retries never create a second proposal."""
    return hashlib.sha256(f"{org}|{thread_id}|{tool}|{canonical(args)}".encode()).hexdigest()


def _shrink(data: Any, cap: int = 1200) -> str:
    def trim(v: Any) -> Any:
        if isinstance(v, str):
            return v[:120]
        if isinstance(v, list):
            return [trim(x) for x in v[:8]]
        if isinstance(v, dict):
            return {k: trim(x) for k, x in v.items()}
        return v
    out = json.dumps(trim(data), separators=(",", ":"))
    return out if len(out) <= cap else json.dumps({"truncated": True})


class AgentRunner:
    def __init__(self, container):
        self.c = container

    # ------------------------------------------------------------------ public API
    async def start(self, p: Principal, goal: str, thread_id: str | None) -> AgentState:
        s = self.c.settings
        tid = thread_id or uuid.uuid4().hex
        existing = await self.c.checkpoints.load(tid, p.organisation_id)
        if existing:
            if existing.user_id != p.user_id:
                raise ThreadOwnershipError()
            return existing  # idempotent replay: same thread id returns the existing run, no re-execution
        state = AgentState(thread_id=tid, organisation_id=p.organisation_id, user_id=p.user_id, role=p.role,
                           correlation_id=p.correlation_id, goal=goal)
        if not s.agent_enabled:
            return await self._escalate(state, "agent_disabled", save=True)
        if guard.scan(goal).severity == "high":
            metrics.GUARD_EVENTS.labels("input_blocked").inc()
            return await self._escalate(state, "input_blocked", save=True)
        state.goal = minimise_for_model(goal, pii=s.redact_pii)
        return await self._run(state, p)

    async def resume(self, p: Principal, thread_id: str, outcomes: list[ProposalOutcome]) -> AgentState:
        state = await self.c.checkpoints.load(thread_id, p.organisation_id)
        if state is None or state.user_id != p.user_id:
            raise KeyError(thread_id)
        if state.status != "awaiting_approval":
            return state  # already finished: resuming twice is a no-op (idempotent)
        known = {pr.idempotency_key for pr in state.proposals}
        if any(o.idempotency_key not in known for o in outcomes):
            raise ValueError("unknown_proposal")
        state.outcomes = outcomes
        state.node = "finalize"
        state.status = "running"
        return await self._run(state, p)

    async def get(self, p: Principal, thread_id: str) -> AgentState | None:
        s = await self.c.checkpoints.load(thread_id, p.organisation_id)
        return s if s and s.user_id == p.user_id else None

    # ------------------------------------------------------------------ engine
    async def _run(self, state: AgentState, p: Principal) -> AgentState:
        s = self.c.settings
        hard_limit = s.agent_max_steps * 3 + s.agent_max_writes + 4
        handlers = {"decide": self._decide, "run_read": self._run_tool, "stage_write": self._run_tool,
                    "await_approval": self._await, "finalize": self._finalize}
        while state.status == "running":
            if state.transitions >= hard_limit:
                state = await self._escalate(state, "step_budget_exceeded")
                break
            state.transitions += 1
            state = await handlers[state.node](state, p)
            await self.c.checkpoints.save(state)
            log(logger, logging.INFO, "agent_node", thread=state.thread_id, node=state.node, status=state.status, iteration=state.iteration)
        metrics.AGENT_RUNS.labels(state.status).inc()
        return state

    async def _escalate(self, state: AgentState, reason: str, save: bool = False) -> AgentState:
        state.status = "escalated"
        state.node = "done"
        state.reason = reason
        state.message = f"{ESCALATION_TEXT.get(reason, 'I could not complete this safely.')} A person should review or take over."
        if save:
            await self.c.checkpoints.save(state)
        return state

    # ------------------------------------------------------------------ nodes
    async def _decide(self, state: AgentState, p: Principal) -> AgentState:
        s = self.c.settings
        if state.iteration >= s.agent_max_steps:
            return await self._escalate(state, "step_budget_exceeded")
        prompt = self.c.prompts.get("agent_decide")
        state.prompt_version = prompt.version
        tools_desc = "\n".join(
            f"- {t.name}: {t.description} args={json.dumps(t.args_model.model_json_schema().get('properties', {}), separators=(',', ':'))}"
            for t in self.c.tools.allowed_for(p)
        )
        obs = "\n".join(f"[step {o.step}] tool={o.tool} ok={'true' if o.ok else 'false'} result={o.result_json or json.dumps(o.summary)}" for o in state.observations) or "(none yet)"
        system, user = prompt.render(tools=tools_desc, goal=state.goal, boundary=secrets.token_hex(6), observations=obs)
        creq = CompletionRequest(messages=[ChatMessage("system", system), ChatMessage("user", user)], purpose="decide",
                                 max_tokens=prompt.max_tokens, temperature=prompt.temperature, json_mode=True)
        try:
            async with self.c.executor:
                completion = await self.c.chain.complete(creq)
        except ProviderUnavailable:
            metrics.FALLBACKS.labels("agent_model_unavailable").inc()
            return await self._escalate(state, "model_unavailable")
        state.input_tokens += completion.usage.input_tokens
        state.output_tokens += completion.usage.output_tokens
        state.provider, state.model, state.fallback_used = completion.provider, completion.model, completion.fallback_used

        try:
            raw = completion.text.strip()
            raw = re.sub(r"^```(?:json)?|```$", "", raw, flags=re.M).strip()
            decision = Decision.model_validate_json(raw)
        except (ValidationError, ValueError):
            state.invalid_decisions += 1
            metrics.GUARD_EVENTS.labels("invalid_agent_output").inc()
            if state.invalid_decisions > 1:
                return await self._escalate(state, "invalid_model_output")
            return state  # one bounded re-ask

        state.iteration += 1
        if decision.action == "finish":
            state.message = (decision.message or "Done.")[:500]
            if state.proposals:
                state.node, state.status = "await_approval", "running"
            else:
                state.node, state.status = "done", "completed"
            return state

        tool = decision.tool or ""
        spec = self.c.tools.get(tool)
        if spec is None or not p.has(spec.scope):
            metrics.GUARD_EVENTS.labels("tool_not_allowed").inc()
            log(logger, logging.WARNING, "tool_not_allowed", tool=tool[:40])
            return await self._escalate(state, "tool_not_allowed")
        args = decision.args or {}
        signature = hashlib.sha256(f"{tool}|{canonical(args)}".encode()).hexdigest()
        if signature in state.seen_calls:
            return await self._escalate(state, "repeated_tool_call")
        state.seen_calls.append(signature)
        if not spec.read_only and len(state.proposals) >= s.agent_max_writes:
            return await self._escalate(state, "write_budget_exceeded")
        state.pending = PendingCall(tool=tool, args=args)
        state.node = "run_read" if spec.read_only else "stage_write"
        return state

    async def _run_tool(self, state: AgentState, p: Principal) -> AgentState:
        s = self.c.settings
        call = state.pending
        assert call is not None
        ctx = ToolContext(principal=p, store=self.c.tasks, vectors=self.c.store, embedder=self.c.embedder, settings=s)
        outcome = await self.c.tools.call(ctx, call.tool, call.args, max_chars=s.tool_max_result_chars)
        step = len(state.observations) + 1
        state.pending = None
        state.node = "decide"
        if not outcome.ok:
            state.consecutive_failures += 1
            state.observations.append(ObsRecord(step=step, tool=call.tool, ok=False, summary=f"failed: {outcome.error}",
                                                result_json=json.dumps({"error": outcome.error})))
            if state.consecutive_failures >= 3:
                return await self._escalate(state, "tool_failures")
            return state
        state.consecutive_failures = 0
        if outcome.draft is not None:
            d = outcome.draft
            args = {**call.args, **d.args}
            state.proposals.append(Proposal(tool=call.tool, args=args, summary=d.summary, previous_state=d.previous_state,
                                            idempotency_key=idempotency_key(state.organisation_id, state.thread_id, call.tool, args)))
            state.observations.append(ObsRecord(step=step, tool=call.tool, ok=True, summary=f"proposed: {d.summary}",
                                                result_json=json.dumps({"status": "pending_approval"})))
        else:
            summary = f"returned {len(outcome.data)} item(s)" if isinstance(outcome.data, list) else "returned data"
            state.observations.append(ObsRecord(step=step, tool=call.tool, ok=True, summary=summary, result_json=_shrink(outcome.data)))
        return state

    async def _await(self, state: AgentState, p: Principal) -> AgentState:
        """Interrupt: persist and wait for a human. Resumed via resume()."""
        state.status = "awaiting_approval"
        return state

    async def _finalize(self, state: AgentState, p: Principal) -> AgentState:
        done = [o for o in state.outcomes if o.status in ("executed", "compensated")]
        failed = [o for o in state.outcomes if o.status == "failed"]
        rejected = [o for o in state.outcomes if o.status == "rejected"]
        parts = []
        if done:
            parts.append(f"{len(done)} change(s) applied after approval")
        if rejected:
            parts.append(f"{len(rejected)} rejected")
        if failed:
            parts.append(f"{len(failed)} failed")
            state.reason = "partial_failure"
        state.message = "; ".join(parts) + "." if parts else "No changes were made."
        state.status, state.node = "completed", "done"
        return state


def to_response(state: AgentState, settings, started_ms: int) -> AgentRunResponse:
    cost = round(state.input_tokens / 1000 * settings.price_in_per_1k + state.output_tokens / 1000 * settings.price_out_per_1k, 6)
    return AgentRunResponse(
        thread_id=state.thread_id, status=state.status, node=state.node, steps=state.iteration,
        observations=[Observation(step=o.step, tool=o.tool, ok=o.ok, summary=o.summary) for o in state.observations],
        proposals=state.proposals, message=state.message, reason=state.reason,
        usage=Usage(input_tokens=state.input_tokens, output_tokens=state.output_tokens, estimated_cost_usd=cost),
        meta=Meta(correlation_id=state.correlation_id, provider=state.provider or "n/a", model=state.model or "n/a",
                  prompt_id="agent_decide", prompt_version=state.prompt_version or "n/a", latency_ms=started_ms,
                  fallback_used=state.fallback_used),
    )
