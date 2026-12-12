# Ownership of AI artefacts (mirrored in the repo-level .github/CODEOWNERS)
| Path | Owner | Review must cover |
| --- | --- | --- |
| `prompts/**` | ai-platform | behaviour diff, security (injection), token cost, eval thresholds |
| `tools/schemas/**`, `app/tools/**` | ai-platform + security | scope changes, write-tool approval |
| `agents/**` | ai-platform + security | new nodes/transitions, step budgets |
| `evals/**` | ai-platform | dataset provenance, threshold changes |
