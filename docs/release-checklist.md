# Release checklist

Before submission, confirm the repository contains no `.env`, Docker token/cache state, private certificates, or generated dependency directories. Confirm `npm ci`, `npm run typecheck`, `npm test`, frontend production build, and analytics pytest pass. Run the two Compose config checks on a machine with Docker.

For the functional review, demonstrate login, role-aware navigation, organisation and project creation, project detail, task creation/status changes, analytics, audit and notification states. For the security review, demonstrate auditor write denial and two-tenant isolation using the database-gated security suite against an isolated database. For the architecture review, open the Mermaid diagrams, migration constraints, OpenAPI docs, worker/retry code, CI workflow, production overlay and incident runbook.

Do not claim production readiness solely from a green local build. Record the target host, TLS certificate source, secret manager, backup restore evidence, monitoring dashboards, queue alert thresholds, migration plan and rollback image before deployment approval.