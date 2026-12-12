-- AI retrieval store (pgvector). OPTIONAL migration: if the vector extension is not
-- installed, migrate.ts logs a warning, skips this file and retries on next start.
-- The core app and non-retrieval AI features keep working (graceful degradation).
--
-- Vector dimension is fixed in the column type (256). Changing EMBEDDING_DIM means a new
-- migration plus a full re-index; EMBEDDING_VERSION marks which model produced a vector.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE ai_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id UUID NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('task', 'comment', 'project', 'workflow_rule', 'knowledge')),
  source_id UUID NOT NULL,
  -- Where the user can open the original record (relative console route).
  source_ref TEXT NOT NULL,
  title TEXT NOT NULL,
  project_id UUID,
  -- Access scope: roles allowed to see this content through the assistant.
  allowed_roles TEXT[] NOT NULL CHECK (cardinality(allowed_roles) > 0),
  content_hash TEXT NOT NULL,
  embedding_version TEXT NOT NULL,
  -- Retention / revocation / deletion. Any of these set => excluded from retrieval.
  retention_until TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  indexed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id),
  UNIQUE (organisation_id, source_type, source_id)
);

CREATE TABLE ai_chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id UUID NOT NULL,
  document_id UUID NOT NULL,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  token_count INTEGER NOT NULL,
  -- Denormalised from the document so access filters need no join and a revocation
  -- can be applied to documents and chunks in one transaction.
  allowed_roles TEXT[] NOT NULL CHECK (cardinality(allowed_roles) > 0),
  project_id UUID,
  embedding vector(256) NOT NULL,
  embedding_version TEXT NOT NULL,
  retention_until TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (document_id, chunk_index),
  FOREIGN KEY (organisation_id, document_id) REFERENCES ai_documents (organisation_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_ai_documents_org ON ai_documents (organisation_id, source_type);
CREATE INDEX idx_ai_chunks_org ON ai_chunks (organisation_id) WHERE deleted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX idx_ai_chunks_embedding ON ai_chunks USING hnsw (embedding vector_cosine_ops);

-- Defence in depth: row-level security keyed on a per-transaction setting. The AI service
-- role is not the table owner, so the policy applies to it. If app.org_id is not set the
-- policy evaluates to NULL and NO rows are visible (fail closed).
ALTER TABLE ai_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_chunks ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_documents_tenant ON ai_documents
  USING (organisation_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (organisation_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
CREATE POLICY ai_chunks_tenant ON ai_chunks
  USING (organisation_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (organisation_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON ai_documents, ai_chunks TO atlas_ai;
