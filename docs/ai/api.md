# AI API reference

Machine-readable sources of truth (generated from code; CI fails if stale):
- Service OpenAPI: [`openapi.json`](openapi.json)
- Tool JSON Schemas: `apps/ai/tools/schemas/*.json`; agent definition: `apps/ai/agents/support_agent.json`
- Regenerate: `cd apps/ai && python -m scripts.export_contracts`

## Gateway (public, browser-facing) `/v1/ai/*`

All routes need a session (`Authorization: Bearer …`). Platform administrators get `403` (no tenant context). The tenant is the session's organisation: a client cannot choose it. Bodies are strict: unknown fields → `400`.

| Method & path | Role | Purpose |
|---|---|---|
| `GET /status` | any member | `{enabled, assistant, agent, retrieval, canApprove}` (reflects feature flags, not live service health) |
| `POST /ask` `{question, conversationId?, projectId?}` | any member | SSE stream (below). `projectId` must belong to the caller's org (else `404`) |
| `GET /conversations`, `GET /conversations/:id`, `DELETE /conversations/:id` | owner of conversation only | History (30-day retention) |
| `POST /messages/:id/feedback` `{rating: up|down, correction?}` | message owner | Upsert feedback / correction |
| `POST /agent/runs` `{goal, threadId?}` | member (auditor gets no write proposals) | Run the agent; returns proposals |
| `GET /proposals?status=` | own proposals | List |
| `POST /proposals/:id/approve` | owner, project_manager, team_member (not auditor) | Execute exactly once. `200 {replayed}`; `409 stale_state / expired / not_pending` |
| `POST /proposals/:id/reject` · `/compensate` | same | Reject; undo an executed proposal (`409 task_has_activity` if unsafe) |
| `POST /admin/reindex` | manager+ | Re-sync the tenant's index |
| `GET /admin/usage` | owner, PM, auditor | Aggregate usage, latency, errors (no content) |

### SSE events (`POST /ask`)
`meta {conversationId}` → `status {stage}` → `token {text}`* → `final {answer, citations[], grounded, confidence, status, degraded, notice, messageId, conversationId, usage, meta}` or `error {code, correlation_id}`. Unknown upstream event types are dropped. Closing the connection aborts the upstream request and records `cancelled`.

`final.status`: `ok` · `degraded` (model unavailable; cited extractive fallback) · `no_evidence` (nothing authorised to answer from; the model is not called) · `blocked` (input guard).
`citations[]`: `{ref:"S1", title, snippet, source_type, source_ref (same-app path), score}`. Every `[S#]` in the answer resolves to a returned citation; fabricated ones are stripped. `grounded:false` means treat it as a suggestion, not a verified fact.

### Errors
`{error, requestId, core?}`. `core:"available"` appears when AI is the only thing unavailable.

| Status | `error` | Meaning |
|---|---|---|
| 400 | validation | Bad or unknown field |
| 401/403 | | Unauthenticated / role not allowed |
| 404 | | Not found **or not yours** (no existence leak) |
| 409 | `stale_state`, `expired`, `not_pending`, `task_has_activity` | Approval preconditions |
| 429 | `rate_limited` | Per-user limit (`Retry-After` set) |
| 502 | `ai_unavailable` | Upstream failed; messages never contain upstream text |
| 503 | `ai_disabled` / `ai_unavailable` | Kill-switch off / service unreachable |

## AI service (internal) `apps/ai`, port 8100

Auth: `Authorization: Bearer <HS256 service JWT>`, `iss=worksphere-api`, `aud=worksphere-ai`, lifetime ≤ 120s, claims `sub, org, role, cid`. `platform_administrator` is refused. Not exposed through nginx.

`POST /v1/ask` · `POST /v1/agent/runs` · `GET /v1/agent/runs/{id}` · `POST /v1/agent/runs/{id}/resume` · `POST /v1/index/source` · `POST /v1/index/sync` · `GET /v1/tools` · `POST /mcp` · `GET /healthz` (liveness) · `GET /readyz` (readiness, reports `degraded` and circuit state) · `GET /metrics`. See `openapi.json`.

## Tools (agent and MCP)

| Tool | Kind | Scope | Roles |
|---|---|---|---|
| `search_tasks`, `list_projects`, `get_project_summary`, `search_knowledge` | read | `tasks:read` / `projects:read` / `knowledge:read` | all four tenant roles |
| `propose_create_task`, `propose_update_task_status` | propose-write | `tasks:propose` | owner, PM, member |

Rules enforced in code (`app/tools/registry.py`): allow-list by name; per-scope permission from the token's role; strict argument models (`additionalProperties:false`); 5s timeout; output validated, size-capped and passed through the untrusted-text neutraliser; **no tool accepts a URL, SQL, a shell command or a tenant id**. Write tools never write: they return a proposal with `idempotency_key = sha256(org|thread|tool|canonical args)`.

**MCP** (`POST /mcp`, JSON-RPC 2.0): `initialize`, `tools/list` (role-filtered, `readOnlyHint` set), `tools/call` (same registry, same checks; write tools only create proposals). A test asserts the MCP schemas equal the published JSON Schemas.

## Limitations
- `/status` reports configuration, not live health; use `/readyz` (service) for that.
- Citations point at app routes (`/tasks?task=…`); there is no per-page deep link for uploaded documents yet.
- `docs/ai/openapi.json` covers the AI service; the gateway routes above are in the API's own OpenAPI (`/v1/docs`, `apps/api/src/openapi.ts`).
