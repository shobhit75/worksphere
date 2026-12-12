import time
from pathlib import Path

import httpx
import pytest
from jose import jwt

from app.config import Settings
from app.main import create_app
from app.tools.store import MemoryTaskStore
from pipeline.run import Pipeline
from pipeline.sources import JsonlSource

SECRET = "test-secret-" + "x" * 32
ORG_A = "11111111-1111-4111-8111-111111111111"
ORG_B = "22222222-2222-4222-8222-222222222222"
P_A = "aaaaaaaa-0000-4000-8000-000000000001"
P_B = "bbbbbbbb-0000-4000-8000-000000000001"
SAMPLE = Path(__file__).resolve().parent.parent / "data" / "sample" / "worksphere_sample_v1.jsonl"


def make_token(role="team_member", org=ORG_A, user="user-1", cid="cid-test", ttl=60, secret=SECRET, aud="worksphere-ai", iss="worksphere-api"):
    now = int(time.time())
    return jwt.encode({"sub": user, "org": org, "role": role, "cid": cid, "iss": iss, "aud": aud, "iat": now, "exp": now + ttl}, secret, algorithm="HS256")


def headers(**kw):
    return {"authorization": f"Bearer {make_token(**kw)}"}


def settings(**kw) -> Settings:
    base = dict(env="test", service_secret=SECRET, backoff_base_s=0.0, backoff_cap_s=0.0, rate_limit_per_min=1000)
    base.update(kw)
    return Settings(**base)


def task_store() -> MemoryTaskStore:
    return MemoryTaskStore(
        projects=[
            {"id": P_A, "organisation_id": ORG_A, "name": "Apollo Launch", "status": "active"},
            {"id": P_B, "organisation_id": ORG_B, "name": "Zephyr Platform", "status": "active"},
        ],
        tasks=[
            {"id": "cccccccc-0000-4000-8000-000000000002", "organisation_id": ORG_A, "project_id": P_A, "title": "Fix payment webhook retry", "status": "in_progress", "priority": "urgent", "due_date": "2020-01-01"},
            {"id": "cccccccc-0000-4000-8000-000000000003", "organisation_id": ORG_A, "project_id": P_A, "title": "Design onboarding flow", "status": "todo", "priority": "medium", "due_date": None},
            {"id": "cccccccc-0000-4000-8000-000000000022", "organisation_id": ORG_B, "project_id": P_B, "title": "Globex merger plan", "status": "todo", "priority": "high", "due_date": None},
        ],
    )


async def build(**kw):
    """Returns (app, client, container) with the sample dataset indexed into the in-memory store."""
    s = settings(**kw)
    app = create_app(s, tasks=task_store())
    c = app.state.container
    src = JsonlSource(SAMPLE)
    await Pipeline(c.store, c.embedder).index_records(list(src))
    client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://ai")
    return app, client, c


@pytest.fixture
async def env():
    app, client, c = await build()
    yield client, c
    await client.aclose()
