# Incident exercise 001: model provider failure, service loss, rollback

**Type:** planned drill on the real local stack (Node gateway → FastAPI AI service → Postgres/pgvector, mock provider with fault injection). Date: 2026-12-12. Owner: AI platform. Status: closed, with two follow-ups.
**Not a production incident.** Numbers are from this drill, not from production traffic.

## Scenario
1. The model provider starts failing (`AI_MOCK_FAULT=outage`).
2. The AI service becomes unavailable altogether.
3. Service is restored with a prompt rollback to the previous version, then returned to the current version.
Goal: show degradation instead of failure, core workflows unaffected, rollback without a code change, and data/approvals consistent afterwards.

## Timeline and observations
| Step | Action | Observed |
|---|---|---|
| T0 | Healthy baseline: "What is the Website Launch project about?" | `status=ok`, 1 citation, prompt `1.1.0` |
| T1 | Provider outage injected; 4 questions | all 4 `status=degraded`, 3 cited snippets each, notice "The AI model is temporarily unavailable…". `ai_fallback_total{kind="extractive_answer"}=4`, `ai_requests_total{status="degraded"}=4`, `/readyz` → `degraded:true`, circuit `open`. No errors surfaced to the user |
| T2 | AI service stopped | Gateway returned `{"error":"ai_unavailable","core":"available","requestId":…}` (safe message, no upstream text). `GET /v1/tasks` → **200**. `ai_requests` recorded `error / upstream_unreachable` (the window shows 2: one from this T2, one from the earlier flawed attempt described under Gaps) |
| T3 | Service restored with `AI_PROMPT_PIN_ASK=1.0.0` | `status=ok`, prompt **1.0.0**, 1 citation: rollback took one env var + restart, no code or deploy |
| T4 | Pin removed | prompt **1.1.0** again |

## Impact (drill)
Q&A answers continued in a reduced, clearly labelled mode during the provider outage; Q&A was unavailable for the duration of T2 (the service being down) with an explicit message; **core task/project workflows were unaffected throughout**. No agent write was in flight.

## Root cause (injected)
T1: provider unreachable → retries exhausted → circuit breaker opened (4 failures) → extractive fallback. T2: no process listening → gateway connection refused → mapped to `ai_unavailable`.

## Verification after recovery
- `ai_action_proposals`: 1 `executed` (from the earlier approval test), 0 `pending` past expiry, no `executing` stuck rows → approvals consistent, nothing executed twice.
- `ai_requests` over the window: 9 `ok`, 4 `degraded`, 2 `error(upstream_unreachable)`, matching what the drill did, with request metadata only.
- AI service log scanned for `sk-` / `password`: **0 matches**.
- Prompt version returned to `1.1.0` (T4).

## What worked
Degradation labelled for the user; kill-switch-free recovery; breaker state visible in `/readyz` and metrics; rollback by pin; correlation id present in the user-facing error for support.

## Gaps found (follow-ups)
1. **`GET /v1/ai/status` reported `enabled:true` during T2** because it reflects flags, not live health, so the UI only learns the service is down when a question fails (it then shows a clear error). *Fix:* gateway probes `/healthz` with a short cache and reports `available:false`.
2. The first attempt at this drill used a question with no evidence in the dev data, so the model was never called and the "outage" step proved nothing (answers were `no_evidence`). Caught by inspecting `final.status`, then re-run properly. *Prevention:* the drill and `evals/live_smoke.py` assert on `degraded` / `ok` explicitly; the smoke test fails if a degraded fallback answers.

## Preventive tests that exist now
Provider fault modes `outage|garbage|flaky|throttled` (evals `robust-01..04`); gateway upstream 500/429/unreachable mapping; flag-off with core still working; circuit/fallback unit tests; prompt pin rollback test; `live_smoke` rejecting `degraded`.
