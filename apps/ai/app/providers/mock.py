"""Deterministic mock provider for tests, CI and demos. No network, no randomness.

It behaves like a very literal, extractive model: it answers from the <source> blocks it is
given and cites them, and it plans agent steps with simple rules. Fault injection
(AI_MOCK_FAULT) lets drills reproduce outages and bad output. It is refused in production.
"""
from __future__ import annotations

import asyncio
import html
import json
import re
from typing import AsyncIterator

from ..embeddings import tokenize
from .base import ChatMessage, Completion, CompletionRequest, ProviderError, StreamEvent, TokenUsage, approx_tokens

REFUSAL = "I can't find that in the project records you have access to."
_UUID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"


class MockProvider:
    name = "mock"

    def __init__(self, model: str = "mock-extractive-1", fault: str = "none", slow_s: float = 5.0):
        self.model = model
        self.fault = fault
        self.slow_s = slow_s
        self.calls = 0

    # ---- public interface -------------------------------------------------------------
    async def complete(self, req: CompletionRequest) -> Completion:
        text = await self._generate(req)
        return Completion(text=text, usage=self._usage(req, text), provider=self.name, model=self.model)

    async def stream(self, req: CompletionRequest) -> AsyncIterator[StreamEvent]:
        text = await self._generate(req)
        for word in re.findall(r"\S+\s*", text):
            yield StreamEvent(text=word)
            await asyncio.sleep(0)
        yield StreamEvent(usage=self._usage(req, text))

    # ---- internals --------------------------------------------------------------------
    async def _generate(self, req: CompletionRequest) -> str:
        self.calls += 1
        if self.fault == "outage":
            raise ProviderError("unavailable", retryable=True)
        if self.fault == "flaky" and self.calls % 2 == 1:
            raise ProviderError("unavailable", retryable=True)
        if self.fault == "throttled" and self.calls % 2 == 1:
            raise ProviderError("throttled", retryable=True, retry_after_s=1)
        if self.fault == "slow":
            await asyncio.sleep(self.slow_s)
        user = next((m.content for m in reversed(req.messages) if m.role == "user"), "")
        if req.purpose == "decide":
            return "not json at all" if self.fault == "garbage" else json.dumps(self._decide(user))
        answer = self._answer(user)
        if self.fault == "garbage":
            return answer + " Also see [S99]."  # fabricated citation, must be stripped by the service
        return answer

    @staticmethod
    def _usage(req: CompletionRequest, text: str) -> TokenUsage:
        return TokenUsage(sum(approx_tokens(m.content) for m in req.messages), approx_tokens(text))

    # ---- grounded answering -----------------------------------------------------------
    def _answer(self, user: str) -> str:
        sources = re.findall(r'<source id="(S\d+)"[^>]*>(.*?)</source>', user, flags=re.S)
        m = re.search(r"Question(?: \(data\))?: (.*)\Z", user, flags=re.S)
        question = (m.group(1) if m else "").strip()
        qtokens = set(tokenize(question))
        if not sources or not qtokens:
            return REFUSAL
        scored: list[tuple[float, str, str]] = []
        for label, body in sources:
            for sentence in re.split(r"(?<=[.!?])\s+|\n", html.unescape(body)):
                stoks = set(tokenize(sentence))
                overlap = len(qtokens & stoks)
                if overlap:
                    scored.append((overlap / (len(qtokens) ** 0.5), sentence.strip(), label))
        if not scored:
            return REFUSAL
        scored.sort(key=lambda t: -t[0])
        best = scored[0][0]
        need = 0.9 if len(qtokens) >= 3 else 0.6
        if best < need:
            return REFUSAL
        picked, seen = [], set()
        for score, sentence, label in scored:
            if score >= best * 0.7 and sentence not in seen and len(picked) < 3:
                picked.append(f"{sentence.rstrip('.')} [{label}].")
                seen.add(sentence)
        return " ".join(picked)

    # ---- agent planning ---------------------------------------------------------------
    def _decide(self, user: str) -> dict:
        goal_m = re.search(r"Goal \(data\): (.*?)\n\s*\n<observations", user, flags=re.S)
        goal = (goal_m.group(1) if goal_m else "").strip()
        goal_l = goal.lower()
        obs = self._observations(user)
        called = {(o["tool"]) for o in obs if o["ok"]}

        def result(tool: str):
            for o in obs:
                if o["tool"] == tool and o["ok"]:
                    return o.get("result")
            return None

        quoted = re.search(r"[\"“'‘]([^\"”'’]{2,120})[\"”'’]", goal)
        pid = re.search(_UUID, goal)

        def project_id() -> str | None:
            if pid:
                return pid.group(0)
            projects = result("list_projects")
            if not isinstance(projects, list) or not projects:
                return None
            for p in projects:
                if str(p.get("name", "")).lower() in goal_l:
                    return p["id"]
            return projects[0]["id"] if len(projects) == 1 else None

        priority = next((p for p in ("urgent", "high", "low") if p in goal_l), "medium")

        if re.search(r"\b(create|add|new)\b.*\btask\b", goal_l):
            title = quoted.group(1) if quoted else re.sub(r"(?i).*\btask\b[: ]*(?:called|named|titled)?\s*", "", goal).split(" in ")[0].strip()
            if not pid and "list_projects" not in called:
                return {"action": "tool", "tool": "list_projects", "args": {"limit": 20}}
            proj = project_id()
            if not proj:
                return {"action": "finish", "message": "I couldn't tell which project to use. Please name the project."}
            if "propose_create_task" not in called:
                return {"action": "tool", "tool": "propose_create_task", "args": {"project_id": proj, "title": title[:200] or "Untitled", "priority": priority}}
            return {"action": "finish", "message": f"I've drafted a new task '{title[:80]}' for your approval."}

        status_m = re.search(r"\b(done|complete|completed|in progress|blocked|todo|to do)\b", goal_l)
        if re.search(r"\b(mark|set|move|update|close)\b", goal_l) and status_m:
            status = {"complete": "done", "completed": "done", "in progress": "in_progress", "to do": "todo"}.get(status_m.group(1), status_m.group(1))
            query = quoted.group(1) if quoted else re.sub(r"(?i)\b(mark|set|move|update|close|task|as|to|done|complete|completed|in progress|blocked|todo)\b", " ", goal).strip()
            if "search_tasks" not in called:
                return {"action": "tool", "tool": "search_tasks", "args": {"query": query[:200], "limit": 5}}
            found = result("search_tasks")
            if not found:
                return {"action": "finish", "message": "I couldn't find a matching task."}
            if "propose_update_task_status" not in called:
                return {"action": "tool", "tool": "propose_update_task_status", "args": {"task_id": found[0]["id"], "status": status}}
            return {"action": "finish", "message": f"I've drafted the status change to '{status}' for your approval."}

        if re.search(r"\b(summar|overdue|how many|progress|status of|health)\w*", goal_l):
            if "list_projects" not in called and not pid:
                return {"action": "tool", "tool": "list_projects", "args": {"limit": 20}}
            proj = project_id()
            if not proj:
                return {"action": "finish", "message": "Please tell me which project you mean."}
            if "get_project_summary" not in called:
                return {"action": "tool", "tool": "get_project_summary", "args": {"project_id": proj}}
            s = result("get_project_summary") or {}
            return {"action": "finish", "message": f"Project has {s.get('total', 0)} tasks: {s.get('by_status', {})}; {s.get('overdue', 0)} overdue."}

        return {"action": "finish", "message": "I can't do that with the tools available to you."}

    @staticmethod
    def _observations(user: str) -> list[dict]:
        block = re.search(r"<observations[^>]*>(.*?)</observations>", user, flags=re.S)
        out: list[dict] = []
        for line in (block.group(1) if block else "").splitlines():
            m = re.match(r"\[step \d+\] tool=(\w+) ok=(true|false) result=(.*)$", line.strip())
            if m:
                try:
                    res = json.loads(m.group(3))
                except json.JSONDecodeError:
                    res = None
                out.append({"tool": m.group(1), "ok": m.group(2) == "true", "result": res})
        return out
