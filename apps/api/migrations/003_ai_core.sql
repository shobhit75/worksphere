-- AI & agentic capability: core tables that do NOT require pgvector.
-- Keeping these separate from the vector tables (004, optional) means the core
-- application and the assistant's non-retrieval features keep working when the
-- vector extension is unavailable.

-- Request metadata only: no prompt text, no completions, no secrets (see docs/ai/security.md).
CREATE TABLE ai_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  correlation_id TEXT NOT NULL,
  organisation_id UUID NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ask', 'agent', 'reindex', 'action')),
  prompt_id TEXT,
  prompt_version TEXT,
  provider TEXT,
  model TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok', 'degraded', 'error', 'cancelled', 'rate_limited', 'blocked')),
  error_code TEXT,
  input_chars INTEGER NOT NULL DEFAULT 0,
  output_chars INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  retrieved_chunks INTEGER NOT NULL DEFAULT 0,
  fallback_used BOOLEAN NOT NULL DEFAULT false,
  latency_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_ai_requests_org_time ON ai_requests (organisation_id, created_at DESC);
CREATE INDEX idx_ai_requests_correlation ON ai_requests (correlation_id);

CREATE TABLE ai_conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id UUID NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'New conversation',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id),
  FOREIGN KEY (organisation_id, user_id) REFERENCES memberships (organisation_id, user_id) ON DELETE CASCADE
);
CREATE INDEX idx_ai_conversations_user ON ai_conversations (organisation_id, user_id, updated_at DESC);

-- Conversation history is user content, so it has an explicit retention date.
CREATE TABLE ai_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id UUID NOT NULL,
  conversation_id UUID NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  citations JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence NUMERIC(4, 3),
  grounded BOOLEAN,
  request_id UUID REFERENCES ai_requests(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '30 days'),
  UNIQUE (organisation_id, id),
  FOREIGN KEY (organisation_id, conversation_id) REFERENCES ai_conversations (organisation_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_ai_messages_conversation ON ai_messages (conversation_id, created_at);

CREATE TABLE ai_feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id UUID NOT NULL,
  message_id UUID NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating TEXT NOT NULL CHECK (rating IN ('up', 'down')),
  correction TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (message_id, user_id),
  FOREIGN KEY (organisation_id, message_id) REFERENCES ai_messages (organisation_id, id) ON DELETE CASCADE
);

-- Actions the agent PROPOSED. Nothing here has effect until a human approves it.
CREATE TABLE ai_action_proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id UUID NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  requested_by UUID NOT NULL REFERENCES users(id),
  agent_run_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args JSONB NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'executing', 'executed', 'rejected', 'failed', 'compensated', 'expired')),
  -- Retries of the same proposal (same run/step/tool/args) collapse to one row.
  idempotency_key TEXT NOT NULL,
  approved_by UUID REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  result JSONB,
  previous_state JSONB,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours'),
  UNIQUE (organisation_id, idempotency_key)
);
CREATE INDEX idx_ai_proposals_org_status ON ai_action_proposals (organisation_id, status, created_at DESC);

-- Agent graph checkpoints so a run can resume after a restart or an approval.
CREATE TABLE ai_agent_checkpoints (
  thread_id TEXT PRIMARY KEY,
  organisation_id UUID NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  node TEXT NOT NULL,
  step INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  state JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_ai_checkpoints_org ON ai_agent_checkpoints (organisation_id, updated_at DESC);

-- Runtime kill switches (operators flip these without a redeploy).
INSERT INTO feature_flags (key, enabled, payload) VALUES
  ('ai_assistant', true, '{"description":"Grounded Q&A assistant"}'),
  ('ai_agent', true, '{"description":"Agent that proposes actions for approval"}'),
  ('ai_retrieval', true, '{"description":"Vector retrieval; off = keyword-free degraded answers"}')
ON CONFLICT (key) DO NOTHING;

-- Least-privilege role for the Python AI service. It can read the source records it
-- indexes and write only its own tables. It cannot read users, tokens or audit data.
-- NOTE: the password below is a LOCAL DEVELOPMENT default (same pattern as atlas_readonly).
-- Production must run: ALTER ROLE atlas_ai PASSWORD '<secret>' (see docs/ai/operations.md).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'atlas_ai') THEN
    CREATE ROLE atlas_ai LOGIN PASSWORD 'atlas_ai_dev_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO atlas_ai', current_database());
END
$$;

GRANT USAGE ON SCHEMA public TO atlas_ai;
GRANT SELECT ON tasks, projects, milestones, comments, workflow_rules TO atlas_ai;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_agent_checkpoints TO atlas_ai;
