import { asyncRouter } from "../asyncRouter";
import { NextFunction, Response, Router } from "express";
import { randomUUID } from "crypto";
import { z } from "zod";
import { query } from "../db";
import { AuthedRequest } from "../types";
import { authMiddleware, requirePermission, requireWrite } from "../auth";
import { can } from "../rbac";
import { writeAudit } from "../audit";
import { aiEnv } from "./env";
import { AiFlag, aiFlags } from "./flags";
import { getLimiter } from "./limiter";
import { AiPrincipal } from "./serviceToken";
import { getTransport } from "./transport";
import { formatSse, parseSse } from "./sse";
import * as store from "./store";
import * as exec from "./executor";

export const aiRouter = asyncRouter(); // async-safe: rejected handlers reach the error middleware

// ---------------------------------------------------------------- shared guards
function principalOf(req: AuthedRequest, res: Response): AiPrincipal {
  const u = req.user!;
  return { userId: u.id, organisationId: u.organisationId as string, role: u.orgRole as string, correlationId: String(res.getHeader("x-request-id") || randomUUID()) };
}

/** AI is a tenant feature: platform administrators have no tenant context and get no AI access to tenant data. */
function requireTenantMember(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!req.user?.orgRole || !req.user.organisationId || req.user.is_platform_admin) {
    return res.status(403).json({ error: "ai_requires_tenant_membership" });
  }
  next();
}

function requireFlag(flag: AiFlag) {
  return async (_req: AuthedRequest, res: Response, next: NextFunction) => {
    const flags = await aiFlags();
    if (!flags[flag]) return res.status(503).json({ error: "ai_disabled", core: "available", requestId: res.getHeader("x-request-id") });
    next();
  };
}

function rateLimit(name: string, limit: () => number) {
  return async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const r = await getLimiter().hit(`${name}:${req.user!.id}`, limit(), 60);
    if (!r.allowed) {
      res.setHeader("retry-after", String(r.retryAfter));
      await store.recordRequest({ correlationId: String(res.getHeader("x-request-id")), organisationId: req.user!.organisationId!, userId: req.user!.id, kind: name === "agent" ? "agent" : "ask", status: "rate_limited" });
      return res.status(429).json({ error: "rate_limited", retryAfter: r.retryAfter, requestId: res.getHeader("x-request-id") });
    }
    next();
  };
}

const base = [authMiddleware, requireTenantMember];
const uuid = z.string().uuid();

function unavailable(res: Response, status = 502) {
  return res.status(status).json({ error: "ai_unavailable", core: "available", requestId: res.getHeader("x-request-id") });
}

// ---------------------------------------------------------------- status
aiRouter.get("/status", authMiddleware, async (req: AuthedRequest, res) => {
  const flags = await aiFlags();
  const eligible = !!req.user?.orgRole && !req.user.is_platform_admin;
  res.json({
    enabled: eligible && flags.ai_assistant, assistant: eligible && flags.ai_assistant, agent: eligible && flags.ai_agent && can(req.user!.role, "task:read"),
    canApprove: eligible && can(req.user!.role, "task:write"), retrieval: flags.ai_retrieval,
  });
});

// ---------------------------------------------------------------- ask (SSE)
const askBody = z.object({
  question: z.string().trim().min(2).max(2000),
  conversationId: uuid.optional(),
  projectId: uuid.optional(),
}).strict();

aiRouter.post("/ask", ...base, requirePermission("task:read"), requireFlag("ai_assistant"), rateLimit("ask", () => aiEnv.rateLimitPerMin), async (req: AuthedRequest, res) => {
  const body = askBody.parse(req.body);
  const p = principalOf(req, res);
  const started = Date.now();
  if (body.projectId) {
    const ok = await query(`SELECT 1 FROM projects WHERE id=$1 AND organisation_id=$2`, [body.projectId, p.organisationId]);
    if (!ok.rowCount) return res.status(404).json({ error: "project_not_found" });
  }
  let conversation = body.conversationId ? await store.getConversation(p.organisationId, p.userId, body.conversationId) : null;
  if (body.conversationId && !conversation) return res.status(404).json({ error: "conversation_not_found" });
  const history = conversation ? await store.recentHistory(p.organisationId, conversation.id) : [];
  if (!conversation) conversation = await store.createConversation(p.organisationId, p.userId, body.question);
  await store.addMessage(p.organisationId, conversation.id, { role: "user", content: body.question });

  // Cancellation: if the browser goes away, abort the upstream call so no tokens are generated or billed.
  const abort = new AbortController();
  res.on("close", () => { if (!res.writableEnded) abort.abort(); });

  let upstream: Response | globalThis.Response;
  try {
    upstream = await getTransport()(p, "POST", "/v1/ask", { question: body.question, history, project_id: body.projectId ?? null, stream: true }, abort.signal);
  } catch (err) {
    const cancelled = abort.signal.aborted;
    await store.recordRequest({ correlationId: p.correlationId, organisationId: p.organisationId, userId: p.userId, kind: "ask", status: cancelled ? "cancelled" : "error", errorCode: cancelled ? "client_cancelled" : "upstream_unreachable", inputChars: body.question.length, latencyMs: Date.now() - started });
    if (cancelled) return;
    console.error({ requestId: p.correlationId, ai: "upstream_unreachable", error: (err as Error).name });
    return unavailable(res, 503);
  }
  if (!upstream.ok || !upstream.body) {
    const retryAfter = upstream.headers.get("retry-after");
    await store.recordRequest({ correlationId: p.correlationId, organisationId: p.organisationId, userId: p.userId, kind: "ask", status: upstream.status === 429 ? "rate_limited" : "error", errorCode: `upstream_${upstream.status}`, inputChars: body.question.length, latencyMs: Date.now() - started });
    if (retryAfter) res.setHeader("retry-after", retryAfter);
    return upstream.status === 429 ? res.status(429).json({ error: "rate_limited", requestId: p.correlationId }) : unavailable(res, upstream.status === 503 ? 503 : 502);
  }

  res.status(200);
  res.setHeader("content-type", "text/event-stream");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-accel-buffering", "no");
  res.flushHeaders();
  res.write(formatSse("meta", { conversationId: conversation.id, correlationId: p.correlationId }));

  let finalSeen = false;
  try {
    for await (const frame of parseSse(upstream.body as ReadableStream<Uint8Array>)) {
      if (frame.event === "final") {
        finalSeen = true;
        const f = frame.data as any;
        const requestId = await store.recordRequest({
          correlationId: p.correlationId, organisationId: p.organisationId, userId: p.userId, kind: "ask",
          promptId: f.meta?.prompt_id, promptVersion: f.meta?.prompt_version, provider: f.meta?.provider, model: f.meta?.model,
          status: f.status === "blocked" ? "blocked" : f.degraded ? "degraded" : "ok", inputChars: body.question.length,
          outputChars: String(f.answer ?? "").length, inputTokens: f.usage?.input_tokens, outputTokens: f.usage?.output_tokens,
          retrievedChunks: f.meta?.retrieved_chunks, fallbackUsed: !!f.meta?.fallback_used, latencyMs: Date.now() - started,
        });
        const msg = await store.addMessage(p.organisationId, conversation.id, {
          role: "assistant", content: String(f.answer ?? ""), citations: f.citations, confidence: f.confidence, grounded: f.grounded, requestId,
        });
        res.write(formatSse("final", { ...f, messageId: msg.id, conversationId: conversation.id }));
      } else if (frame.event === "token" || frame.event === "status" || frame.event === "error") {
        res.write(formatSse(frame.event, frame.data));
      } // any other event name from upstream is dropped: only known events reach the browser
    }
    if (!finalSeen) {
      await store.recordRequest({ correlationId: p.correlationId, organisationId: p.organisationId, userId: p.userId, kind: "ask", status: "error", errorCode: "stream_ended_early", inputChars: body.question.length, latencyMs: Date.now() - started });
      res.write(formatSse("error", { error: "ai_unavailable", correlation_id: p.correlationId }));
    }
  } catch (err) {
    if (abort.signal.aborted) {
      await store.recordRequest({ correlationId: p.correlationId, organisationId: p.organisationId, userId: p.userId, kind: "ask", status: "cancelled", errorCode: "client_cancelled", inputChars: body.question.length, latencyMs: Date.now() - started });
    } else {
      await store.recordRequest({ correlationId: p.correlationId, organisationId: p.organisationId, userId: p.userId, kind: "ask", status: "error", errorCode: "stream_failed", inputChars: body.question.length, latencyMs: Date.now() - started });
      if (!res.writableEnded) res.write(formatSse("error", { error: "ai_unavailable", correlation_id: p.correlationId }));
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
});

// ---------------------------------------------------------------- conversations & feedback
aiRouter.get("/conversations", ...base, requirePermission("task:read"), async (req: AuthedRequest, res) => {
  res.json(await store.listConversations(req.user!.organisationId!, req.user!.id));
});

aiRouter.get("/conversations/:id", ...base, requirePermission("task:read"), async (req: AuthedRequest, res) => {
  const id = uuid.parse(req.params.id);
  const c = await store.getConversation(req.user!.organisationId!, req.user!.id, id);
  if (!c) return res.status(404).json({ error: "not_found" });
  res.json({ ...c, messages: await store.listMessages(req.user!.organisationId!, id) });
});

aiRouter.delete("/conversations/:id", ...base, requirePermission("task:read"), async (req: AuthedRequest, res) => {
  const ok = await store.deleteConversation(req.user!.organisationId!, req.user!.id, uuid.parse(req.params.id));
  res.status(ok ? 204 : 404).end();
});

aiRouter.post("/messages/:id/feedback", ...base, requirePermission("task:read"), async (req: AuthedRequest, res) => {
  const body = z.object({ rating: z.enum(["up", "down"]), correction: z.string().trim().max(2000).optional() }).strict().parse(req.body);
  const id = uuid.parse(req.params.id);
  // Only the owner of the conversation can rate its messages.
  const msg = await query(
    `SELECT m.id FROM ai_messages m JOIN ai_conversations c ON c.id = m.conversation_id AND c.organisation_id = m.organisation_id
      WHERE m.id=$1 AND m.organisation_id=$2 AND c.user_id=$3 AND m.role='assistant'`,
    [id, req.user!.organisationId, req.user!.id]
  );
  if (!msg.rows[0]) return res.status(404).json({ error: "not_found" });
  const r = await query(
    `INSERT INTO ai_feedback (organisation_id, message_id, user_id, rating, correction) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (message_id, user_id) DO UPDATE SET rating = EXCLUDED.rating, correction = EXCLUDED.correction, created_at = now() RETURNING id, rating`,
    [req.user!.organisationId, id, req.user!.id, body.rating, body.correction || null]
  );
  await writeAudit(null, { organisationId: req.user!.organisationId, actorId: req.user!.id, action: "ai.feedback", resourceType: "ai_message", resourceId: id, metadata: { rating: body.rating, hasCorrection: !!body.correction } });
  res.status(201).json(r.rows[0]);
});

// ---------------------------------------------------------------- agent + proposals
const agentBody = z.object({ goal: z.string().trim().min(3).max(1000), threadId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional() }).strict();

async function storeProposals(p: AiPrincipal, threadId: string, proposals: any[]) {
  let dropped = 0;
  for (const pr of proposals ?? []) {
    // Defence in depth: do not trust the AI service blindly. Same allow-list and schemas as the executor.
    const schema = pr.tool === "propose_create_task" ? exec.createTaskArgs : pr.tool === "propose_update_task_status" ? exec.updateStatusArgs : null;
    const parsed = schema?.safeParse(pr.args);
    const ownerCheck = parsed?.success
      ? await query(pr.tool === "propose_create_task" ? `SELECT 1 FROM projects WHERE id=$1 AND organisation_id=$2` : `SELECT 1 FROM tasks WHERE id=$1 AND organisation_id=$2`,
          [pr.tool === "propose_create_task" ? (parsed.data as any).project_id : (parsed.data as any).task_id, p.organisationId])
      : null;
    if (!parsed?.success || !ownerCheck?.rowCount || typeof pr.idempotency_key !== "string") { dropped++; continue; }
    await query(
      `INSERT INTO ai_action_proposals (organisation_id, requested_by, agent_run_id, correlation_id, tool, args, summary, idempotency_key, previous_state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (organisation_id, idempotency_key) DO NOTHING`,
      [p.organisationId, p.userId, threadId, p.correlationId, pr.tool, JSON.stringify(parsed.data), String(pr.summary).slice(0, 300), pr.idempotency_key, pr.previous_state ? JSON.stringify(pr.previous_state) : null]
    );
  }
  if (dropped) await writeAudit(null, { organisationId: p.organisationId, actorId: p.userId, action: "ai.proposal.dropped", resourceType: "ai_agent_run", resourceId: null, metadata: { threadId, dropped } });
}

const PROPOSAL_COLS = `id, tool, args, summary, status, previous_state, result, error_code, requested_by, approved_by, created_at, decided_at, expires_at, agent_run_id`;

aiRouter.post("/agent/runs", ...base, requirePermission("task:read"), requireFlag("ai_agent"), rateLimit("agent", () => aiEnv.agentRateLimitPerMin), async (req: AuthedRequest, res) => {
  const body = agentBody.parse(req.body);
  const p = principalOf(req, res);
  const started = Date.now();
  let upstream: globalThis.Response;
  try {
    upstream = await getTransport()(p, "POST", "/v1/agent/runs", { goal: body.goal, thread_id: body.threadId ?? randomUUID().replace(/-/g, "") });
  } catch {
    await store.recordRequest({ correlationId: p.correlationId, organisationId: p.organisationId, userId: p.userId, kind: "agent", status: "error", errorCode: "upstream_unreachable", inputChars: body.goal.length, latencyMs: Date.now() - started });
    return unavailable(res, 503);
  }
  if (!upstream.ok) {
    await store.recordRequest({ correlationId: p.correlationId, organisationId: p.organisationId, userId: p.userId, kind: "agent", status: "error", errorCode: `upstream_${upstream.status}`, inputChars: body.goal.length, latencyMs: Date.now() - started });
    return upstream.status === 409 ? res.status(409).json({ error: "thread_conflict" }) : unavailable(res, upstream.status === 503 ? 503 : 502);
  }
  const run: any = await upstream.json();
  await storeProposals(p, run.thread_id, run.proposals);
  await store.recordRequest({
    correlationId: p.correlationId, organisationId: p.organisationId, userId: p.userId, kind: "agent", promptId: run.meta?.prompt_id, promptVersion: run.meta?.prompt_version,
    provider: run.meta?.provider, model: run.meta?.model, status: run.status === "escalated" || run.status === "failed" ? "degraded" : "ok", errorCode: run.reason ?? null,
    inputChars: body.goal.length, outputChars: String(run.message ?? "").length, inputTokens: run.usage?.input_tokens, outputTokens: run.usage?.output_tokens,
    fallbackUsed: !!run.meta?.fallback_used, latencyMs: Date.now() - started,
  });
  const proposals = await query(`SELECT ${PROPOSAL_COLS} FROM ai_action_proposals WHERE organisation_id=$1 AND agent_run_id=$2 AND requested_by=$3 ORDER BY created_at`, [p.organisationId, run.thread_id, p.userId]);
  res.status(201).json({
    threadId: run.thread_id, status: proposals.rows.some((x) => x.status === "pending") ? "awaiting_approval" : run.status === "awaiting_approval" ? "completed" : run.status,
    steps: run.steps, observations: run.observations, message: run.message, reason: run.reason, notice: run.notice, proposals: proposals.rows, correlationId: p.correlationId,
  });
});

aiRouter.get("/proposals", ...base, requirePermission("task:read"), async (req: AuthedRequest, res) => {
  const status = z.enum(["pending", "executed", "rejected", "failed", "compensated", "expired"]).optional().parse(req.query.status);
  const r = await query(
    `SELECT ${PROPOSAL_COLS} FROM ai_action_proposals WHERE organisation_id=$1 AND requested_by=$2 AND ($3::text IS NULL OR status=$3) ORDER BY created_at DESC LIMIT 50`,
    [req.user!.organisationId, req.user!.id, status ?? null]
  );
  res.json(r.rows);
});

/** Once every proposal of a run is decided, tell the agent graph so it can finish. Best effort and idempotent. */
async function resumeAgent(orgId: string, agentRunId: string, requestedBy: string, correlationId: string) {
  try {
    const all = await query(`SELECT idempotency_key, status FROM ai_action_proposals WHERE organisation_id=$1 AND agent_run_id=$2 AND requested_by=$3`, [orgId, agentRunId, requestedBy]);
    if (!all.rowCount || all.rows.some((r) => r.status === "pending" || r.status === "executing")) return;
    const owner = await query(`SELECT role FROM memberships WHERE organisation_id=$1 AND user_id=$2`, [orgId, requestedBy]);
    if (!owner.rows[0]) return;
    const map: Record<string, string> = { executed: "executed", rejected: "rejected", failed: "failed", compensated: "compensated", expired: "rejected" };
    await getTransport()({ userId: requestedBy, organisationId: orgId, role: owner.rows[0].role, correlationId }, "POST", `/v1/agent/runs/${agentRunId}/resume`,
      { outcomes: all.rows.map((r) => ({ idempotency_key: r.idempotency_key, status: map[r.status] ?? "failed" })) });
  } catch (err) {
    console.warn("ai_resume_failed", (err as Error).message);
  }
}

function decisionResponse(res: Response, d: exec.DecisionResult) {
  const { proposal } = d;
  return res.status(d.replayed ? 200 : 200).json({ replayed: d.replayed, proposal: { id: proposal.id, tool: proposal.tool, status: proposal.status, result: proposal.result, errorCode: proposal.error_code, approvedBy: proposal.approved_by, summary: proposal.summary } });
}

const decideGuards = [...base, requirePermission("task:write"), requireWrite];
const meta = (req: AuthedRequest) => ({ ip: req.ip, ua: req.get("user-agent") || "" });

aiRouter.post("/proposals/:id/approve", ...decideGuards, async (req: AuthedRequest, res) => {
  const id = uuid.parse(req.params.id);
  const d = await exec.approve(req.user!.organisationId!, id, req.user!.id, meta(req));
  if (!d) return res.status(404).json({ error: "not_found" });
  if (d.proposal.status === "expired") return res.status(409).json({ error: "proposal_expired" });
  if (d.proposal.status === "failed" && !d.replayed) res.status(409);
  await resumeAgent(d.proposal.organisation_id, d.proposal.agent_run_id, d.proposal.requested_by, String(res.getHeader("x-request-id")));
  if (res.statusCode === 409) return res.json({ error: d.proposal.error_code || "failed", proposal: { id: d.proposal.id, status: d.proposal.status } });
  return decisionResponse(res, d);
});

aiRouter.post("/proposals/:id/reject", ...decideGuards, async (req: AuthedRequest, res) => {
  const d = await exec.reject(req.user!.organisationId!, uuid.parse(req.params.id), req.user!.id, meta(req));
  if (!d) return res.status(404).json({ error: "not_found" });
  await resumeAgent(d.proposal.organisation_id, d.proposal.agent_run_id, d.proposal.requested_by, String(res.getHeader("x-request-id")));
  return decisionResponse(res, d);
});

aiRouter.post("/proposals/:id/compensate", ...decideGuards, async (req: AuthedRequest, res) => {
  const d = await exec.compensate(req.user!.organisationId!, uuid.parse(req.params.id), req.user!.id, meta(req));
  if (!d) return res.status(404).json({ error: "not_found" });
  if ("error" in d) return res.status(409).json({ error: d.error });
  return decisionResponse(res, d);
});

// ---------------------------------------------------------------- admin & operations
aiRouter.post("/admin/reindex", ...base, requirePermission("project:write"), requireWrite, requireFlag("ai_retrieval"), async (req: AuthedRequest, res) => {
  const p = principalOf(req, res);
  try {
    const up = await getTransport()(p, "POST", "/v1/index/sync", {});
    if (!up.ok) return unavailable(res, up.status === 403 ? 403 : 502);
    await writeAudit(null, { organisationId: p.organisationId, actorId: p.userId, action: "ai.reindex", resourceType: "organisation", resourceId: p.organisationId });
    return res.json(await up.json());
  } catch {
    return unavailable(res, 503);
  }
});

/** Operational view: counts, latency, tokens, fallback rate. Metadata only, no content. */
aiRouter.get("/admin/usage", ...base, requirePermission("analytics:read"), async (req: AuthedRequest, res) => {
  const days = z.coerce.number().int().min(1).max(90).default(7).parse(req.query.days);
  const r = await query(
    `SELECT count(*)::int AS requests,
            count(*) FILTER (WHERE status='ok')::int AS ok, count(*) FILTER (WHERE status='degraded')::int AS degraded,
            count(*) FILTER (WHERE status='error')::int AS errors, count(*) FILTER (WHERE status='blocked')::int AS blocked,
            count(*) FILTER (WHERE status='cancelled')::int AS cancelled, count(*) FILTER (WHERE status='rate_limited')::int AS rate_limited,
            count(*) FILTER (WHERE fallback_used)::int AS fallbacks,
            COALESCE(sum(input_tokens),0)::int AS input_tokens, COALESCE(sum(output_tokens),0)::int AS output_tokens,
            COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms),0)::int AS p95_latency_ms
       FROM ai_requests WHERE organisation_id=$1 AND created_at > now() - ($2 || ' days')::interval`,
    [req.user!.organisationId, String(days)]
  );
  const fb = await query(`SELECT count(*) FILTER (WHERE rating='up')::int AS up, count(*) FILTER (WHERE rating='down')::int AS down FROM ai_feedback WHERE organisation_id=$1 AND created_at > now() - ($2 || ' days')::interval`, [req.user!.organisationId, String(days)]);
  res.json({ days, ...r.rows[0], feedback: fb.rows[0] });
});
