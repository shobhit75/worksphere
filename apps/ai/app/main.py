"""FastAPI AI service: grounded Q&A, agent runs, indexing, tools/MCP. Separately deployable."""
from __future__ import annotations

import json
import logging
import time
import uuid
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse

from . import mcp, metrics
from .agent.checkpoint import ThreadOwnershipError
from .agent.graph import AgentRunner, to_response
from .ask import ask_events
from .config import Settings
from .container import Container, build_container
from .logging_setup import correlation_id_var, log, setup_logging
from .resilience import Overloaded, RateLimited
from .schemas import AgentRunRequest, AgentRunResponse, AskRequest, AskResponse, IndexReport, IndexSourceRequest, ResumeRequest
from .security import Principal, principal_dependency

logger = logging.getLogger("ai.http")


def get_container(request: Request) -> Container:
    return request.app.state.container


def current_principal(principal: Principal = Depends(principal_dependency)) -> Principal:
    correlation_id_var.set(principal.correlation_id)  # same id as the API gateway's request id
    return principal


def create_app(settings: Settings | None = None, **overrides: Any) -> FastAPI:
    settings = settings or Settings.from_env()
    setup_logging()
    container = build_container(settings, **overrides)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        await container.start()
        yield
        await container.close()

    app = FastAPI(
        title="WorkSphere AI Service", version="1.0.0", lifespan=lifespan,
        description=("Internal service behind the WorkSphere API gateway. Authentication is a short-lived service token "
                     "(`Authorization: Bearer`) minted by the gateway after it has authenticated the user, applied RBAC and "
                     "rate limits. Tenant and role come only from that token. Generated output is never verified fact."),
    )
    app.state.container = container

    @app.middleware("http")
    async def correlation(request: Request, call_next):
        cid = request.headers.get("x-correlation-id") or request.headers.get("x-request-id") or uuid.uuid4().hex
        correlation_id_var.set(cid[:64])
        started = time.monotonic()
        response = await call_next(request)
        response.headers["x-correlation-id"] = cid[:64]
        response.headers["cache-control"] = "no-store"
        response.headers["x-content-type-options"] = "nosniff"
        log(logger, logging.INFO, "http", method=request.method, path=request.url.path, status=response.status_code,
            ms=int((time.monotonic() - started) * 1000))
        return response

    def err(status: int, code: str, **extra) -> JSONResponse:
        body = {"error": code, "correlation_id": correlation_id_var.get(), **extra}
        return JSONResponse(body, status_code=status, headers={"retry-after": str(extra["retry_after_s"])} if "retry_after_s" in extra else None)

    @app.exception_handler(HTTPException)
    async def http_exc(_r, exc: HTTPException):
        return err(exc.status_code, str(exc.detail))

    @app.exception_handler(RequestValidationError)
    async def validation_exc(_r, exc: RequestValidationError):
        fields = sorted({".".join(str(p) for p in e["loc"][1:]) or "body" for e in exc.errors()})
        return err(422, "validation_error", fields=fields)  # field names only: never echo input values

    @app.exception_handler(RateLimited)
    async def rate_exc(_r, exc: RateLimited):
        metrics.REQUESTS.labels("any", "rate_limited").inc()
        return err(429, "rate_limited", retry_after_s=exc.retry_after_s)

    @app.exception_handler(Overloaded)
    async def overloaded_exc(_r, _exc: Overloaded):
        metrics.REQUESTS.labels("any", "overloaded").inc()
        return err(503, "overloaded", retry_after_s=2)

    @app.exception_handler(Exception)
    async def unhandled(_r, exc: Exception):
        log(logger, logging.ERROR, "unhandled", error=type(exc).__name__)
        return err(500, "internal_error")

    # ------------------------------------------------------------------ ops
    @app.get("/healthz", tags=["ops"])
    async def healthz():
        return {"ok": True}

    @app.get("/readyz", tags=["ops"])
    async def readyz(c: Container = Depends(get_container)):
        deps: dict[str, Any] = {}
        try:
            c.prompts.get("ask")
            c.prompts.get("agent_decide")
            deps["prompts"] = "ok"
        except Exception:  # noqa: BLE001
            return JSONResponse({"ok": False, "dependencies": {"prompts": "invalid"}}, status_code=503)
        vector_ok = await c.store.ping()
        deps["vector_store"] = "ok" if vector_ok else "down"
        deps["models"] = c.chain.status()
        degraded = (not vector_ok) or any(v != "closed" for v in deps["models"].values())
        # Ready = able to serve requests, including degraded ones. Degradation is reported, not fatal.
        return {"ok": True, "degraded": degraded, "dependencies": deps, "embedding_version": c.embedder.version}

    @app.get("/metrics", tags=["ops"])
    async def metrics_endpoint():
        return Response(metrics.render(), media_type="text/plain; version=0.0.4")

    # ------------------------------------------------------------------ Q&A
    @app.post("/v1/ask", tags=["assistant"], response_model=AskResponse,
              responses={200: {"content": {"text/event-stream": {}}, "description": "JSON when stream=false; SSE events (status, token, final, error) when stream=true"}})
    async def ask(req: AskRequest, p: Principal = Depends(current_principal), c: Container = Depends(get_container)):
        c.limiter.check(p.user_id)
        if not req.stream:
            final = None
            async for ev in ask_events(c, p, req):
                if ev["event"] == "final":
                    final = ev["data"]
            return JSONResponse(final)
        return StreamingResponse(_sse(ask_events(c, p, req)), media_type="text/event-stream",
                                 headers={"cache-control": "no-store", "x-accel-buffering": "no"})

    # ------------------------------------------------------------------ agent
    @app.post("/v1/agent/runs", tags=["agent"], response_model=AgentRunResponse)
    async def agent_start(req: AgentRunRequest, p: Principal = Depends(current_principal), c: Container = Depends(get_container)):
        c.limiter.check(p.user_id)
        started = time.monotonic()
        try:
            state = await AgentRunner(c).start(p, req.goal, req.thread_id)
        except ThreadOwnershipError:
            raise HTTPException(409, "thread_conflict")
        return to_response(state, c.settings, int((time.monotonic() - started) * 1000))

    @app.get("/v1/agent/runs/{thread_id}", tags=["agent"], response_model=AgentRunResponse)
    async def agent_get(thread_id: str, p: Principal = Depends(current_principal), c: Container = Depends(get_container)):
        state = await AgentRunner(c).get(p, thread_id)
        if state is None:
            raise HTTPException(404, "not_found")
        return to_response(state, c.settings, 0)

    @app.post("/v1/agent/runs/{thread_id}/resume", tags=["agent"], response_model=AgentRunResponse)
    async def agent_resume(thread_id: str, req: ResumeRequest, p: Principal = Depends(current_principal), c: Container = Depends(get_container)):
        started = time.monotonic()
        try:
            state = await AgentRunner(c).resume(p, thread_id, req.outcomes)
        except KeyError:
            raise HTTPException(404, "not_found")
        except ValueError:
            raise HTTPException(422, "unknown_proposal")
        return to_response(state, c.settings, int((time.monotonic() - started) * 1000))

    # ------------------------------------------------------------------ indexing
    def _pipeline(c: Container):
        if c.pool is None:
            raise HTTPException(409, "indexing_requires_pgvector")
        from pipeline.run import Pipeline
        from pipeline.sources import PgSource

        return Pipeline(c.store, c.embedder, redact=True), PgSource(c.pool)

    @app.post("/v1/index/source", tags=["indexing"], response_model=IndexReport)
    async def index_source(req: IndexSourceRequest, p: Principal = Depends(current_principal), c: Container = Depends(get_container)):
        pipe, src = _pipeline(c)
        return await pipe.sync_one(p.organisation_id, req.source_type, str(req.source_id), src)

    @app.post("/v1/index/sync", tags=["indexing"], response_model=IndexReport)
    async def index_sync(p: Principal = Depends(current_principal), c: Container = Depends(get_container)):
        if p.role not in {"organisation_owner", "project_manager"}:
            raise HTTPException(403, "forbidden")
        pipe, src = _pipeline(c)
        return await pipe.sync_org(p.organisation_id, src)

    # ------------------------------------------------------------------ tools / MCP
    @app.get("/v1/tools", tags=["tools"])
    async def list_tools(p: Principal = Depends(current_principal), c: Container = Depends(get_container)):
        return {"tools": [t.public() for t in c.tools.allowed_for(p)]}

    @app.post("/mcp", tags=["tools"], summary="MCP-compatible JSON-RPC endpoint (tools/list, tools/call)")
    async def mcp_endpoint(request: Request, p: Principal = Depends(current_principal), c: Container = Depends(get_container)):
        c.limiter.check(p.user_id)
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse(mcp._err(None, -32700, "Parse error"))
        result = await mcp.handle(c, p, body)
        return Response(status_code=202) if result is None else JSONResponse(result)

    return app


async def _sse(events: AsyncIterator[dict]) -> AsyncIterator[str]:
    try:
        async for ev in events:
            yield f"event: {ev['event']}\ndata: {json.dumps(ev['data'], default=str)}\n\n"
    except Overloaded:
        yield f"event: error\ndata: {json.dumps({'error': 'overloaded', 'retry_after_s': 2})}\n\n"
    except Exception as exc:  # noqa: BLE001 - after the 200 is sent, errors must travel as events
        if type(exc).__name__ == "CancelledError":
            raise
        log(logger, logging.ERROR, "stream_failed", error=type(exc).__name__)
        yield f"event: error\ndata: {json.dumps({'error': 'internal_error', 'correlation_id': correlation_id_var.get()})}\n\n"


def app_factory() -> FastAPI:  # uvicorn --factory app.main:app_factory
    return create_app()
