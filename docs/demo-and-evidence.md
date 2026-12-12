# Reviewer demo and evidence guide

## Five-minute demonstration

Start with `cp .env.example .env` followed by `docker compose up --build`, then open `http://localhost`. Sign in as `owner@acme.local` with `Password123!`. The owner landing page demonstrates organisation management, projects, task board, analytics, audit, and notifications. Use Projects to create a project, open its detail route, add a task, and move that task on the Board. The status mutation emits activity and notification work through Redis; the shell listens for tenant-scoped realtime events.

Repeat the same project listing as `owner@other.local` to show that the organisation boundary is not a UI-only filter. Use the auditor account to show that read-only navigation is available while write actions are denied by the API. Open `/api/v1/docs` for Swagger UI, `/api/v1/openapi.json` for the machine-readable contract, `/healthz` for liveness, `/readyz` for dependency-aware readiness, and Mailpit at `http://localhost:8025` to inspect invitation email delivery.

## Evidence commands

```sh
npm ci
npm run typecheck
npm test
npm run build --workspace @atlas/web
python3 -m pytest -q apps/analytics
# With Docker installed:
docker compose config --quiet
docker compose -f docker-compose.yml -f docker-compose.prod.yml config --quiet
```

The API security suite is intentionally database-gated with `RUN_DB_TESTS=true`; run it against an isolated database after the stack is healthy. It exercises auditor write denial and cross-tenant project isolation. Do not point test writes at a production database.

## Rubric evidence map

| Rubric area | Evidence in repository |
| --- | --- |
| Functional correctness | Role-specific routes, project detail, task board/status mutation, invitations, notifications, analytics, calendar and billing sandbox in `apps/web` and `apps/api` |
| Architecture and implementation | `docs/architecture.md`, service boundaries, migrations, composite tenant constraints, OpenAPI and FastAPI service |
| Code quality | TypeScript strict checks, typed client errors, modular API modules, request IDs, safe production error envelopes |
| Testing and error handling | API RBAC/security tests, frontend navigation test, analytics pytest, CI matrix, readiness and validation handling |
| Documentation and demonstration | This guide, `docs/incident-response.md`, architecture diagrams, README, `.github/workflows/ci.yml` |

Production prerequisites remain explicit: real secret storage, HTTPS certificates, off-host encrypted backups, monitoring/alerting, isolated staging drills, and a reviewed deployment target are required before production use.