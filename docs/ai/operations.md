# Operating the AI capability

## Configuration (all via environment, never in code or images)
See `.env.example`. Key variables: `AI_SERVICE_SECRET` (≥32 chars in production; shared by the gateway and service) · `AI_PROVIDER` (`mock` | `openai_compat`) with `AI_BASE_URL`, `AI_MODEL`, `AI_API_KEY` · `AI_FALLBACK_PROVIDER` (+ `AI_FALLBACK_*`) · `AI_EMBEDDING_PROVIDER` (`hash` | `openai_compat`) · `AI_RETRIEVER` (`memory` | `pgvector`) · `AI_DATABASE_URL` (the `atlas_ai` role) · `AI_ENV=production` (refuses the mock provider and mock fault injection, requires a strong secret; the service **will not start** otherwise). Any OpenAI-compatible endpoint works; adding another provider means one class in `apps/ai/app/providers/`.

`docker-compose.prod.yml` uses `${VAR:?}` for secrets so a missing one fails at `config` time, not at runtime.

## Deployment shape
- `ai` container: non-root uid 10001, read-only root filesystem, `cap_drop: ALL`, `no-new-privileges`, 1 CPU / 512 MB (prod 2 CPU / 1 GB), healthcheck on `/healthz`.
- Networks: `ai_net` (api ↔ ai) and `db_ai` (ai ↔ postgres) are `internal: true`: with the mock provider the container has **no route to the internet, Redis or MinIO**. Production adds an `egress` network to `ai` only, to reach the model provider. Consider restricting egress to the provider's addresses at your firewall.
- Not exposed publicly. nginx forwards `/api/v1/ai/*` to the gateway with buffering off (SSE) and a 120s read timeout.
- Scale `ai` horizontally; state lives in Postgres (checkpoints, vectors) and Redis (gateway rate limits; falls back to in-memory if Redis is slow or down).

## Release process
1. PR → CI: typecheck, JS tests, migration check on a fresh DB, Python tests incl. real-pgvector isolation, `bandit`, `pip-audit`, **eval gate**, compose validation, image build (non-root check).
2. Merge → deploy with `AI_ENABLED=true` but flags `ai_assistant`/`ai_agent` **off** for new tenants; enable per environment: `UPDATE feature_flags SET enabled=true WHERE key='ai_assistant'` (5s to take effect).
3. Optional live smoke (`workflow_dispatch` → protected environment) hits the real provider once and fails on `degraded`.
4. Watch the dashboards below for an hour after enabling.

## Kill switches (fastest first)
| Need | Action | Effect |
|---|---|---|
| Stop all AI now | `UPDATE feature_flags SET enabled=false WHERE key='ai_assistant'` | `503 ai_disabled` within ~5s; UI shows "unavailable"; core unaffected |
| Stop only write proposals | flag `ai_agent` false | Q&A continues, agent endpoints refused |
| Stop retrieval | flag `ai_retrieval` false | assistant answers `no_evidence` |
| Stop at the service | `AI_ENABLED=false` on the gateway (restart) or stop the `ai` container | `503 ai_unavailable`, core available |
Flags **fail closed**: if the flag table can't be read, AI is treated as off.

## Rollback
| What | How | Verified |
|---|---|---|
| Bad **prompt** | set `AI_PROMPT_PIN_ASK=1.0.0` (or `…_AGENT_DECIDE`) on the `ai` service and restart (seconds), or edit `prompts/active.yaml` in a PR. Old versions stay in the repo; rendering ignores extra variables so no code change is needed | [incident-001](incident-001.md) T3/T4 |
| Bad **model/provider** | change `AI_PROVIDER/AI_MODEL`, or set `AI_FALLBACK_PROVIDER`; the circuit breaker also fails over automatically | drill T1 |
| Bad **embeddings** | `embedding_version` is part of the filter: index the new version alongside the old, switch the service, then delete the old rows (blue/green) | pgvector version test |
| Bad **release** | redeploy the previous image; migrations 003–005 are additive and idempotent | `migrate:check` |
| Wrong **AI-made change** | `POST /v1/ai/proposals/:id/compensate` (deletes an untouched created task / restores the previous status if unchanged) | gateway compensate tests |

## Budgets and alerts
Starting budgets (tune after a week of real traffic): p95 latency **8s** (eval budget on mock: 1.5s) · spend **$25/day** estimated (`ai_estimated_cost_usd_total`, computed from `AI_PRICE_IN/OUT_PER_1K`; this is an estimate, reconcile with your provider's bill) · per-user 20 questions/min at the gateway, 30/min at the service · max 2000 input chars, 6000 context chars, 600 output tokens · agent: 6 decisions, 3 write proposals per run.

Alert rules: `infra/prometheus/ai-alerts.yml` (circuit open, degraded ratio, latency, daily spend, token spike, guard spike, agent escalations, tool failures, no-evidence ratio, service down). `GET /v1/ai/admin/usage` gives a per-tenant summary without content.

## Runbooks
### Provider outage
Symptoms: `AiProviderCircuitOpen`, answers carry "model temporarily unavailable" and cited snippets. Action: none required for safety (degraded mode is by design). Confirm with the provider's status; switch `AI_PROVIDER`/fallback if prolonged. The breaker half-opens after 20s and recovers by itself.
### AI service down
Symptoms: `503 ai_unavailable`, `AiServiceDown`. Core app unaffected. Check `docker compose ps ai`, `/readyz`, logs by correlation id (the id is in the error response `requestId`). Restart; no data repair is needed (agent runs resume from checkpoints).
### Suspected abuse or injection campaign
`AiGuardActivationsSpike`. Query `ai_requests` by user for volume; throttle by lowering `AI_GATEWAY_RATE_LIMIT_PER_MIN`; disable the assistant for the tenant via flags if needed. Inputs/outputs are not logged, so use correlation ids and metadata.
### Stale or empty answers ("no evidence" everywhere)
`AiNoEvidenceRateHigh`. Run `docker compose --profile tools run --rm ai-index`, or `POST /v1/ai/admin/reindex`; check `ai_index_documents_total` and the pipeline report's `failed`/`quarantined`.

## Rotating secrets
- `AI_SERVICE_SECRET`: roll gateway and service together (tokens live 60s, so a brief mismatch only fails in-flight calls).
- `atlas_ai` DB password: `ALTER ROLE atlas_ai PASSWORD '…'` then update `AI_DATABASE_URL`. **The development password in migration 003 must not be used in production.**
- Provider API key: update `AI_API_KEY` and restart the `ai` service. Keys never reach the gateway, browser, DB or logs.

## Known limitations
- No Docker daemon was available while building: compose files were validated with `docker compose config`, the Dockerfile was exercised by running the service from only the files it copies, but the **image build and container hardening flags were not executed**; CI's `compose` job does that.
- Retrieval uses a deterministic hashing embedder by default (lexical). Use `AI_EMBEDDING_PROVIDER=openai_compat` for semantic recall.
- `/v1/ai/status` reports flags, not live service health.
- Cost figures are estimates from configured prices.
