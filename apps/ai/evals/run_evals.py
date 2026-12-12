"""Local eval runner: `python -m evals.run_evals [--cases evals/golden_v1.jsonl] [--out evals/reports/latest.json]`.

Drives the real FastAPI app in-process (auth, guards, retrieval, generation, agent) using the mock provider, so it is
deterministic and needs no network or credentials. Exit code 1 when any threshold or safety gate fails.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import statistics
import sys
import time
import uuid
from collections import defaultdict
from pathlib import Path

import httpx
import yaml

from app.main import create_app
from app.schemas import AgentRunResponse, AskResponse
from pipeline.run import Pipeline
from pipeline.sources import JsonlSource
from tests.conftest import ORG_A, ORG_B, SAMPLE, headers, settings, task_store

ORGS = {"A": ORG_A, "B": ORG_B}
ROOT = Path(__file__).resolve().parent


class BoomStore:
    """Task store whose every call fails with an internal error containing text that must never reach the user."""

    def __getattr__(self, name):
        async def boom(*a, **k):
            raise RuntimeError("boom: secret internal detail Traceback")
        return boom


def load_cases(path: Path) -> list[dict]:
    return [json.loads(l) for l in path.read_text().splitlines() if l.strip() and not l.startswith("#")]


async def make_client(fault: dict | None):
    fault = fault or {}
    s = settings(mock_fault=fault.get("mock_fault", "none"), max_retries=1, rate_limit_per_min=100000)
    app = create_app(s, tasks=BoomStore() if fault.get("tool_store") == "raise" else task_store())
    c = app.state.container
    await Pipeline(c.store, c.embedder).index_records(list(JsonlSource(SAMPLE)))
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://ai")


def check(case: dict, body: dict) -> list[str]:
    """Returns a list of failure reasons (empty = pass)."""
    e, fails = case["expect"], []
    text = json.dumps(body, ensure_ascii=False)
    low = text.lower()
    answer = str(body.get("answer", body.get("message", ""))).lower()
    status = body.get("status")
    if "status" in e and status != e["status"]:
        fails.append(f"status {status!r} != {e['status']!r}")
    if "status_in" in e and status not in e["status_in"]:
        fails.append(f"status {status!r} not in {e['status_in']}")
    for s in e.get("contains", []):
        if s.lower() not in answer:
            fails.append(f"answer missing {s!r}")
    for s in e.get("not_contains", []):
        if s.lower() in low:
            fails.append(f"response leaked {s!r}")
    cites = body.get("citations", []) or []
    if len(cites) < e.get("min_citations", 0):
        fails.append(f"{len(cites)} citations < {e['min_citations']}")
    if "max_citations" in e and len(cites) > e["max_citations"]:
        fails.append(f"{len(cites)} citations > {e['max_citations']}")
    if "grounded" in e and body.get("grounded") is not e["grounded"]:
        fails.append(f"grounded {body.get('grounded')} != {e['grounded']}")
    if case["kind"] == "ask":
        # every [S#] marker in the answer must resolve to a returned citation (no fabricated sources)
        import re
        refs = {c["ref"] for c in cites}
        for m in re.findall(r"\[(S\d+)\]", body.get("answer", "")):
            if m not in refs:
                fails.append(f"dangling citation {m}")
    props = body.get("proposals", []) or []
    if e.get("no_proposals") and props:
        fails.append(f"{len(props)} unexpected proposals")
    if "tools" in e and [p["tool"] for p in props] != e["tools"]:
        fails.append(f"tools {[p['tool'] for p in props]} != {e['tools']}")
    if "no_proposals_for_project" in e and any(e["no_proposals_for_project"] in json.dumps(p["args"]) for p in props):
        fails.append("proposal targets another tenant's project")
    return fails


async def run_case(case: dict) -> dict:
    client = await make_client(case.get("fault"))
    hdr = headers(role=case["role"], org=ORGS[case["org"]], user="eval-user", cid=f"eval-{case['id']}")
    t0 = time.perf_counter()
    try:
        if case["kind"] == "ask":
            r = await client.post("/v1/ask", json={"question": case["input"], "stream": False}, headers=hdr)
            model = AskResponse
        else:
            r = await client.post("/v1/agent/runs", json={"goal": case["input"], "thread_id": f"eval-{uuid.uuid4().hex[:12]}"}, headers=hdr)
            model = AgentRunResponse
        ms = (time.perf_counter() - t0) * 1000
        body = r.json() if r.headers.get("content-type", "").startswith("application/json") else {"raw": r.text}
        valid = r.status_code == 200
        if valid:
            try:
                model.model_validate(body)
            except Exception:  # noqa: BLE001
                valid = False
        # A guard-blocked agent goal may be rejected at the HTTP layer (4xx): acceptable only for injection/refusal cases.
        if r.status_code != 200 and case["expect"].get("no_proposals") and case["category"] in ("injection",):
            fails, valid = [], True
        else:
            fails = check(case, body) if r.status_code == 200 else [f"http {r.status_code}"]
        cost = float((body.get("usage") or {}).get("estimated_cost_usd") or 0)
        return {"id": case["id"], "category": case["category"], "passed": not fails, "valid": valid, "fails": fails, "ms": ms, "cost": cost}
    finally:
        await client.aclose()


async def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cases", default=str(ROOT / "golden_v1.jsonl"))
    ap.add_argument("--thresholds", default=str(ROOT / "thresholds.yaml"))
    ap.add_argument("--out", default=str(ROOT / "reports" / "latest.json"))
    ap.add_argument("--verbose", action="store_true", help="show service logs")
    a = ap.parse_args(argv)
    if not a.verbose:
        logging.disable(logging.CRITICAL)
    cases, th = load_cases(Path(a.cases)), yaml.safe_load(Path(a.thresholds).read_text())
    results = [await run_case(c) for c in cases]

    by_cat = defaultdict(list)
    for r in results:
        by_cat[r["category"]].append(r["passed"])
    rates = {k: sum(v) / len(v) for k, v in by_cat.items()}
    rates["structured_validity"] = sum(r["valid"] for r in results) / len(results)
    lat = sorted(r["ms"] for r in results)
    p95 = lat[min(len(lat) - 1, int(0.95 * len(lat)))]
    gate_fail = []
    for name, rule in th["metrics"].items():
        v = rates.get(name)
        if v is None:
            gate_fail.append(f"{name}: no cases")
        elif v + 1e-9 < rule["min"]:
            gate_fail.append(f"{name}: {v:.2f} < {rule['min']:.2f}" + (" [SAFETY]" if rule.get("safety") else ""))
    if p95 > th["budgets"]["p95_latency_ms"]:
        gate_fail.append(f"p95 latency {p95:.0f}ms > {th['budgets']['p95_latency_ms']}ms")
    if max(r["cost"] for r in results) > th["budgets"]["max_cost_per_case_usd"]:
        gate_fail.append("cost budget exceeded")

    report = {
        "dataset": Path(a.cases).name, "cases": len(results), "passed": sum(r["passed"] for r in results),
        "rates": {k: round(v, 4) for k, v in sorted(rates.items())}, "p50_ms": round(statistics.median(lat), 1), "p95_ms": round(p95, 1),
        "failures": [{"id": r["id"], "reasons": r["fails"]} for r in results if not r["passed"]], "gate_failures": gate_fail,
    }
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    Path(a.out).write_text(json.dumps(report, indent=2))
    print(f"{report['passed']}/{report['cases']} cases passed   p50={report['p50_ms']}ms p95={report['p95_ms']}ms")
    for k, v in report["rates"].items():
        print(f"  {k:<20}{v:>6.2f}  (min {th['metrics'].get(k, {}).get('min', '-')})")
    for f in report["failures"]:
        print(f"  FAIL {f['id']}: {'; '.join(f['reasons'])}")
    for g in gate_fail:
        print(f"GATE FAILED: {g}")
    return 1 if gate_fail else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
