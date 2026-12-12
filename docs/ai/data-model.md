# AI data model and retention

Migrations: `apps/api/migrations/003_ai_core.sql` (always), `004_ai_vectors.optional.sql` (needs pgvector; skipped with a warning if the extension is unavailable and retried at the next start; the assistant then runs with the in-memory retriever or is disabled).

## Operational tables (003)
| Table | Holds | Notes |
|---|---|---|
| `ai_requests` | **metadata only**: org, user, route, status, error_code, provider, model, prompt id/version, token counts, estimated cost, latency, correlation id | never prompt or answer text or secrets |
| `ai_conversations`, `ai_messages` | the user-visible history | `expires_at` default **30 days**; hourly purge job; user can delete a conversation at any time |
| `ai_feedback` | rating + optional correction, one row per (message, user) | correction text is user-authored content, same retention as its message |
| `ai_action_proposals` | agent proposals | `idempotency_key` UNIQUE per org; status `pending → executing → executed|failed|compensated`, or `rejected|expired`; `approved_by`, `previous_state`, `result`; 24h expiry |
| `ai_agent_checkpoints` | agent state after every node | thread ownership checked on every load |
| `feature_flags` rows `ai_assistant`, `ai_agent`, `ai_retrieval` | runtime kill-switches | read fail-closed |

## Vector tables (004)
`ai_documents` (one per source record) and `ai_chunks` (`vector(256)`), both with:
- `organisation_id NOT NULL`, `allowed_roles text[]` (who may see it), `source_type`, `source_ref` (app path), `content_sha256`
- `embedding_version` (queries only match their own version, so re-embedding is a safe blue/green swap)
- lifecycle: `retention_until`, `revoked_at`, `deleted_at`. Deleting a document **purges chunk text** (tombstone keeps the id for idempotent re-delivery)
- **Row-level security** enabled with policies on `current_setting('app.org_id', true)`; the service sets it per transaction (`SET LOCAL`); unset ⇒ zero rows. It binds the `atlas_ai` role because that role owns nothing (table owners and superusers bypass RLS; `npm run migrate:check` asserts `atlas_ai` is neither).
- `UNIQUE (organisation_id, source_type, source_id)`; chunk ids are deterministic (`doc id + index`), so re-indexing never duplicates.

Search modes: `exact` (default) materialises only the caller's visible chunks and ranks them: always correct. `ann` (HNSW) is opt-in: pgvector 0.6 applies filters *after* the index scan, so under heavy filtering it can return fewer than k rows; use only with a measured recall check.

## Ingestion and re-indexing
`python -m pipeline.run --source jsonl|db --store memory|pgvector [--dry-run]`: typed records, strict validation with a **quarantine** for malformed lines (never crashes the batch), exact-duplicate detection, deterministic chunking with overlap, embedding with throttle retries, idempotent and resumable (the store is the checkpoint: unchanged records are skipped), deletion detection for the `db` source, atomic JSON report. Live freshness: the gateway notifies `/v1/index/source` after project/task/comment writes (fire-and-forget; a failed hook never fails the business request). A nightly `ai-index` run reconciles anything missed.

Sample dataset: `apps/ai/data/sample/` (synthetic, two tenants, includes an injection payload, a secret, PII, a revoked and a deleted record; provenance in its README).

## Retention summary
Conversation content 30 days (configurable `AI_MESSAGE_RETENTION_DAYS`) · request metadata kept for usage reporting (no content) · proposals and audit rows follow the product's audit retention · vector text follows the source record and is purged on delete/revoke/`retention_until`.
