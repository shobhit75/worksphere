"""Regenerate the committed machine-readable contracts from the code.

    python -m scripts.export_contracts          # write files
    python -m scripts.export_contracts --check  # exit 1 if committed files are stale (CI / tests)

Outputs: tools/schemas/*.json (one JSON Schema document per tool), agents/support_agent.json (the agent definition),
docs/ai/openapi.json (FastAPI OpenAPI). Generated, never hand-edited: change the code and re-run.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import get_args

from app.agent.state import Node
from app.config import Settings
from app.main import create_app
from app.security import SCOPES
from app.tools.builtin import build_registry
from tests.conftest import settings as test_settings

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT.parent.parent / "docs" / "ai"


def tool_documents() -> dict[str, dict]:
    docs = {}
    for name in sorted(build_registry().names()):
        spec = build_registry().get(name)
        pub = spec.public()
        docs[f"tools/schemas/{name}.json"] = {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "$id": f"urn:worksphere:ai:tool:{name}",
            "title": name,
            "description": pub["description"],
            "x-worksphere": {
                "kind": "read" if spec.read_only else "propose-write",
                "required_scope": spec.scope,
                "roles_allowed": sorted(r for r, sc in SCOPES.items() if spec.scope in sc),
                "timeout_seconds": spec.timeout_s,
                "executes_writes": False,  # tools only PROPOSE; a human approval in the API gateway performs the write
                "idempotency": None if spec.read_only else "sha256(organisation|thread|tool|canonical-args), enforced UNIQUE per org",
                "compensation": None if spec.read_only else "gateway /v1/ai/proposals/{id}/compensate (see docs/ai/api.md)",
            },
            **{k: v for k, v in pub["input_schema"].items() if k != "title"},
        }
    docs["tools/schemas/index.json"] = {"version": 1, "tools": [f"{n}.json" for n in sorted(build_registry().names())]}
    return docs


def agent_document() -> dict:
    s = Settings()
    return {
        "id": "workspace_assistant_agent",
        "version": "1.0.0",
        "owner": "ai-platform@worksphere.local",
        "description": "Bounded, human-in-the-loop agent. Reads tenant data with allow-listed tools and STAGES writes as proposals; "
                       "only an approving person (via the API gateway) can execute them.",
        "state_machine": {
            "nodes": list(get_args(Node)),
            "start": "decide",
            "edges": {
                "decide": ["run_read", "stage_write", "finalize", "done"],
                "run_read": ["decide"],
                "stage_write": ["decide", "await_approval"],
                "await_approval": ["finalize"],
                "finalize": ["done"],
            },
            "interrupt_before": ["await_approval"],
            "checkpoint": "after every node (Postgres in production, memory in tests); resume is idempotent",
        },
        "budgets": {
            "max_decisions": s.agent_max_steps,
            "max_write_proposals": s.agent_max_writes,
            "hard_transition_limit": "max_decisions*3 + max_write_proposals + 4",
            "repeated_identical_tool_call": "escalate to a human",
            "invalid_model_decisions": "escalate to a human",
        },
        "tools": sorted(build_registry().names()),
        "prompt": {"id": "agent_decide", "pinned_in": "prompts/active.yaml", "rollback_env": "AI_PROMPT_PIN_AGENT_DECIDE"},
        "human_approval": {"required_for": "every write", "approver_roles": ["organisation_owner", "project_manager", "team_member"], "auditor": "read-only, cannot approve"},
        "failure_policy": {"tool_error": "recorded as an observation, never leaks internals", "tool_timeout_seconds": s.tool_timeout_s, "terminal": "escalated"},
    }


def openapi_document() -> dict:
    app = create_app(test_settings())
    doc = app.openapi()
    doc["info"]["description"] = "WorkSphere AI service. Internal: called only by the API gateway with a short-lived service JWT."
    return doc


def all_outputs() -> dict[Path, str]:
    out = {ROOT / k: json.dumps(v, indent=2, sort_keys=True) + "\n" for k, v in tool_documents().items()}
    out[ROOT / "agents" / "support_agent.json"] = json.dumps(agent_document(), indent=2, sort_keys=True) + "\n"
    out[DOCS / "openapi.json"] = json.dumps(openapi_document(), indent=2, sort_keys=True) + "\n"
    return out


def main() -> int:
    outs, stale = all_outputs(), []
    for path, text in outs.items():
        if "--check" in sys.argv:
            if not path.exists() or path.read_text() != text:
                stale.append(str(path.relative_to(ROOT.parent.parent)))
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
    if stale:
        print("stale contracts (run `python -m scripts.export_contracts`):", *stale, sep="\n  ")
        return 1
    print(("checked" if "--check" in sys.argv else "wrote"), len(outs), "contract files")
    return 0


if __name__ == "__main__":
    sys.exit(main())
