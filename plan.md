# WorkSphere exceptional delivery plan

## Outcome
Raise the WorkSphere submission from a promising prototype to an exceptional, rubric-ready reference implementation: complete user journeys, explicit tenant-safe boundaries, production-minded operations, meaningful automated checks, and a demonstration path that maps evidence to the 100-point rubric.

## Implementation approach
- Preserve the existing service boundaries: Next.js + TypeScript web, Express REST API, PostgreSQL, Redis/BullMQ, FastAPI/Pydantic analytics, and Docker Compose.
- Complete the highest-value product loop: sign in → role-aware workspace → projects → project details → tasks → task status updates → realtime refresh and notifications.
- Make failure states visible and recoverable in the UI with accessible forms, loading states, inline errors, and retry actions.
- Harden the API with secure headers, bounded request bodies, consistent validation errors, dependency-aware readiness, token-cookie best practices, and tenant-safe realtime rooms.
- Add CI checks for JavaScript/TypeScript, Python, migrations, Docker configuration, and a smoke-testable production build.
- Document the architecture, local demo, release gates, tenant-isolation evidence, operational runbooks, and rubric mapping.

## Design direction
Candidate styles: editorial operations console (0.06), dark data-workbench (0.05), warm SaaS command center (0.04). Chosen: **editorial operations console**.

- **Design movement:** restrained editorial software, with a high-contrast lime signal color and quiet dark surfaces.
- **Core principles:** clear hierarchy, low cognitive load, visible system state, and keyboard-friendly density.
- **Color philosophy:** near-black green surfaces communicate durable infrastructure; lime marks action and healthy flow; amber/red are reserved for attention and failure.
- **Layout paradigm:** persistent command rail plus wide work canvas; content uses asymmetric cards and data tables instead of centered marketing panels.
- **Signature elements:** lime “signal line” on active navigation, compact uppercase metadata, and status chips with consistent semantic colors.
- **Interaction philosophy:** every mutation acknowledges progress and outcome; destructive or privileged actions explain why they are unavailable.
- **Animation:** subtle 150ms transitions only for navigation, status changes, and toast entry; respect reduced-motion preferences.
- **Typography:** system sans for operational data and controls, editorial serif only for major page titles.
- **Brand essence:** WorkSphere is the tenant-safe operating console for teams turning project intent into accountable delivery. Personality: precise, calm, dependable.
- **Brand voice:** direct and operational. Examples: “Keep delivery moving.” and “Every change is scoped to your organisation.”
- **Wordmark:** Work + signal wordmark, with the lime “Sphere” treatment used as the product signature.
- **Signature brand color:** signal lime `#c4f542`.

## Project structure
- `apps/web`: role-aware Next.js routes, shared Shell, typed API client, accessible forms and route manifest.
- `apps/api`: Express composition, authentication/RBAC, modular REST routes, migrations, OpenAPI, jobs, realtime, storage and audit.
- `apps/analytics`: FastAPI endpoints, JWT/tenant checks, pandas processing, report worker and pytest coverage.
- `apps/worker`: Redis/BullMQ consumers with retry-safe side effects.
- `packages/shared`: shared domain enums/types for cross-service contracts.
- `infra`: nginx routing/TLS and PostgreSQL backup helper.
- `docs`: architecture, incident response, demo/evidence guide and tenant preflight.
- `.github/workflows`: CI quality gates and container/config validation.

## Acceptance bar
A reviewer can run the stack from the README, log in with a seeded role, demonstrate tenant-scoped projects/tasks and realtime behavior, inspect OpenAPI, run all available tests and checks, understand deployment/recovery boundaries, and trace each rubric category to code and evidence.