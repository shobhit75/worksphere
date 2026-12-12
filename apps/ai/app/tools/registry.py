"""Tool registry: explicit allow-list, per-role scopes, strict argument and output validation.

No tool can take a URL, SQL, shell command or free-form API call. Read tools return validated
data; write tools (propose_*) return a *draft* that a human must approve before anything runs.
"""
from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from typing import Any, Awaitable, Callable

from pydantic import BaseModel, TypeAdapter, ValidationError

from .. import guard, metrics
from ..redaction import normalise_text
from ..security import Principal


class ToolError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


@dataclass
class ProposalDraft:
    summary: str
    args: dict[str, Any]
    previous_state: dict[str, Any] | None = None


@dataclass
class ToolContext:
    principal: Principal
    store: Any          # TaskStore
    vectors: Any        # VectorStore
    embedder: Any
    settings: Any


@dataclass
class ToolSpec:
    name: str
    description: str
    args_model: type[BaseModel]
    result_type: Any                     # pydantic type for reads; None for proposals
    read_only: bool
    scope: str
    handler: Callable[[ToolContext, BaseModel], Awaitable[Any]]
    timeout_s: float = 5.0

    def public(self) -> dict:
        return {
            "name": self.name, "description": self.description, "read_only": self.read_only,
            "required_scope": self.scope, "timeout_s": self.timeout_s,
            "input_schema": self.args_model.model_json_schema(),
        }


@dataclass
class ToolOutcome:
    ok: bool
    tool: str
    data: Any = None
    draft: ProposalDraft | None = None
    error: str | None = None


def _clean(value: Any) -> Any:
    """Normalise strings in tool output and neutralise instruction-like text (indirect injection)."""
    if isinstance(value, str):
        text, _ = guard.neutralise_untrusted(normalise_text(value))
        return text
    if isinstance(value, list):
        return [_clean(v) for v in value]
    if isinstance(value, dict):
        return {k: _clean(v) for k, v in value.items()}
    return value


class ToolRegistry:
    def __init__(self, specs: list[ToolSpec]):
        self._specs = {s.name: s for s in specs}

    def names(self) -> list[str]:
        return sorted(self._specs)

    def get(self, name: str) -> ToolSpec | None:
        return self._specs.get(name)

    def allowed_for(self, principal: Principal) -> list[ToolSpec]:
        return [s for s in self._specs.values() if principal.has(s.scope)]

    async def call(self, ctx: ToolContext, name: str, raw_args: Any, *, max_chars: int) -> ToolOutcome:
        outcome = await self._call(ctx, name, raw_args, max_chars)
        metrics.TOOL_CALLS.labels(name if name in self._specs else "unknown", "ok" if outcome.ok else outcome.error or "error").inc()
        return outcome

    async def _call(self, ctx: ToolContext, name: str, raw_args: Any, max_chars: int) -> ToolOutcome:
        spec = self._specs.get(name)
        if spec is None:                                     # 1. allow-list
            return ToolOutcome(False, name, error="unknown_tool")
        if not ctx.principal.has(spec.scope):                # 2. per-step permission
            return ToolOutcome(False, name, error="forbidden")
        try:                                                 # 3. strict argument validation
            args = spec.args_model.model_validate(raw_args if isinstance(raw_args, dict) else {})
        except ValidationError:
            return ToolOutcome(False, name, error="invalid_args")
        try:                                                 # 4. bounded execution
            result = await asyncio.wait_for(spec.handler(ctx, args), timeout=min(spec.timeout_s, ctx.settings.tool_timeout_s))
        except asyncio.TimeoutError:
            return ToolOutcome(False, name, error="timeout")
        except ToolError as exc:
            return ToolOutcome(False, name, error=exc.code)
        except Exception:  # noqa: BLE001 - never leak internals to the model
            return ToolOutcome(False, name, error="tool_failed")
        if spec.read_only:                                   # 5. validate output before the model sees it
            try:
                validated = TypeAdapter(spec.result_type).validate_python(result)
                data = _clean(TypeAdapter(spec.result_type).dump_python(validated, mode="json"))
            except ValidationError:
                return ToolOutcome(False, name, error="invalid_output")
            if len(json.dumps(data)) > max_chars:
                return ToolOutcome(False, name, error="output_too_large")
            return ToolOutcome(True, name, data=data)
        if not isinstance(result, ProposalDraft):
            return ToolOutcome(False, name, error="invalid_output")
        result.summary = _clean(result.summary)
        return ToolOutcome(True, name, draft=result)
