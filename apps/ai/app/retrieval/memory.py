"""In-memory vector store with the SAME visibility rules as the SQL implementation."""
from __future__ import annotations

import math
import uuid
from datetime import datetime, timezone

from .base import ChunkRecord, DocumentRecord, IndexedDoc, RetrievedChunk


def _cos(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


class MemoryVectorStore:
    def __init__(self) -> None:
        self._docs: dict[tuple[str, str, str], dict] = {}

    async def ping(self) -> bool:
        return True

    async def upsert_document(self, doc: DocumentRecord, chunks: list[ChunkRecord]) -> None:
        key = (doc.organisation_id, doc.source_type, doc.source_id)
        existing = self._docs.get(key)
        doc_id = existing["id"] if existing else str(uuid.uuid4())
        self._docs[key] = {
            "id": doc_id, "doc": doc, "deleted": False, "revoked": doc.revoked,
            "chunks": [(str(uuid.uuid4()), c) for c in chunks],  # replace-all = re-index
        }

    async def indexed_documents(self, organisation_id: str, source_type: str) -> dict[str, IndexedDoc]:
        return {
            k[2]: IndexedDoc(v["doc"].content_hash, v["doc"].embedding_version, v["doc"].allowed_roles, v["deleted"], v["revoked"])
            for k, v in self._docs.items() if k[0] == organisation_id and k[1] == source_type
        }

    async def mark_deleted(self, organisation_id: str, source_type: str, source_id: str) -> None:
        entry = self._docs.get((organisation_id, source_type, source_id))
        if entry:
            entry["deleted"] = True
            entry["chunks"] = []  # content is purged, tombstone kept

    async def revoke(self, organisation_id: str, source_type: str, source_id: str) -> None:
        entry = self._docs.get((organisation_id, source_type, source_id))
        if entry:
            entry["revoked"] = True

    async def search(self, *, organisation_id: str, role: str, vector: list[float], k: int, min_score: float,
                     project_id: str | None, embedding_version: str) -> list[RetrievedChunk]:
        now = datetime.now(timezone.utc)
        out: list[RetrievedChunk] = []
        for (org, _t, _s), entry in self._docs.items():
            doc: DocumentRecord = entry["doc"]
            if org != organisation_id or entry["deleted"] or entry["revoked"]:
                continue
            if role not in doc.allowed_roles or doc.embedding_version != embedding_version:
                continue
            if doc.retention_until and doc.retention_until <= now:
                continue
            if project_id and doc.project_id != project_id:
                continue
            for chunk_id, chunk in entry["chunks"]:
                score = _cos(vector, chunk.embedding)
                if score >= min_score:
                    out.append(RetrievedChunk(chunk_id, entry["id"], doc.source_type, doc.source_id, doc.source_ref, doc.title, chunk.content, score))
        out.sort(key=lambda c: -c.score)
        return out[:k]
