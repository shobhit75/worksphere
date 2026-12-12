# WorkSphere AI: assistant and agent

A grounded, tenant-isolated assistant (ask questions about your tasks, projects and documents) and a bounded agent that can **propose** changes, which a person must approve. AI is an add-on: with it off or down, every core workflow keeps working.

| Doc | What it covers |
|---|---|
| [api.md](api.md) | Gateway and service endpoints, SSE events, error model, tool schemas, MCP |
| [security.md](security.md) | Threat model, controls, which test proves each one |
| [data-model.md](data-model.md) | Tables, retention, vector isolation |
| [operations.md](operations.md) | Run, configure, roll back, budgets, alerts, rotation, runbooks |
| [evals.md](evals.md) | Golden set, release gate, human review rubric, prompt change process |
| [incident-001.md](incident-001.md) | Incident exercise report (provider outage, rollback, recovery) |
| [../ledger.md](../ledger.md) | Capstone: double-entry ledger, duplicate webhooks, reversal |

## Architecture

```
Browser ──SSE/JSON──▶ Node API gateway (/v1/ai/*)         ──60s service JWT──▶  FastAPI AI service (apps/ai)
                      auth, RBAC, tenant from session        iss/aud checked           provider chain (mock | openai_compat)
                      rate limit, kill-switch flags          sub/org/role/cid          retrieval (pgvector, RLS) + guards
                      conversations, feedback, audit         no tenant from body       agent graph + tool registry + /mcp
                      proposals + approvals + execution                                      │
                              │                                                              ▼
                              └────────────── Postgres (+pgvector) ◀────────── least-privilege role `atlas_ai`
```

Design rules that everything else follows:

1. **The AI service never trusts the client.** Tenant and role come only from the gateway-minted token; a body containing `organisation_id` is rejected (422).
2. **The model can only suggest.** Agent tools are read-only or *propose-only*. Only the gateway, after a person approves, writes data, using the same validated code paths and audit trail as a normal user action.
3. **Retrieval is authorised before generation.** The model never sees a chunk the caller couldn't open themselves (tenant, role, revoked, deleted, expired, embedding version).
4. **Everything degrades, nothing blocks.** Provider down → cited extractive answer. AI service down → `503 ai_unavailable` with `core: available`. Flag off → `503 ai_disabled`.

## Sequence: a streamed, cited answer

```mermaid
sequenceDiagram
  participant U as Browser
  participant G as API gateway
  participant A as AI service
  participant D as Postgres+pgvector
  participant M as Model provider
  U->>G: POST /v1/ai/ask {question} (session)
  G->>G: auth, role, flags, rate limit
  G->>A: POST /v1/ask + service JWT(sub,org,role,cid)
  A->>A: input guard (injection / secrets), PII redaction
  A->>D: set app.org_id; SELECT visible chunks (org+role+lifecycle, RLS)
  D-->>A: top-k chunks
  A->>M: prompt v1.1.0, records as untrusted data
  M-->>A: tokens (retry/fallback only before first token)
  A-->>G: SSE status, token…, final{answer, citations, confidence, grounded}
  A->>A: sanitise output, verify [S#] citations, score confidence
  G-->>U: same events + meta{conversationId}; persist message, metadata only in ai_requests
  U->>G: (disconnect) → gateway aborts upstream call
```

## Sequence: agent proposal and human approval

```mermaid
sequenceDiagram
  participant U as Person
  participant G as API gateway
  participant A as AI service (agent graph)
  U->>G: POST /v1/ai/agent/runs {goal}
  G->>A: run (service JWT)
  A->>A: decide → run_read* → stage_write → await_approval (checkpoint each node)
  A-->>G: status=awaiting_approval, proposals[{tool,args,idempotency_key}]
  G->>G: drop proposals failing allow-list / schema / org ownership; store pending (24h expiry)
  U->>G: POST /v1/ai/proposals/{id}/approve
  G->>G: ATOMIC claim (pending→executing), re-validate, stale_state check, run write, audit(approver+requester)
  G->>A: POST /v1/agent/runs/{id}/resume {outcomes}
  A-->>G: run completed
  G-->>U: executed (or 409 stale_state / expired)
  U->>G: POST /v1/ai/proposals/{id}/compensate (optional undo)
```

## Where things are

| Area | Path |
|---|---|
| Gateway | `apps/api/src/ai/` (routes, executor, store, limiter, flags) |
| AI service | `apps/ai/app/` (ask, agent, tools, retrieval, providers, guard) |
| Batch pipeline | `apps/ai/pipeline/` (`python -m pipeline.run`) |
| Prompts | `apps/ai/prompts/` (versioned YAML, `active.yaml` pins, `CODEOWNERS.md`) |
| Evals | `apps/ai/evals/` (`python -m evals.run_evals`) |
| Contracts | `apps/ai/tools/schemas/`, `apps/ai/agents/`, `docs/ai/openapi.json` (generated) |
| Web UI | `apps/web/app/components/AssistantPanel.tsx`, `apps/web/lib/ai.ts` |

## Quick start (no credentials, no network)

```bash
cp .env.example .env
docker compose up --build          # api, ai (mock provider), web, ...
docker compose --profile tools run --rm ai-index   # optional: batch (re)index
# or without Docker:
cd apps/ai && pip install -r requirements-dev.txt && python -m pytest -q && python -m evals.run_evals
```

Mock provider: deterministic, extractive (quotes the best-matching sentences of the retrieved records). It exercises every code path but is **not a language model**; see [evals.md](evals.md) for what that does and doesn't prove.
