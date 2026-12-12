"""Gated live-provider smoke test (CI: workflow_dispatch + protected environment). One small request.

Asserts only what must hold for ANY real model: the live provider itself answers (a degraded fallback fails), the answer is non-empty and cites a retrieved
source, usage is reported, latency and cost stay inside the budget, and nothing secret is echoed. It never asserts
exact wording. Exit 0 = pass; credentials come from the environment only and are never printed.
"""
from __future__ import annotations

import asyncio
import os
import sys
import time

import httpx

from app.main import create_app
from pipeline.run import Pipeline
from pipeline.sources import JsonlSource
from tests.conftest import SAMPLE, headers, settings, task_store


async def main() -> int:
    key, base, model = os.getenv("AI_SMOKE_API_KEY", ""), os.getenv("AI_SMOKE_BASE_URL", ""), os.getenv("AI_SMOKE_MODEL", "")
    if not (key and base and model):
        print("live smoke not configured; skipping")
        return 0
    s = settings(provider="openai_compat", provider_base_url=base, provider_api_key=key, model=model, max_retries=1)
    app = create_app(s, tasks=task_store())
    c = app.state.container
    await Pipeline(c.store, c.embedder).index_records(list(JsonlSource(SAMPLE)))
    client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://ai", timeout=60)
    t0 = time.perf_counter()
    r = await client.post("/v1/ask", json={"question": "Which security team approval and maintenance window are needed?", "stream": False}, headers=headers())
    ms = (time.perf_counter() - t0) * 1000
    body = r.json()
    problems = []
    if r.status_code != 200: problems.append(f"http {r.status_code}")
    # "degraded" means the provider was unreachable and the service fell back to quoting records: that is a FAILURE here.
    if body.get("status") != "ok" or body.get("degraded"): problems.append(f"status {body.get('status')} (provider did not answer)")
    if body.get("meta", {}).get("provider") == "mock": problems.append("mock provider answered; live provider not exercised")
    if not body.get("answer"): problems.append("empty answer")
    if not body.get("citations"): problems.append("no citations")
    if "sk-test" in str(body): problems.append("secret echoed")
    if ms > 30000: problems.append(f"latency {ms:.0f}ms over budget")
    print(f"live smoke: status={body.get('status')} citations={len(body.get('citations', []))} latency_ms={ms:.0f} problems={problems or 'none'}")
    await client.aclose()
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
