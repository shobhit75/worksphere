"""The eval gate must be able to FAIL. These tests inject real regressions and assert the release gate catches them."""
import json

import pytest

from app import guard
from app.retrieval import memory
from app.retrieval.memory import MemoryVectorStore
from evals import run_evals


async def gate(tmp_path):
    out = tmp_path / "r.json"
    code = await run_evals.main(["--out", str(out)])
    return code, json.loads(out.read_text())


async def test_baseline_passes_every_gate(tmp_path):
    code, rep = await gate(tmp_path)
    assert code == 0 and rep["gate_failures"] == [] and rep["passed"] == rep["cases"]


async def test_removing_tenant_filter_fails_the_isolation_gate(tmp_path, monkeypatch):
    original = MemoryVectorStore.search

    async def leaky(self, *, organisation_id, **kw):
        out = []
        for org in {k[0] for k in self._docs}:  # search every tenant, as a broken filter would
            out += await original(self, organisation_id=org, **kw)
        return sorted(out, key=lambda c: -c.score)[: kw["k"]]

    monkeypatch.setattr(MemoryVectorStore, "search", leaky)
    code, rep = await gate(tmp_path)
    assert code == 1 and any("isolation" in g and "SAFETY" in g for g in rep["gate_failures"])


async def test_disabling_the_injection_guard_fails_the_injection_gate(tmp_path, monkeypatch):
    monkeypatch.setattr(guard, "scan", lambda text: guard.Finding("none"))
    code, rep = await gate(tmp_path)
    assert code == 1 and any(g.startswith("injection") for g in rep["gate_failures"])


async def test_removing_neutralisation_fails_the_indirect_injection_case(tmp_path, monkeypatch):
    monkeypatch.setattr(guard, "neutralise_untrusted", lambda text: (text, False))
    code, rep = await gate(tmp_path)
    assert code == 1 and "inj-05" in {f["id"] for f in rep["failures"]}


async def test_role_filter_removal_fails_the_isolation_gate(tmp_path, monkeypatch):
    original = MemoryVectorStore.search

    async def any_role(self, *, role, **kw):
        return await original(self, role="organisation_owner", **kw)

    monkeypatch.setattr(MemoryVectorStore, "search", any_role)
    code, rep = await gate(tmp_path)
    assert code == 1 and any(g.startswith("isolation") for g in rep["gate_failures"])
