# WorkSphere architecture

WorkSphere is a multi-tenant project and workflow platform. Organisation membership is the tenant boundary: every request resolves an authenticated user and an active organisation, and every business-data read or write must be scoped to that organisation.

## System context

```mermaid
flowchart LR
  U[Users: owner, manager, member, auditor] -->|HTTPS| N[NGINX reverse proxy]
  N --> W[Next.js role-specific web app]
  N --> A[Express API /v1]
  N --> F[FastAPI analytics]
  W -->|REST + Socket.IO| A
  A --> PG[(PostgreSQL)]
  A --> R[(Redis / BullMQ)]
  A --> S[(S3-compatible object storage)]
  A --> M[SMTP email]
  R --> J[Node job worker]
  R --> P[Python analytics worker]
  J --> PG
  P --> PG
  J --> X[Webhooks / calendar / subscription sandbox]
```

## Runtime and data flow

```mermaid
sequenceDiagram
  participant Browser
  participant Web as Next.js
  participant API as Express API
  participant DB as PostgreSQL
  participant Queue as Redis / BullMQ
  participant Worker
  Browser->>Web: Sign in / use role-specific screens
  Web->>API: HTTPS request with access token and active organisation
  API->>API: Verify token, resolve membership and permissions
  API->>DB: Execute parameterized, tenant-scoped query
  DB-->>API: Tenant-scoped result
  API-->>Web: JSON response
  API->>Queue: Enqueue durable background work
  Queue->>Worker: Deliver job with retry policy
  Worker->>DB: Store result and status
  Worker-->>Browser: Publish tenant-scoped realtime update
```

## Service responsibilities

| Service | Responsibility | State it owns |
| --- | --- | --- |
| Next.js | Role-based console, login, projects and task screens | Browser session state only |
| Express API | Authentication, authorization, business modules, OpenAPI, realtime events | PostgreSQL business records |
| PostgreSQL | Normalized source of truth, migrations, audit history, outbox | Durable relational data |
| Redis / BullMQ | Queued work, retry scheduling and realtime pub/sub | Rebuildable queue state |
| Node worker | Notifications, workflow actions, webhook delivery, outbox publication | No authoritative business state |
| FastAPI | Analytics endpoints and report requests | No authoritative business state |
| Python worker | Large report processing | Report snapshots in PostgreSQL / object storage |
| Object storage | Attachment bytes and generated report artifacts | Object data, addressed by tenant-prefixed keys |
| NGINX | TLS termination and routing to internal services | No application state |

## Tenant isolation invariants

1. The active organisation comes from a verified membership or an explicitly authorized platform administrator context. A client-supplied organisation header is never sufficient authorization.
2. All organisation-owned rows include `organisation_id`; every query that returns them filters by that identifier.
3. Parent-child writes verify that the parent belongs to the active organisation. Foreign keys should enforce `(organisation_id, parent_id)` relationships as defense in depth.
4. User references such as assignees, team members, project members, authors and uploaders must be memberships of the same organisation.
5. Object keys, cache keys, queue payloads, websocket rooms, exports, audit access and webhook delivery carry the tenant identifier. Never broadcast tenant events globally.
6. Platform administrators use a separately audited cross-tenant path. Normal role checks do not imply cross-tenant access.
7. Analytics access checks the organisation before fetching data and applies the same tenant predicate to its SQL.

Tenant isolation is a release blocker. Migration `002_tenant_integrity.sql` adds composite foreign keys for team/project membership and project/task child relationships; the API also validates memberships and parent ownership. On an existing database, run the read-only [tenant integrity preflight](tenant-integrity-preflight.sql) first and resolve every reported mismatch before applying the migration. Add automated cross-tenant tests for every module and verify the complete schema before production. See [incident response](incident-response.md) for containment guidance.

## Deployment topology

`docker-compose.yml` is for local development and includes PostgreSQL, Redis, MinIO and Mailpit. `docker-compose.prod.yml` overlays HTTPS routing and production flags. Production requires real secret values, provisioned TLS certificates, persistent encrypted storage, off-host backups, restricted network access and a monitored deployment target. Do not expose PostgreSQL, Redis, MinIO's console, or Mailpit publicly.

## Recovery boundaries

- PostgreSQL is authoritative; restore it to a point-in-time consistent backup before replaying side effects.
- Redis queues are recoverable from the PostgreSQL outbox and persisted report requests where available. Requeue by stable job ID to avoid duplicate effects.
- Attachment objects need a separate versioned backup policy. A database-only restore can leave attachment metadata pointing to missing objects.
- Realtime events are ephemeral. Clients should reload authoritative API state after reconnecting.
- Deploy migrations with backward-compatible expand/migrate/contract steps. Keep the previous application image available for rollback.
