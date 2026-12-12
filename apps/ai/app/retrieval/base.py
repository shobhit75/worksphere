"""Vector-store boundary. The in-memory and pgvector implementations share one contract test-suite."""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Protocol


@dataclass
class DocumentRecord:
    organisation_id: str
    source_type: str
    source_id: str
    source_ref: str
    title: str
    allowed_roles: tuple[str, ...]
    content_hash: str
    embedding_version: str
    project_id: str | None = None
    retention_until: datetime | None = None
    revoked: bool = False


@dataclass
class ChunkRecord:
    index: int
    content: str
    content_hash: str
    token_count: int
    embedding: list[float] = field(repr=False)


@dataclass
class RetrievedChunk:
    chunk_id: str
    document_id: str
    source_type: str
    source_id: str
    source_ref: str
    title: str
    content: str
    score: float


@dataclass
class IndexedDoc:
    content_hash: str
    embedding_version: str
    allowed_roles: tuple[str, ...]
    deleted: bool
    revoked: bool


class VectorStore(Protocol):
    async def search(self, *, organisation_id: str, role: str, vector: list[float], k: int, min_score: float,
                     project_id: str | None, embedding_version: str) -> list[RetrievedChunk]: ...

    async def upsert_document(self, doc: DocumentRecord, chunks: list[ChunkRecord]) -> None: ...

    async def indexed_documents(self, organisation_id: str, source_type: str) -> dict[str, IndexedDoc]: ...

    async def mark_deleted(self, organisation_id: str, source_type: str, source_id: str) -> None: ...

    async def revoke(self, organisation_id: str, source_type: str, source_id: str) -> None: ...

    async def ping(self) -> bool: ...
