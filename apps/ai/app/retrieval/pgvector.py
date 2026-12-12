"""pgvector-backed store.

Tenant isolation is enforced three ways:
  1. every query filters on organisation_id (parameterised, from the verified service token),
  2. row-level security on ai_documents/ai_chunks keyed to `app.org_id`, set per transaction
     (the service connects as `atlas_ai`, which is not the table owner, so RLS applies;
     with no org set the policy yields NO rows),
  3. the role scope (`allowed_roles`) and lifecycle (deleted/revoked/retention) are filters
     in the same statement, so there is no post-filtering step that could be skipped.
"""
from __future__ import annotations

from contextlib import asynccontextmanager

from psycopg_pool import AsyncConnectionPool

from .base import ChunkRecord, DocumentRecord, IndexedDoc, RetrievedChunk

_VISIBLE = """
  c.organisation_id = %(org)s AND d.organisation_id = %(org)s
  AND %(role)s = ANY(c.allowed_roles) AND %(role)s = ANY(d.allowed_roles)
  AND c.deleted_at IS NULL AND d.deleted_at IS NULL
  AND c.revoked_at IS NULL AND d.revoked_at IS NULL
  AND (c.retention_until IS NULL OR c.retention_until > now())
  AND (d.retention_until IS NULL OR d.retention_until > now())
  AND c.embedding_version = %(ver)s AND d.embedding_version = %(ver)s
  AND (%(project)s::uuid IS NULL OR c.project_id = %(project)s::uuid)
"""

# SQL safety: the only interpolated text is the module constant _VISIBLE; every value is a bound parameter (nosec B608).
# Exact mode: materialise ONLY the caller's visible chunks, then rank them. Always correct,
# cost is proportional to the tenant's authorised chunks.
_SEARCH_EXACT = f"""
WITH visible AS MATERIALIZED (
  SELECT c.id, c.document_id, d.source_type, d.source_id, d.source_ref, d.title, c.content, c.embedding
  FROM ai_chunks c JOIN ai_documents d ON d.id = c.document_id AND d.organisation_id = c.organisation_id
  WHERE {_VISIBLE}
)
SELECT id, document_id, source_type, source_id, source_ref, title, content,
       1 - (embedding <=> %(vec)s::vector) AS score
FROM visible ORDER BY embedding <=> %(vec)s::vector LIMIT %(k)s
"""  # nosec B608

# ANN mode: uses the HNSW index. Approximate AND filtered after the index scan, so on
# pgvector < 0.8 a selective filter can return fewer than k rows. Opt-in for large tenants.
_SEARCH_ANN = f"""
SELECT c.id, c.document_id, d.source_type, d.source_id, d.source_ref, d.title, c.content,
       1 - (c.embedding <=> %(vec)s::vector) AS score
FROM ai_chunks c JOIN ai_documents d ON d.id = c.document_id AND d.organisation_id = c.organisation_id
WHERE {_VISIBLE}
ORDER BY c.embedding <=> %(vec)s::vector LIMIT %(k)s
"""  # nosec B608


def vec_literal(v: list[float]) -> str:
    return "[" + ",".join(f"{x:.6f}" for x in v) + "]"


class PgVectorStore:
    def __init__(self, dsn: str, *, mode: str = "exact", dim: int = 256, max_size: int = 10):
        self.mode = mode
        self.dim = dim
        self.pool = AsyncConnectionPool(dsn, min_size=1, max_size=max_size, open=False, timeout=5)
        self._iterative = False

    async def open(self) -> None:
        await self.pool.open()
        async with self.pool.connection() as conn:
            cur = await conn.execute("SELECT extversion FROM pg_extension WHERE extname = 'vector'")
            row = await cur.fetchone()
            if row:
                major, minor, *_ = (int(x) for x in row[0].split("."))
                self._iterative = (major, minor) >= (0, 8)

    async def close(self) -> None:
        await self.pool.close()

    @asynccontextmanager
    async def _tx(self, organisation_id: str):
        async with self.pool.connection() as conn:
            async with conn.transaction():
                await conn.execute("SELECT set_config('app.org_id', %s, true)", (organisation_id,))
                yield conn

    async def ping(self) -> bool:
        try:
            async with self.pool.connection() as conn:
                await conn.execute("SELECT 1")
            return True
        except Exception:  # noqa: BLE001
            return False

    async def search(self, *, organisation_id: str, role: str, vector: list[float], k: int, min_score: float,
                     project_id: str | None, embedding_version: str) -> list[RetrievedChunk]:
        if len(vector) != self.dim:
            raise ValueError("embedding dimension mismatch")
        params = {"org": organisation_id, "role": role, "ver": embedding_version, "project": project_id,
                  "vec": vec_literal(vector), "k": max(1, min(k, 50))}
        async with self._tx(organisation_id) as conn:
            if self.mode == "ann":
                await conn.execute("SELECT set_config('hnsw.ef_search', '200', true)")
                if self._iterative:
                    await conn.execute("SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true)")
            cur = await conn.execute(_SEARCH_ANN if self.mode == "ann" else _SEARCH_EXACT, params)
            rows = await cur.fetchall()
        return [
            RetrievedChunk(str(r[0]), str(r[1]), r[2], str(r[3]), r[4], r[5], r[6], float(r[7]))
            for r in rows if float(r[7]) >= min_score
        ]

    async def upsert_document(self, doc: DocumentRecord, chunks: list[ChunkRecord]) -> None:
        async with self._tx(doc.organisation_id) as conn:
            cur = await conn.execute(
                """
                INSERT INTO ai_documents (organisation_id, source_type, source_id, source_ref, title, project_id,
                  allowed_roles, content_hash, embedding_version, retention_until, revoked_at, deleted_at)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s, CASE WHEN %s THEN now() END, NULL)
                ON CONFLICT (organisation_id, source_type, source_id) DO UPDATE SET
                  source_ref = EXCLUDED.source_ref, title = EXCLUDED.title, project_id = EXCLUDED.project_id,
                  allowed_roles = EXCLUDED.allowed_roles, content_hash = EXCLUDED.content_hash,
                  embedding_version = EXCLUDED.embedding_version, retention_until = EXCLUDED.retention_until,
                  revoked_at = EXCLUDED.revoked_at, deleted_at = NULL, indexed_at = now(), updated_at = now()
                RETURNING id
                """,
                (doc.organisation_id, doc.source_type, doc.source_id, doc.source_ref, doc.title, doc.project_id,
                 list(doc.allowed_roles), doc.content_hash, doc.embedding_version, doc.retention_until, doc.revoked),
            )
            doc_id = (await cur.fetchone())[0]
            await conn.execute("DELETE FROM ai_chunks WHERE document_id = %s AND organisation_id = %s", (doc_id, doc.organisation_id))
            for c in chunks:
                await conn.execute(
                    """
                    INSERT INTO ai_chunks (organisation_id, document_id, chunk_index, content, content_hash, token_count,
                      allowed_roles, project_id, embedding, embedding_version, retention_until, revoked_at)
                    VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s::vector,%s,%s, CASE WHEN %s THEN now() END)
                    """,
                    (doc.organisation_id, doc_id, c.index, c.content, c.content_hash, c.token_count, list(doc.allowed_roles),
                     doc.project_id, vec_literal(c.embedding), doc.embedding_version, doc.retention_until, doc.revoked),
                )

    async def indexed_documents(self, organisation_id: str, source_type: str) -> dict[str, IndexedDoc]:
        async with self._tx(organisation_id) as conn:
            cur = await conn.execute(
                """SELECT source_id, content_hash, embedding_version, allowed_roles,
                          deleted_at IS NOT NULL, revoked_at IS NOT NULL
                   FROM ai_documents WHERE organisation_id = %s AND source_type = %s""",
                (organisation_id, source_type),
            )
            rows = await cur.fetchall()
        return {str(r[0]): IndexedDoc(r[1], r[2], tuple(r[3]), r[4], r[5]) for r in rows}

    async def mark_deleted(self, organisation_id: str, source_type: str, source_id: str) -> None:
        async with self._tx(organisation_id) as conn:
            await conn.execute(
                "UPDATE ai_documents SET deleted_at = now(), updated_at = now() WHERE organisation_id = %s AND source_type = %s AND source_id = %s",
                (organisation_id, source_type, source_id),
            )
            # Purge the text and vectors as well (privacy): only a tombstone row remains.
            await conn.execute(
                """DELETE FROM ai_chunks WHERE organisation_id = %s AND document_id IN
                   (SELECT id FROM ai_documents WHERE organisation_id = %s AND source_type = %s AND source_id = %s)""",
                (organisation_id, organisation_id, source_type, source_id),
            )

    async def revoke(self, organisation_id: str, source_type: str, source_id: str) -> None:
        async with self._tx(organisation_id) as conn:
            await conn.execute(
                "UPDATE ai_documents SET revoked_at = now(), updated_at = now() WHERE organisation_id = %s AND source_type = %s AND source_id = %s",
                (organisation_id, source_type, source_id),
            )
            await conn.execute(
                """UPDATE ai_chunks SET revoked_at = now() WHERE organisation_id = %s AND document_id IN
                   (SELECT id FROM ai_documents WHERE organisation_id = %s AND source_type = %s AND source_id = %s)""",
                (organisation_id, organisation_id, source_type, source_id),
            )
