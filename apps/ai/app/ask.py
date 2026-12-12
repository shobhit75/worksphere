"""Grounded Q&A: guard -> embed -> authorised retrieval -> untrusted-data prompt -> stream ->
sanitise + verify citations. Yields SSE-ready event dicts. No tools are available in this flow."""
from __future__ import annotations

import asyncio
import html
import logging
import re
import secrets
import time
from typing import AsyncIterator

from . import guard, metrics
from .logging_setup import log
from .providers.base import ChatMessage, CompletionRequest, MidStreamFailure, ProviderError, ProviderUnavailable, TokenUsage
from .providers.mock import REFUSAL
from .redaction import minimise_for_model, sanitise_output
from .retrieval.base import RetrievedChunk
from .schemas import AskRequest, AskResponse, Citation, Meta, Usage
from .security import Principal

logger = logging.getLogger("ai.ask")

MAX_OUTPUT_CHARS = 4000
BLOCKED_MESSAGE = "I can't help with that request. I can only answer questions about project records you have access to."
UNGROUNDED_NOTICE = "This answer could not be tied to a source record, so treat it as unverified."
DEGRADED_NOTICE = "The AI model is temporarily unavailable. Showing the most relevant records without a generated answer."
SEARCH_DOWN_NOTICE = "Search is temporarily unavailable, so I can't answer from your project records right now."

_REF = re.compile(r"\[S(\d+)\]")


def finalize_answer(raw: str, citations: dict[str, Citation]) -> tuple[str, list[Citation], bool, float, str]:
    """Pure post-processing. Returns (answer, used_citations, grounded, confidence, status)."""
    text = sanitise_output(raw)[:MAX_OUTPUT_CHARS]
    if text.strip() == REFUSAL:
        return REFUSAL, [], False, 0.0, "no_evidence"

    # Drop citations the model invented: only labels we actually supplied may remain.
    text = _REF.sub(lambda m: m.group(0) if f"S{m.group(1)}" in citations else "", text)
    text = re.sub(r"\s{2,}", " ", text).strip()
    used_refs = []
    for m in _REF.finditer(text):
        label = f"S{m.group(1)}"
        if label not in used_refs:
            used_refs.append(label)
    used = [citations[r] for r in used_refs]
    sentences = [s for s in re.split(r"(?<=[.!?])\s+", text) if s.strip()]
    cited_sentences = sum(1 for s in sentences if _REF.search(s))
    coverage = cited_sentences / len(sentences) if sentences else 0.0
    grounded = bool(used)
    if not grounded:
        return text, [], False, min(0.2, 0.0), "ok"
    avg = sum(c.score for c in used) / len(used)
    confidence = round(max(0.0, min(1.0, 0.6 * avg + 0.4 * coverage)), 3)
    return text, used, True, confidence, "ok"


def _build_context(chunks: list[RetrievedChunk], max_chars: int, pii: bool) -> tuple[str, dict[str, Citation], int]:
    parts: list[str] = []
    cites: dict[str, Citation] = {}
    flagged = 0
    used = 0
    for chunk in chunks:
        clean, bad = guard.neutralise_untrusted(minimise_for_model(chunk.content, pii=pii))
        title, title_bad = guard.neutralise_untrusted(minimise_for_model(chunk.title, pii=pii))
        flagged += int(bad or title_bad)
        if used + len(clean) > max_chars and parts:
            break
        label = f"S{len(parts) + 1}"
        used += len(clean)
        parts.append(f'<source id="{label}" type="{html.escape(chunk.source_type)}" title="{html.escape(title, quote=True)}">{html.escape(clean)}</source>')
        cites[label] = Citation(
            ref=label, document_id=chunk.document_id, chunk_id=chunk.chunk_id, source_type=chunk.source_type,
            source_ref=chunk.source_ref, title=title[:200], snippet=clean[:240], score=round(chunk.score, 4),
        )
    return "\n".join(parts), cites, flagged


def _degraded_from_chunks(chunks: list[RetrievedChunk], cites: dict[str, Citation]) -> tuple[str, list[Citation], float]:
    lines, used = [], []
    for label, c in list(cites.items())[:3]:
        lines.append(f"{c.title}: {c.snippet[:160]} [{label}]")
        used.append(c)
    conf = round(0.5 * (sum(c.score for c in used) / len(used)), 3) if used else 0.0
    return "\n".join(lines), used, conf


def _usage(settings, u: TokenUsage) -> Usage:
    cost = round(u.input_tokens / 1000 * settings.price_in_per_1k + u.output_tokens / 1000 * settings.price_out_per_1k, 6)
    return Usage(input_tokens=u.input_tokens, output_tokens=u.output_tokens, estimated_cost_usd=cost)


async def ask_events(c, p: Principal, req: AskRequest) -> AsyncIterator[dict]:
    s = c.settings
    started = time.monotonic()
    prompt = c.prompts.get("ask")
    provider, model, fallback = c.chain.primary.name, c.chain.primary.model, False
    meta = dict(correlation_id=p.correlation_id, prompt_id=prompt.id, prompt_version=prompt.version, embedding_version=c.embedder.version)

    def response(**kw) -> dict:
        m = Meta(provider=provider, model=model, fallback_used=fallback, latency_ms=int((time.monotonic() - started) * 1000), **meta, **kw.pop("meta", {}))
        body = AskResponse(meta=m, **kw)
        metrics.REQUESTS.labels("ask", body.status).inc()
        metrics.REQUEST_LATENCY.labels("ask").observe(time.monotonic() - started)
        log(logger, logging.INFO, "ask_done", status=body.status, grounded=body.grounded, retrieved=m.retrieved_chunks,
            latency_ms=m.latency_ms, input_tokens=body.usage.input_tokens, output_tokens=body.usage.output_tokens, provider=provider)
        return {"event": "final", "data": body.model_dump()}

    try:
        # ---- 1. input guard --------------------------------------------------------------
        finding = guard.scan(req.question)
        if finding.severity == "high":
            metrics.GUARD_EVENTS.labels("input_blocked").inc()
            log(logger, logging.WARNING, "input_blocked", severity=finding.severity, pattern=finding.pattern)
            yield response(answer=BLOCKED_MESSAGE, citations=[], grounded=False, confidence=0.0, status="blocked", usage=Usage())
            return
        if finding.severity == "medium":
            metrics.GUARD_EVENTS.labels("input_suspicious").inc()
        question = minimise_for_model(req.question, pii=s.redact_pii)

        # ---- 2. embed + retrieve (tenant and role come ONLY from the verified token) ------
        yield {"event": "status", "data": {"stage": "retrieving"}}
        chunks: list[RetrievedChunk] = []
        try:
            if not s.retrieval_enabled:
                raise ProviderError("retrieval_disabled")
            vec = (await c.embedder.embed([question]))[0]
            chunks = await c.store.search(
                organisation_id=p.organisation_id, role=p.role, vector=vec, k=s.top_k, min_score=s.min_score,
                project_id=str(req.project_id) if req.project_id else None, embedding_version=c.embedder.version,
            )
        except Exception as exc:  # noqa: BLE001 - any retrieval failure degrades, never 500s
            metrics.FALLBACKS.labels("retrieval_unavailable").inc()
            log(logger, logging.ERROR, "retrieval_failed", error=type(exc).__name__)
            yield response(answer=SEARCH_DOWN_NOTICE, citations=[], grounded=False, confidence=0.0, degraded=True, status="degraded",
                           notice=SEARCH_DOWN_NOTICE, usage=Usage())
            return
        metrics.RETRIEVAL_HITS.observe(len(chunks))
        if chunks:
            metrics.RETRIEVAL_TOP_SCORE.observe(chunks[0].score)

        if not chunks:
            metrics.NO_EVIDENCE.inc()
            yield response(answer=REFUSAL, citations=[], grounded=False, confidence=0.0, status="no_evidence", usage=Usage())
            return

        context, cites, flagged = _build_context(chunks, s.max_context_chars, s.redact_pii)
        if flagged:
            metrics.GUARD_EVENTS.labels("indirect_injection").inc(flagged)
            log(logger, logging.WARNING, "indirect_injection_neutralised", chunks=flagged)
        meta_extra = {"retrieved_chunks": len(chunks), "flagged_chunks": flagged}

        # ---- 3. prompt (versioned template; all dynamic text is data) ----------------------
        history = "\n".join(
            f"{t.role}: {html.escape(minimise_for_model(t.content, pii=s.redact_pii))}"
            for t in req.history[-4:] if guard.scan(t.content).severity != "high"
        ) or "(none)"
        system, user = prompt.render(boundary=secrets.token_hex(6), context=context, history=history, question=question)
        creq = CompletionRequest(
            messages=[ChatMessage("system", system), ChatMessage("user", user)], purpose="answer",
            max_tokens=min(prompt.max_tokens, s.max_output_tokens), temperature=prompt.temperature,
        )

        # ---- 4. stream, bounded concurrency ------------------------------------------------
        yield {"event": "status", "data": {"stage": "generating"}}
        text, usage = "", TokenUsage()
        async with c.executor:
            metrics.INFLIGHT.set(c.executor.inflight)
            try:
                async for ev in c.chain.stream(creq):
                    if ev.provider:
                        provider, model, fallback = ev.provider, ev.model or model, ev.fallback
                        if fallback:
                            metrics.FALLBACKS.labels("provider_fallback").inc()
                        continue
                    if ev.usage:
                        usage = ev.usage
                        continue
                    text += ev.text
                    yield {"event": "token", "data": {"text": ev.text}}
                    if len(text) > MAX_OUTPUT_CHARS:
                        break
            except (ProviderUnavailable, MidStreamFailure) as exc:
                metrics.FALLBACKS.labels("extractive_answer").inc()
                log(logger, logging.ERROR, "provider_unavailable", detail=type(exc).__name__)
                body, used, conf = _degraded_from_chunks(chunks, cites)
                yield response(answer=body, citations=used, grounded=bool(used), confidence=conf, degraded=True, status="degraded",
                               notice=DEGRADED_NOTICE, usage=Usage(), meta=meta_extra)
                return
            finally:
                metrics.INFLIGHT.set(c.executor.inflight - 1)

        # ---- 5. verify + sanitise ------------------------------------------------------------
        answer, used, grounded, conf, status = finalize_answer(text, cites)
        u = _usage(s, usage)
        metrics.TOKENS.labels("input").inc(u.input_tokens)
        metrics.TOKENS.labels("output").inc(u.output_tokens)
        metrics.COST.inc(u.estimated_cost_usd)
        kw = {"notice": UNGROUNDED_NOTICE} if (status == "ok" and not grounded) else {}
        yield response(answer=answer, citations=used, grounded=grounded, confidence=conf, status=status, usage=u, meta=meta_extra, **kw)

    except asyncio.CancelledError:
        metrics.REQUESTS.labels("ask", "cancelled").inc()
        log(logger, logging.INFO, "ask_cancelled")
        raise
