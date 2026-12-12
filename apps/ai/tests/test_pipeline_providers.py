import json
from datetime import datetime, timezone

import pytest

from app.embeddings import HashingEmbedder
from app.providers.base import Completion, CompletionRequest, ChatMessage, MidStreamFailure, ProviderError, ProviderUnavailable, StreamEvent, TokenUsage
from app.providers.chain import ProviderChain
from app.providers.mock import MockProvider
from app.retrieval.memory import MemoryVectorStore
from app.schemas import IndexReport
from pipeline.models import SourceRecord
from pipeline.run import Pipeline
from pipeline.sources import JsonlSource
from tests.conftest import ORG_A, SAMPLE


def rec(n=1, body="Hello world about payments.", roles=("team_member",), **kw):
    d = dict(organisation_id=ORG_A, source_type="task", source_id=f"cccccccc-0000-4000-8000-{n:012d}", title=f"T{n}", body=body,
             allowed_roles=list(roles), source_ref=f"/tasks?task={n}")
    d.update(kw)
    return SourceRecord(**d)


async def noop(_):
    return None


class FlakyEmbedder(HashingEmbedder):
    def __init__(self, fail_times=0, code="throttled", retryable=True):
        super().__init__()
        self.fail_times, self.code, self.retryable, self.calls = fail_times, code, retryable, 0

    async def embed(self, texts):
        self.calls += 1
        if self.calls <= self.fail_times:
            raise ProviderError(self.code, retryable=self.retryable, retry_after_s=1)
        return await super().embed(texts)


# ---------------- pipeline
async def test_sample_dataset_counts_are_stable():
    src = JsonlSource(SAMPLE)
    r = await Pipeline(MemoryVectorStore(), HashingEmbedder()).index_records(list(src))
    assert (r.indexed, r.duplicates, r.skipped_empty, r.deleted, r.failed) == (13, 1, 1, 1, 0)
    assert [q.reason for q in src.quarantine] == ["invalid_json", "invalid_fields:allowed_roles", "invalid_fields:source_ref"]


async def test_rerun_is_idempotent_and_does_not_duplicate():
    store, emb = MemoryVectorStore(), HashingEmbedder()
    first = await Pipeline(store, emb).index_records(list(JsonlSource(SAMPLE)))
    snapshot = {k: [cid for cid, _c in v["chunks"]] for k, v in store._docs.items()}
    second = await Pipeline(store, emb).index_records(list(JsonlSource(SAMPLE)))
    assert second.indexed == 0 and second.skipped_unchanged == first.indexed
    # nothing was rewritten: same documents, same chunk ids, no growth
    assert {k: [cid for cid, _c in v["chunks"]] for k, v in store._docs.items()} == snapshot


async def test_changed_source_is_reindexed_and_old_text_disappears():
    store, emb = MemoryVectorStore(), HashingEmbedder()
    p = Pipeline(store, emb)
    await p.index_records([rec(body="The launch date is March.")])
    r = await p.index_records([rec(body="The launch date moved to June.")])
    assert r.indexed == 1
    v = (await emb.embed(["launch date"]))[0]
    hits = await store.search(organisation_id=ORG_A, role="team_member", vector=v, k=5, min_score=0.0, project_id=None, embedding_version=emb.version)
    assert hits and all("March" not in h.content for h in hits) and any("June" in h.content for h in hits)


async def test_access_scope_change_triggers_reindex():
    store, emb = MemoryVectorStore(), HashingEmbedder()
    p = Pipeline(store, emb)
    await p.index_records([rec(roles=("team_member", "organisation_owner"))])
    assert (await p.index_records([rec(roles=("organisation_owner",))])).indexed == 1


async def test_new_embedding_version_forces_reindex():
    store = MemoryVectorStore()
    await Pipeline(store, HashingEmbedder(256, "hash-v1")).index_records([rec()])
    assert (await Pipeline(store, HashingEmbedder(256, "hash-v2")).index_records([rec()])).indexed == 1


async def test_throttling_is_retried_then_succeeds():
    emb = FlakyEmbedder(fail_times=2)
    r = await Pipeline(MemoryVectorStore(), emb, sleep=noop, backoff_base_s=0).index_records([rec()])
    assert r.indexed == 1 and r.retried == 2 and r.failed == 0


async def test_persistent_failure_is_partial_and_resumable(tmp_path):
    store = MemoryVectorStore()
    report = tmp_path / "r.json"
    down = FlakyEmbedder(fail_times=999)
    r1 = await Pipeline(store, down, sleep=noop, max_retries=1, backoff_base_s=0, report_path=str(report)).index_records([rec(1), rec(2)])
    assert r1.failed == 2 and r1.indexed == 0
    saved = json.loads(report.read_text())
    assert saved["status"] == "partial" and len(saved["failures"]) == 2 and "Hello" not in report.read_text()
    # provider recovers; re-running does only the missing work
    r2 = await Pipeline(store, HashingEmbedder()).index_records([rec(1), rec(2)])
    assert r2.indexed == 2 and r2.failed == 0


async def test_non_retryable_failure_does_not_retry():
    emb = FlakyEmbedder(fail_times=5, code="rejected_400", retryable=False)
    r = await Pipeline(MemoryVectorStore(), emb, sleep=noop).index_records([rec()])
    assert r.failed == 1 and emb.calls == 1


async def test_secrets_never_enter_the_index():
    store, emb = MemoryVectorStore(), HashingEmbedder()
    await Pipeline(store, emb).index_records([rec(body="Deploy key is sk-abcdefghijklmnopqrstuvwx for staging.")])
    texts = [c.content for v in store._docs.values() for _id, c in v["chunks"]]
    assert texts and all("sk-abcdef" not in t for t in texts)


async def test_deleted_record_purges_content():
    store, emb = MemoryVectorStore(), HashingEmbedder()
    p = Pipeline(store, emb)
    await p.index_records([rec()])
    await p.index_records([rec(deleted=True)])
    entry = next(iter(store._docs.values()))
    assert entry["deleted"] and entry["chunks"] == []


async def test_retention_expiry_excludes_content():
    store, emb = MemoryVectorStore(), HashingEmbedder()
    await Pipeline(store, emb).index_records([rec(body="Temporary note about payments.", retention_days=1)])
    key = next(iter(store._docs))
    doc = store._docs[key]["doc"]
    doc.retention_until = datetime(2020, 1, 1, tzinfo=timezone.utc)
    v = (await emb.embed(["temporary note payments"]))[0]
    assert await store.search(organisation_id=ORG_A, role="team_member", vector=v, k=5, min_score=0, project_id=None, embedding_version=emb.version) == []


def test_source_ref_must_be_internal_and_roles_known():
    for bad in ("https://x.example", "//x.example", "javascript:alert(1)"):
        with pytest.raises(ValueError):
            rec(source_ref=bad)
    with pytest.raises(ValueError):
        rec(roles=("root",))


# ---------------- provider chain
class Stub:
    def __init__(self, name, fail=None, text="ok", stream_parts=None, fail_after=None):
        self.name, self.model, self.fail, self.text, self.calls = name, "m", fail, text, 0
        self.stream_parts, self.fail_after = stream_parts or ["a ", "b"], fail_after

    async def complete(self, req):
        self.calls += 1
        if self.fail:
            raise ProviderError(self.fail, retryable=True)
        return Completion(self.text, TokenUsage(1, 1), self.name, "m")

    async def stream(self, req):
        self.calls += 1
        if self.fail and self.fail_after is None:
            raise ProviderError(self.fail, retryable=True)
        for i, part in enumerate(self.stream_parts):
            if self.fail_after is not None and i >= self.fail_after:
                raise ProviderError(self.fail or "unavailable", retryable=True)
            yield StreamEvent(text=part)
        yield StreamEvent(usage=TokenUsage(1, 1))


def chain(*providers, **kw):
    d = dict(timeout_s=1, max_retries=1, backoff_base_s=0, backoff_cap_s=0, breaker_failures=2, breaker_reset_s=60, sleep=noop)
    d.update(kw)
    return ProviderChain(list(providers), **d)


REQ = CompletionRequest([ChatMessage("user", "hi")])


async def test_chain_falls_back_and_flags_it():
    primary, backup = Stub("p", fail="unavailable"), Stub("b")
    res = await chain(primary, backup).complete(REQ)
    assert res.provider == "b" and res.fallback_used and primary.calls == 2  # 1 try + 1 bounded retry


async def test_chain_all_down_raises_unavailable():
    with pytest.raises(ProviderUnavailable):
        await chain(Stub("p", fail="unavailable")).complete(REQ)


async def test_circuit_opens_and_skips_failing_provider():
    primary, backup = Stub("p", fail="unavailable"), Stub("b")
    ch = chain(primary, backup)
    await ch.complete(REQ); await ch.complete(REQ)
    calls = primary.calls
    await ch.complete(REQ)
    assert primary.calls == calls and ch.status()["p:m"] == "open"


async def test_stream_fallback_before_first_token_and_midstream_failure_surfaced():
    ch = chain(Stub("p", fail="unavailable"), Stub("b"))
    parts = [e.text async for e in ch.stream(REQ) if e.text]
    assert "".join(parts) == "a b"
    broken = chain(Stub("p", fail="unavailable", fail_after=1), Stub("b"))
    with pytest.raises(MidStreamFailure):
        _ = [e async for e in broken.stream(REQ)]


async def test_mock_provider_is_deterministic():
    m = MockProvider()
    a = await m.complete(CompletionRequest([ChatMessage("user", '<source id="S1" type="t" title="x">Blocked until security approves.</source>\nQuestion (data): why blocked until security?')]))
    b = await m.complete(CompletionRequest([ChatMessage("user", '<source id="S1" type="t" title="x">Blocked until security approves.</source>\nQuestion (data): why blocked until security?')]))
    assert a.text == b.text and "[S1]" in a.text
