# WorkSphere incident response and recovery

This runbook is for operators of WorkSphere. Keep a timestamped incident record with the incident lead, severity, affected services and tenants, decisions, commands run, recovery evidence and follow-up owners. Use the team's approved paging channel; this document does not authorize contacting customers or third parties.

## Severity and response

| Severity | Example | Response target | Initial action |
| --- | --- | --- | --- |
| SEV-1 | Confirmed cross-tenant exposure, credential compromise, broad data loss, platform unavailable | Page immediately; incident lead coordinates continuously | Contain access or isolate the affected service; preserve logs and evidence |
| SEV-2 | Major service unavailable, widespread job backlog, analytics or attachments unavailable | Page on-call promptly | Stabilize the failing dependency and communicate impact internally |
| SEV-3 | Degraded feature, isolated tenant impact, recoverable job failures | Business-hours on-call | Capture scope, mitigate, and schedule a fix |

Any suspected tenant boundary failure is SEV-1 until ruled out. Avoid destructive cleanup, database repair or queue purges before preserving evidence and confirming the recovery point.

## First 15 minutes

1. Record detection time, alert, reporter, affected services, tenant scope and incident lead.
2. Check `GET /healthz` and `GET /readyz` for web dependencies, API and analytics. A health response alone does not prove data-path correctness.
3. Inspect recent deploys, API error rates, DB connections/locks, Redis availability, queue depth and oldest pending outbox item.
4. For suspected exposure: disable affected route or integration, revoke compromised sessions/credentials, preserve access and audit logs, and restrict cross-tenant access while investigating.
5. For data integrity incidents: pause workers that can mutate affected records; do not delete or replay jobs until the blast radius is known.
6. Assign one incident lead and one technical investigator. Keep a written timeline and make one change at a time.

## Architecture and tenant boundary diagram

```mermaid
flowchart TD
  Req[Request] --> Auth[JWT validation]
  Auth --> Membership[Resolve organisation membership]
  Membership --> RBAC[Role and permission check]
  RBAC --> Scoped[Query with organisation_id]
  Scoped --> DB[(PostgreSQL)]
  Scoped --> Jobs[Queue payload includes organisation_id]
  Jobs --> Worker[Worker validates tenant context]
  Worker --> DB
  Worker --> Event[Realtime event scoped to tenant room]
  Event --> Client[Clients in that tenant]
  Auth -. anomalous / denied access .-> Audit[Audit log + alert]
```

## Diagnostic commands

Run from the deployment directory. Use the production `.env` only in a secure operator shell; never paste secret values into incident notes.

```sh
docker compose ps
docker compose logs --since=15m api worker analytics analytics-worker web nginx
docker compose exec postgres pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"
docker compose exec redis redis-cli ping
docker compose exec redis redis-cli LLEN reports
```

Check application-specific dashboards for request rate, 4xx/5xx, p95 latency, DB pool saturation, queue waiting/active/failed counts, outbox age, worker restarts, disk space, backup age, and object storage errors. Use tenant IDs only in approved, access-controlled incident records.

## Recovery procedures

### API or web deployment regression

1. Compare the incident start time with deployment and migration history.
2. If the schema remains backward compatible, route traffic to the last known-good image and verify login, tenant-scoped project reads, task writes and audit events.
3. Do not roll back a destructive migration by guesswork. Restore or apply a forward fix under database change control.
4. Record image digest, migration state and verification evidence.

### PostgreSQL outage or corruption

1. Stop writes and mutating workers if corruption or partial writes are suspected.
2. Preserve database logs, storage snapshots and backup metadata. Identify the latest verified backup and recovery point objective.
3. Restore into an isolated database first; verify schema migrations, row counts, tenant-scoped samples and referential integrity.
4. Promote the restored database only after the incident lead approves the evidence. Resume API writes before workers, then monitor duplicate side effects and outbox lag.
5. Reconcile operations since the recovery point with idempotency keys and audit/outbox records.

### Redis or worker backlog

1. Confirm PostgreSQL and Redis health, then inspect failed jobs and oldest waiting job before restarting workers.
2. Fix the failing dependency or poison payload. Retry only bounded batches; use stable job IDs/idempotent handlers.
3. Rebuild queue work from the outbox where possible. Do not flush Redis as a recovery shortcut.
4. Confirm queue age and failure rate return to normal and sample notification, workflow and webhook outcomes.

### Attachment or object storage failure

1. Stop destructive lifecycle operations and preserve object metadata and storage logs.
2. Verify credentials, bucket health, capacity and tenant-prefixed keys.
3. Restore missing objects from versioned/off-site backups; reconcile object metadata with storage inventories.
4. Validate signed or authorized downloads and tenant scope before reopening uploads.

### Suspected cross-tenant access

1. Treat as SEV-1. Disable the affected endpoint or feature flag and halt related exports, analytics and workers.
2. Preserve API, proxy, database audit and queue logs; capture affected IDs and a bounded time window.
3. Revoke relevant sessions and rotate credentials if compromise is plausible.
4. Determine whether data was read, changed, exported, queued or broadcast. Check primary and derived stores, including object storage and analytics snapshots.
5. Patch both the authorization path and database relationship constraints. Validate with two isolated tenants before restoring traffic.
6. Escalate legal/customer notification decisions to the organization's designated owner; record the decision and rationale.

## Incident drills

Run drills in a non-production environment at least quarterly and after major recovery changes. Record the observed recovery time, data loss, gaps and action owners. Never inject faults into production as part of a drill.

| Drill | Safe injection | Success criteria |
| --- | --- | --- |
| API outage | Stop the API container in staging | Alert fires; operator identifies the failing hop; service returns and tenant-scoped reads work |
| Queue backlog | Pause a staging worker and enqueue synthetic jobs | Backlog is visible; worker resumes; bounded retries drain without duplicate effects |
| Database restore | Restore a recent encrypted backup into an isolated staging database | Migration state and tenant sample checks pass; measured RTO/RPO are documented |
| Object restore | Remove a synthetic staging attachment and restore its version | Metadata and bytes reconcile; another tenant cannot access it |
| Tenant isolation | Attempt cross-tenant project, task, comment, attachment and report access using two test organisations | Access is denied; no data or realtime event crosses the boundary; denial is auditable |
| Secret rotation | Rotate staging JWT, database and storage credentials | Services recover without exposing secrets; stale credentials stop working |

## Closure and follow-up

Close only after customer-impacting paths are verified, queues and backups are healthy, and the incident lead records residual risk. Within five business days, publish a blameless review with timeline, impact, root causes, detection gaps, recovery performance and tracked corrective actions. Update this runbook when a drill or incident reveals a missing step.
