"""Idempotent, resumable knowledge pipeline.

validate -> normalise -> dedupe -> change-detect -> chunk -> embed (batched, throttle-aware retries)
-> upsert (replace-all per document = re-index) -> detect deletions

Idempotency/resume: the vector store IS the checkpoint. A record is skipped when its content hash
(title + body + access scope + project + route) and embedding version already match, so re-running
after a crash or a partial failure only does the remaining work and never duplicates anything.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import logging
import os
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable, Iterable

from app import metrics
from app.chunking import chunk_text, content_hash, estimate_tokens
from app.logging_setup import log, setup_logging
from app.providers.base import ProviderError
from app.redaction import normalise_text, redact_secrets
from app.resilience import retry_async
from app.retrieval.base import ChunkRecord, DocumentRecord, VectorStore
from app.schemas import IndexReport

from .models import SourceRecord

logger = logging.getLogger("ai.pipeline")


class Pipeline:
    def __init__(self, store: VectorStore, embedder, *, batch_size: int = 32, max_retries: int = 4,
                 backoff_base_s: float = 0.5, backoff_cap_s: float = 8.0, report_path: str | None = None,
                 sleep: Callable[[float], Awaitable[None]] = asyncio.sleep, redact: bool = True):
        self.store, self.embedder = store, embedder
        self.batch_size, self.max_retries = batch_size, max_retries
        self.base, self.cap, self.report_path, self._sleep, self.redact = backoff_base_s, backoff_cap_s, report_path, sleep, redact
        self.failures: list[dict[str, str]] = []

    # --------------------------------------------------------------------- helpers
    @staticmethod
    def doc_hash(r: SourceRecord, body: str) -> str:
        return content_hash("\x1f".join([r.title, body, ",".join(r.allowed_roles), str(r.project_id or ""), r.source_ref]))

    def _prepare(self, r: SourceRecord) -> str:
        body = normalise_text(r.body)
        return redact_secrets(body) if self.redact else body  # secrets never enter the index

    async def _embed(self, texts: list[str], report: IndexReport) -> list[list[float]]:
        def count(_n: int, _e: Exception) -> None:
            report.retried += 1

        return await retry_async(
            lambda: self.embedder.embed(texts), attempts=self.max_retries, base_s=self.base, cap_s=self.cap,
            is_retryable=lambda e: isinstance(e, ProviderError) and e.retryable, on_retry=count, sleep=self._sleep,
        )

    def _write_report(self, report: IndexReport, status: str) -> None:
        if not self.report_path:
            return
        payload = {"status": status, "updated_at": datetime.now(timezone.utc).isoformat(), "embedding_version": self.embedder.version,
                   "report": report.model_dump(), "failures": self.failures[-50:]}
        tmp = tempfile.NamedTemporaryFile("w", delete=False, dir=str(Path(self.report_path).parent), suffix=".tmp")
        json.dump(payload, tmp, indent=2)
        tmp.close()
        os.replace(tmp.name, self.report_path)  # atomic: a reader never sees a half-written report

    # --------------------------------------------------------------------- main entry
    async def index_records(self, records: Iterable[SourceRecord], report: IndexReport | None = None) -> IndexReport:
        report = report or IndexReport()
        indexed_cache: dict[tuple[str, str], dict] = {}
        seen_in_run: dict[tuple[str, str, str], str] = {}
        seen_knowledge_bodies: set[tuple[str, str]] = set()
        batch: list[tuple[SourceRecord, str, str, list[str]]] = []

        async def flush() -> None:
            if not batch:
                return
            await self._flush(batch, report)
            batch.clear()
            self._write_report(report, "running")

        for r in records:
            report.seen += 1
            org, t, sid = str(r.organisation_id), r.source_type, str(r.source_id)
            if r.deleted:
                await self.store.mark_deleted(org, t, sid)
                report.deleted += 1
                metrics.INDEX_DOCS.labels("deleted").inc()
                continue
            body = self._prepare(r)
            chunks = chunk_text(body)
            if not chunks:
                report.skipped_empty += 1
                metrics.INDEX_DOCS.labels("empty").inc()
                continue
            h = self.doc_hash(r, body)
            key = (org, t, sid)
            if seen_in_run.get(key) == h:
                report.duplicates += 1  # duplicate event for the same source and content
                continue
            seen_in_run[key] = h
            if t == "knowledge":
                bk = (org, content_hash(body))
                if bk in seen_knowledge_bodies:
                    report.duplicates += 1  # same document uploaded twice under different ids
                    continue
                seen_knowledge_bodies.add(bk)
            cache = indexed_cache.get((org, t))
            if cache is None:
                cache = indexed_cache[(org, t)] = await self.store.indexed_documents(org, t)
            existing = cache.get(sid)
            if (existing and not existing.deleted and existing.revoked == r.revoked and existing.content_hash == h
                    and existing.embedding_version == self.embedder.version):
                report.skipped_unchanged += 1
                metrics.INDEX_DOCS.labels("unchanged").inc()
                continue
            batch.append((r, body, h, chunks))
            if len(batch) >= self.batch_size:
                await flush()
        await flush()
        self._write_report(report, "complete" if report.failed == 0 else "partial")
        return report

    async def _flush(self, batch: list, report: IndexReport) -> None:
        texts = [c for _r, _b, _h, chunks in batch for c in chunks]
        try:
            vectors = await self._embed(texts, report)
        except Exception as exc:  # noqa: BLE001 - whole batch failed after bounded retries; keep going
            code = getattr(exc, "code", type(exc).__name__)
            for r, *_ in batch:
                report.failed += 1
                self.failures.append({"source_type": r.source_type, "source_id": str(r.source_id), "error": str(code)})
                metrics.INDEX_DOCS.labels("failed").inc()
            log(logger, logging.ERROR, "batch_failed", docs=len(batch), error=str(code))
            return
        pos = 0
        for r, _body, h, chunks in batch:
            vecs = vectors[pos:pos + len(chunks)]
            pos += len(chunks)
            doc = DocumentRecord(
                organisation_id=str(r.organisation_id), source_type=r.source_type, source_id=str(r.source_id),
                source_ref=r.source_ref, title=r.title, allowed_roles=tuple(r.allowed_roles), content_hash=h,
                embedding_version=self.embedder.version, project_id=str(r.project_id) if r.project_id else None,
                retention_until=(datetime.now(timezone.utc) + timedelta(days=r.retention_days)) if r.retention_days else None,
                revoked=r.revoked,
            )
            recs = [ChunkRecord(i, c, content_hash(c), estimate_tokens(c), v) for i, (c, v) in enumerate(zip(chunks, vecs))]
            try:
                await self.store.upsert_document(doc, recs)
                report.indexed += 1
                metrics.INDEX_DOCS.labels("indexed").inc()
            except Exception as exc:  # noqa: BLE001
                report.failed += 1
                self.failures.append({"source_type": r.source_type, "source_id": str(r.source_id), "error": type(exc).__name__})
                metrics.INDEX_DOCS.labels("failed").inc()

    # --------------------------------------------------------------------- DB sync helpers
    async def sync_org(self, org: str, source: Any) -> IndexReport:
        """Full sync of live tables for one organisation, including deletion detection."""
        report = IndexReport()
        seen: dict[str, set[str]] = {t: set() for t in source.TYPES}

        async def gen():
            async for rec in source.iter_org(org):
                seen[rec.source_type].add(str(rec.source_id))
                yield rec

        records = [r async for r in gen()]
        await self.index_records(records, report)
        for t in source.TYPES:
            for sid, doc in (await self.store.indexed_documents(org, t)).items():
                if sid not in seen[t] and not doc.deleted:
                    await self.store.mark_deleted(org, t, sid)
                    report.deleted += 1
        return report

    async def sync_one(self, org: str, source_type: str, source_id: str, source: Any) -> IndexReport:
        rec = await source.fetch_one(org, source_type, source_id)
        if rec is None:
            await self.store.mark_deleted(org, source_type, source_id)
            return IndexReport(seen=1, deleted=1)
        return await self.index_records([rec])


# ------------------------------------------------------------------------- CLI
async def _main(args: argparse.Namespace) -> int:
    from app.config import Settings
    from app.embeddings import build_embedder
    from app.retrieval.memory import MemoryVectorStore

    from .sources import JsonlSource, PgSource

    settings = Settings.from_env()
    setup_logging()
    embedder = build_embedder(settings)
    store: VectorStore
    pool = None
    if args.store == "pgvector":
        from app.retrieval.pgvector import PgVectorStore

        store = PgVectorStore(settings.database_url, mode=settings.vector_search_mode, dim=settings.embedding_dim)
        await store.open()
        pool = store.pool
    else:
        store = MemoryVectorStore()
    pipe = Pipeline(store, embedder, batch_size=args.batch_size, report_path=args.report)
    try:
        if args.source == "jsonl":
            src = JsonlSource(args.path)
            report = await pipe.index_records(list(src))
            report.malformed = len(src.quarantine)
            if args.quarantine:
                Path(args.quarantine).write_text("\n".join(q.model_dump_json() for q in src.quarantine))
        else:
            if pool is None:
                print("--source db requires --store pgvector", file=sys.stderr)
                return 1
            report = await pipe.sync_org(args.org, PgSource(pool))
        pipe._write_report(report, "complete" if report.failed == 0 else "partial")
        print(json.dumps(report.model_dump(), indent=2))
        return 0 if report.failed == 0 else 2
    finally:
        if pool is not None:
            await store.close()


def main() -> None:
    ap = argparse.ArgumentParser(description="WorkSphere knowledge pipeline")
    ap.add_argument("--source", choices=["jsonl", "db"], default="jsonl")
    ap.add_argument("--path", default="data/sample/worksphere_sample_v1.jsonl")
    ap.add_argument("--org")
    ap.add_argument("--store", choices=["memory", "pgvector"], default="memory")
    ap.add_argument("--batch-size", type=int, default=32)
    ap.add_argument("--report")
    ap.add_argument("--quarantine")
    sys.exit(asyncio.run(_main(ap.parse_args())))


if __name__ == "__main__":
    main()
