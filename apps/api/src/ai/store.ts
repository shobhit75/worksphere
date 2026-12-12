import { query } from "../db";
import { aiEnv } from "./env";

export type RequestRecord = {
  correlationId: string;
  organisationId: string;
  userId: string;
  kind: "ask" | "agent" | "reindex" | "action";
  promptId?: string | null;
  promptVersion?: string | null;
  provider?: string | null;
  model?: string | null;
  status: "ok" | "degraded" | "error" | "cancelled" | "rate_limited" | "blocked";
  errorCode?: string | null;
  inputChars?: number;
  outputChars?: number;
  inputTokens?: number;
  outputTokens?: number;
  retrievedChunks?: number;
  fallbackUsed?: boolean;
  latencyMs?: number;
};

/** Metadata only. Prompts, answers, tokens and secrets are never written here (see docs/ai/security.md). */
export async function recordRequest(r: RequestRecord): Promise<string | null> {
  try {
    const res = await query<{ id: string }>(
      `INSERT INTO ai_requests (correlation_id, organisation_id, user_id, kind, prompt_id, prompt_version, provider, model, status,
         error_code, input_chars, output_chars, input_tokens, output_tokens, retrieved_chunks, fallback_used, latency_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
      [r.correlationId, r.organisationId, r.userId, r.kind, r.promptId ?? null, r.promptVersion ?? null, r.provider ?? null, r.model ?? null,
       r.status, r.errorCode ?? null, r.inputChars ?? 0, r.outputChars ?? 0, r.inputTokens ?? 0, r.outputTokens ?? 0,
       r.retrievedChunks ?? 0, r.fallbackUsed ?? false, r.latencyMs ?? null]
    );
    return res.rows[0].id;
  } catch (err) {
    console.error("ai_request_record_failed", (err as Error).message); // never fail the user request over bookkeeping
    return null;
  }
}

export async function createConversation(orgId: string, userId: string, title: string) {
  const r = await query(
    `INSERT INTO ai_conversations (organisation_id, user_id, title) VALUES ($1,$2,$3) RETURNING id, title, created_at, updated_at`,
    [orgId, userId, title.slice(0, 80)]
  );
  return r.rows[0];
}

export async function getConversation(orgId: string, userId: string, id: string) {
  const r = await query(`SELECT id, title, created_at, updated_at FROM ai_conversations WHERE id=$1 AND organisation_id=$2 AND user_id=$3`, [id, orgId, userId]);
  return r.rows[0] || null;
}

export async function addMessage(orgId: string, conversationId: string, m: {
  role: "user" | "assistant"; content: string; citations?: unknown; confidence?: number | null; grounded?: boolean | null; requestId?: string | null;
}) {
  const r = await query(
    `INSERT INTO ai_messages (organisation_id, conversation_id, role, content, citations, confidence, grounded, request_id, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + ($9 || ' days')::interval) RETURNING id, created_at`,
    [orgId, conversationId, m.role, m.content, JSON.stringify(m.citations ?? []), m.confidence ?? null, m.grounded ?? null, m.requestId ?? null, String(aiEnv.retentionDays)]
  );
  await query(`UPDATE ai_conversations SET updated_at = now() WHERE id = $1 AND organisation_id = $2`, [conversationId, orgId]);
  return r.rows[0] as { id: string; created_at: string };
}

export async function recentHistory(orgId: string, conversationId: string, limit = 6) {
  const r = await query<{ role: "user" | "assistant"; content: string }>(
    `SELECT role, content FROM (
       SELECT role, content, created_at FROM ai_messages WHERE organisation_id=$1 AND conversation_id=$2 AND expires_at > now()
       ORDER BY created_at DESC LIMIT $3) t ORDER BY created_at`,
    [orgId, conversationId, limit]
  );
  return r.rows.map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
}

export async function listConversations(orgId: string, userId: string) {
  const r = await query(
    `SELECT id, title, created_at, updated_at FROM ai_conversations WHERE organisation_id=$1 AND user_id=$2 ORDER BY updated_at DESC LIMIT 30`,
    [orgId, userId]
  );
  return r.rows;
}

export async function listMessages(orgId: string, conversationId: string) {
  const r = await query(
    `SELECT m.id, m.role, m.content, m.citations, m.confidence, m.grounded, m.created_at,
            f.rating AS feedback_rating, f.correction AS feedback_correction
       FROM ai_messages m LEFT JOIN ai_feedback f ON f.message_id = m.id
      WHERE m.organisation_id=$1 AND m.conversation_id=$2 AND m.expires_at > now() ORDER BY m.created_at`,
    [orgId, conversationId]
  );
  return r.rows;
}

export async function deleteConversation(orgId: string, userId: string, id: string) {
  const r = await query(`DELETE FROM ai_conversations WHERE id=$1 AND organisation_id=$2 AND user_id=$3`, [id, orgId, userId]);
  return (r.rowCount ?? 0) > 0;
}

/** Retention: expired conversation content and old request metadata are purged on a schedule. */
export async function purgeExpired() {
  const m = await query(`DELETE FROM ai_messages WHERE expires_at < now()`);
  const c = await query(`DELETE FROM ai_conversations c WHERE NOT EXISTS (SELECT 1 FROM ai_messages m WHERE m.conversation_id = c.id) AND c.updated_at < now() - interval '1 day'`);
  const r = await query(`DELETE FROM ai_requests WHERE created_at < now() - interval '90 days'`);
  return { messages: m.rowCount ?? 0, conversations: c.rowCount ?? 0, requests: r.rowCount ?? 0 };
}
