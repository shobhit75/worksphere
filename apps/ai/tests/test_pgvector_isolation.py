"""Isolation proofs against a REAL PostgreSQL + pgvector (not the in-memory double).

Run:  RUN_DB_TESTS=true AI_TEST_ADMIN_URL=postgres://... AI_TEST_AI_URL=postgres://atlas_ai:... pytest -m db
The database must already be migrated (npm run migrate in apps/api). CI does this in its db job.
"""
import os
import uuid

import psycopg
import pytest

from app.agent.checkpoint import PgCheckpointer, ThreadOwnershipError
from app.agent.state import AgentState
from app.embeddings import HashingEmbedder
from app.retrieval.base import ChunkRecord, DocumentRecord
from app.retrieval.pgvector import PgVectorStore
from pipeline.run import Pipeline
from pipeline.sources import PgSource

pytestmark = [pytest.mark.db, pytest.mark.skipif(os.getenv("RUN_DB_TESTS") != "true", reason="set RUN_DB_TESTS=true with a pgvector database")]

ADMIN = os.getenv("AI_TEST_ADMIN_URL", "postgres://atlas:atlas_dev_password@localhost:5433/atlas_test")
AI_URL = os.getenv("AI_TEST_AI_URL", "postgres://atlas_ai:atlas_ai_dev_password@localhost:5433/atlas_test")
EMB = HashingEmbedder()


@pytest.fixture
def orgs():
    ids = [str(uuid.uuid4()), str(uuid.uuid4())]
    with psycopg.connect(ADMIN, autocommit=True) as c:
        for i, oid in enumerate(ids):
            c.execute("INSERT INTO organisations (id, name, slug) VALUES (%s, %s, %s)", (oid, f"T{i}", f"t-{oid[:8]}"))
    yield ids
    with psycopg.connect(ADMIN, autocommit=True) as c:
        c.execute("DELETE FROM organisations WHERE id = ANY(%s::uuid[])", (ids,))


@pytest.fixture
async def store():
    s = PgVectorStore(AI_URL, mode="exact", dim=256)
    await s.open()
    yield s
    await s.close()


async def put(store, org, text, roles=("team_member",), source_id=None, **kw):
    sid = source_id or str(uuid.uuid4())
    vec = (await EMB.embed([text]))[0]
    doc = DocumentRecord(org, "knowledge", sid, f"/knowledge/{sid}", text[:40], tuple(roles), uuid.uuid4().hex, EMB.version, **kw)
    await store.upsert_document(doc, [ChunkRecord(0, text, uuid.uuid4().hex, 5, vec)])
    return sid


async def q(store, org, role, text, **kw):
    vec = (await EMB.embed([text]))[0]
    return await store.search(organisation_id=org, role=role, vector=vec, k=10, min_score=0.0, project_id=None,
                              embedding_version=kw.pop("version", EMB.version), **kw)


async def test_other_tenant_content_is_never_returned(store, orgs):
    a, b = orgs
    sa = await put(store, a, "the quarterly payment webhook plan for tenant a")
    sb = await put(store, b, "the quarterly payment webhook plan for tenant b")
    got_a = {h.source_id for h in await q(store, a, "team_member", "quarterly payment webhook plan")}
    got_b = {h.source_id for h in await q(store, b, "team_member", "quarterly payment webhook plan")}
    assert got_a == {sa} and got_b == {sb}


async def test_unauthorised_role_is_excluded(store, orgs):
    a, _ = orgs
    sid = await put(store, a, "owner only acquisition memo", roles=("organisation_owner",))
    assert await q(store, a, "team_member", "acquisition memo") == []
    assert await q(store, a, "auditor", "acquisition memo") == []
    assert [h.source_id for h in await q(store, a, "organisation_owner", "acquisition memo")] == [sid]


async def test_revoked_deleted_and_expired_content_is_excluded(store, orgs):
    a, _ = orgs
    from datetime import datetime, timedelta, timezone
    rv = await put(store, a, "revoked handbook page")
    dl = await put(store, a, "deleted handbook page")
    ex = await put(store, a, "expired handbook page", retention_until=datetime.now(timezone.utc) - timedelta(days=1))
    ok = await put(store, a, "current handbook page")
    assert {h.source_id for h in await q(store, a, "team_member", "handbook page")} == {rv, dl, ok}  # expired already gone
    await store.revoke(a, "knowledge", rv)
    await store.mark_deleted(a, "knowledge", dl)
    assert {h.source_id for h in await q(store, a, "team_member", "handbook page")} == {ok}
    assert ex not in {h.source_id for h in await q(store, a, "team_member", "handbook page")}
    # deletion purges the text itself, leaving only a tombstone
    with psycopg.connect(ADMIN) as c:
        n = c.execute("SELECT count(*) FROM ai_chunks WHERE organisation_id = %s AND content LIKE %s", (a, "deleted handbook%")).fetchone()[0]
    assert n == 0


async def test_other_embedding_version_is_excluded(store, orgs):
    a, _ = orgs
    await put(store, a, "versioned content about ledgers")
    assert await q(store, a, "team_member", "ledgers", version="some-other-model-256") == []


async def test_rls_fails_closed_and_isolates_even_without_a_where_clause(store, orgs):
    a, b = orgs
    await put(store, a, "row a")
    await put(store, b, "row b")
    async with store.pool.connection() as conn:
        # No tenant context at all: the service role sees NOTHING.
        assert (await (await conn.execute("SELECT count(*) FROM ai_chunks")).fetchone())[0] == 0
        assert (await (await conn.execute("SELECT count(*) FROM ai_documents")).fetchone())[0] == 0
    async with store.pool.connection() as conn:
        async with conn.transaction():
            await conn.execute("SELECT set_config('app.org_id', %s, true)", (a,))
            # a deliberately buggy, unfiltered query still only sees tenant A
            rows = await (await conn.execute("SELECT DISTINCT organisation_id::text FROM ai_chunks")).fetchall()
            assert rows == [(a,)]
            # and cannot write into tenant B
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                await conn.execute("INSERT INTO ai_documents (organisation_id, source_type, source_id, source_ref, title, allowed_roles, content_hash, embedding_version) "
                                   "VALUES (%s,'knowledge',gen_random_uuid(),'/x','t',ARRAY['team_member'],'h','v')", (b,))


async def test_service_role_is_least_privilege(store, orgs):
    async with store.pool.connection() as conn:
        for table in ("users", "organisations", "audit_logs", "refresh_tokens", "webhook_endpoints", "memberships", "ai_requests", "ai_action_proposals", "ai_messages"):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                await conn.execute(f"SELECT 1 FROM {table} LIMIT 1")
            await conn.rollback()
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            await conn.execute("UPDATE tasks SET title = 'x'")


async def test_reindex_when_source_changes_and_when_deleted(store, orgs):
    a, _ = orgs
    pid, tid = str(uuid.uuid4()), str(uuid.uuid4())
    with psycopg.connect(ADMIN, autocommit=True) as c:
        c.execute("INSERT INTO projects (id, organisation_id, name, slug) VALUES (%s,%s,'Apollo','apollo')", (pid, a))
        c.execute("INSERT INTO tasks (id, organisation_id, project_id, title, description, status, priority) VALUES (%s,%s,%s,'Draft the zebra report','first version','todo','low')", (tid, a, pid))
    pipe, src = Pipeline(store, EMB), PgSource(store.pool)
    r1 = await pipe.sync_org(a, src)
    assert r1.indexed >= 2 and r1.failed == 0
    assert (await pipe.sync_org(a, src)).indexed == 0  # unchanged -> nothing to do
    assert any("zebra" in h.content for h in await q(store, a, "team_member", "zebra report"))

    with psycopg.connect(ADMIN, autocommit=True) as c:
        c.execute("UPDATE tasks SET title = 'Draft the giraffe report', description = 'second version' WHERE id = %s", (tid,))
    assert (await pipe.sync_org(a, src)).indexed == 1
    hits = await q(store, a, "team_member", "report")
    assert any("giraffe" in h.content for h in hits) and not any("zebra" in h.content for h in hits)

    with psycopg.connect(ADMIN, autocommit=True) as c:
        c.execute("DELETE FROM tasks WHERE id = %s", (tid,))
    r = await pipe.sync_org(a, src)
    assert r.deleted >= 1
    assert not any("giraffe" in h.content for h in await q(store, a, "team_member", "giraffe report"))


async def test_ann_mode_smoke(orgs):
    a, b = orgs
    s = PgVectorStore(AI_URL, mode="ann", dim=256)
    await s.open()
    try:
        sa = await put(s, a, "ann mode content for a")
        await put(s, b, "ann mode content for b")
        assert {h.source_id for h in await q(s, a, "team_member", "ann mode content")} == {sa}
    finally:
        await s.close()


async def test_checkpoint_threads_cannot_cross_tenants(store, orgs):
    a, b = orgs
    with psycopg.connect(ADMIN, autocommit=True) as c:
        ua, ub = str(uuid.uuid4()), str(uuid.uuid4())
        for u in (ua, ub):
            c.execute("INSERT INTO users (id, email, password_hash, name) VALUES (%s,%s,'x','U')", (u, f"{u}@t.example"))
    cp = PgCheckpointer(store.pool)
    mk = lambda org, user: AgentState(thread_id="shared-thread", organisation_id=org, user_id=user, role="team_member", correlation_id="c", goal="g")
    await cp.save(mk(a, ua))
    with pytest.raises(ThreadOwnershipError):
        await cp.save(mk(b, ub))
    assert await cp.load("shared-thread", b) is None
    assert (await cp.load("shared-thread", a)).organisation_id == a
    with psycopg.connect(ADMIN, autocommit=True) as c:
        c.execute("DELETE FROM users WHERE id = ANY(%s::uuid[])", ([ua, ub],))
