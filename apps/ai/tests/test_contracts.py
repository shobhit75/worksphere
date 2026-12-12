"""Committed contracts (tool JSON schemas, agent definition, OpenAPI) must match the code and actually constrain input."""
import json
from pathlib import Path

import jsonschema
import pytest

from scripts import export_contracts as ec
from tests.conftest import ORG_A, P_A, build, headers

ROOT = Path(__file__).resolve().parent.parent


def test_committed_contracts_are_current():
    stale = [str(p) for p, text in ec.all_outputs().items() if not p.exists() or p.read_text() != text]
    assert not stale, f"run `python -m scripts.export_contracts`; stale: {stale}"


@pytest.mark.parametrize("path", sorted((ROOT / "tools" / "schemas").glob("*.json")))
def test_each_tool_schema_is_valid_and_strict(path):
    doc = json.loads(path.read_text())
    if path.name == "index.json":
        assert all((path.parent / f).exists() for f in doc["tools"])
        return
    jsonschema.Draft202012Validator.check_schema(doc)
    assert doc["additionalProperties"] is False, "unknown arguments must be rejected"
    meta = doc["x-worksphere"]
    assert meta["executes_writes"] is False
    if meta["kind"] == "propose-write":
        assert "auditor" not in meta["roles_allowed"] and meta["idempotency"] and meta["compensation"]
    else:
        assert "auditor" in meta["roles_allowed"]


def test_published_schema_accepts_good_and_rejects_bad_arguments():
    schema = json.loads((ROOT / "tools/schemas/propose_create_task.json").read_text())
    ok = {"project_id": P_A, "title": "Write docs"}
    jsonschema.validate(ok, schema)
    for bad in ({**ok, "assignee": "x"}, {**ok, "priority": "critical"}, {"title": "no project"}, {**ok, "title": ""}):
        with pytest.raises(jsonschema.ValidationError):
            jsonschema.validate(bad, schema)


async def test_mcp_tool_list_matches_the_published_schemas():
    _, client, _ = await build()
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
    tools = (await client.post("/mcp", json=body, headers=headers(role="team_member"))).json()["result"]["tools"]
    for t in tools:
        published = json.loads((ROOT / "tools/schemas" / f"{t['name']}.json").read_text())
        for key in ("properties", "required", "additionalProperties"):
            assert t["inputSchema"].get(key) == published.get(key), (t["name"], key)
    await client.aclose()


def test_agent_definition_is_consistent_with_the_registry_and_graph():
    agent = json.loads((ROOT / "agents/support_agent.json").read_text())
    assert set(agent["tools"]) == {p.stem for p in (ROOT / "tools/schemas").glob("*.json")} - {"index"}
    nodes = set(agent["state_machine"]["nodes"])
    assert set(agent["state_machine"]["edges"]) <= nodes and agent["state_machine"]["interrupt_before"][0] in nodes
