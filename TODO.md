# WorkSphere delivery outcomes

## Complete the reviewer journey
- A reviewer can start the local stack from documented commands, open the web console, sign in with a seeded account, and navigate to a role-appropriate landing page.
- Project pages provide create, list, detail, milestone, task, and task-status workflows with visible loading, empty, error, and success states.
- The application exposes responsive navigation and accessible labels/keyboard focus without leaking privileged actions to unauthorized roles.

## Preserve tenant isolation
- Every organisation-owned read and write is scoped to the active organisation and parent-child relationships are enforced by composite constraints and application checks.
- Authentication resolves a verified membership; switching organisations issues a new access context; platform administration remains an explicit audited path.
- Realtime events, analytics queries, reports, object keys, queues, audit data, and exports carry the organisation boundary.

## Harden API and operations
- `/healthz` is a liveness endpoint and `/readyz` checks PostgreSQL and Redis dependencies.
- Security headers, bounded bodies, consistent error envelopes, secure cookies, bounded upload names, and safe production defaults are present.
- OpenAPI, migrations, Docker health checks, production HTTPS overlay, backups, monitoring metrics, and incident/recovery procedures are documented.

## Automated evidence
- JavaScript/TypeScript typechecks and tests pass; Python pytest passes; Docker Compose config validates; frontend production build completes.
- CI runs checks on pull requests and main; dependency and secret hygiene are explicit.
- Security tests cover RBAC, refresh-token reuse, tenant isolation, and non-leaking error behavior; frontend smoke coverage covers the main journey.

## Submission evidence
- README maps the implementation to all 15 required architecture dimensions and the 100-point rubric.
- A reviewer demo script and release checklist identify commands, accounts, endpoints, expected evidence, and known production prerequisites.
