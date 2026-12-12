/**
 * Executes agent proposals AFTER a person approves them.
 *
 * Guarantees:
 *  - Authorisation: the approver must hold task:write in the proposal's organisation (checked by the route).
 *  - Exactly-once: a proposal row is claimed with `UPDATE ... WHERE status='pending'` in the same transaction as the
 *    business write. A retry, double click or concurrent approval finds the claim taken and returns the stored result.
 *  - Re-validation: every id and argument is validated again against the database and the organisation; the agent's
 *    original output is not trusted.
 *  - Optimistic concurrency: a status change only applies if the task still has the status the agent saw.
 *  - Recovery: compensate() reverses an executed proposal where that is safe.
 */
import { PoolClient } from "pg";
import { z } from "zod";
import { withTx } from "../db";
import { writeActivity, writeAudit, enqueueOutbox } from "../audit";

export const ALLOWED_TOOLS = ["propose_create_task", "propose_update_task_status"] as const;
export type ProposalTool = (typeof ALLOWED_TOOLS)[number];

export const createTaskArgs = z.object({
  project_id: z.string().uuid(),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000).default(""),
  priority: z.enum(["low", "medium", "high", "urgent"]).default("medium"),
}).strict();

export const updateStatusArgs = z.object({
  task_id: z.string().uuid(),
  status: z.enum(["todo", "in_progress", "blocked", "done"]),
}).strict();

export type ProposalRow = {
  id: string; organisation_id: string; requested_by: string; agent_run_id: string; correlation_id: string; tool: string;
  args: Record<string, unknown>; summary: string; status: string; approved_by: string | null; previous_state: { status?: string } | null;
  result: Record<string, unknown> | null; error_code: string | null; expires_at: string; idempotency_key: string;
};

type Outcome = { ok: true; result: Record<string, unknown>; effects: Array<() => Promise<unknown>> } | { ok: false; error: string };

export type DecisionResult = { proposal: ProposalRow; replayed: boolean };

async function runCreate(client: PoolClient, p: ProposalRow, approverId: string): Promise<Outcome> {
  const parsed = createTaskArgs.safeParse(p.args);
  if (!parsed.success) return { ok: false, error: "invalid_arguments" };
  const a = parsed.data;
  const project = await client.query(`SELECT id FROM projects WHERE id=$1 AND organisation_id=$2 FOR SHARE`, [a.project_id, p.organisation_id]);
  if (!project.rows[0]) return { ok: false, error: "project_not_found" };
  const row = await client.query(
    `INSERT INTO tasks (organisation_id, project_id, title, description, priority, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [p.organisation_id, a.project_id, a.title, a.description, a.priority, approverId]
  );
  const task = row.rows[0];
  return {
    ok: true,
    result: { taskId: task.id, projectId: a.project_id },
    effects: [
      () => writeActivity(p.organisation_id, approverId, "task", task.id, "created", { title: a.title, viaAi: true, proposalId: p.id }),
      () => enqueueOutbox("task.created", { organisationId: p.organisation_id, task }),
    ],
  };
}

async function runUpdate(client: PoolClient, p: ProposalRow, approverId: string): Promise<Outcome> {
  const parsed = updateStatusArgs.safeParse(p.args);
  if (!parsed.success) return { ok: false, error: "invalid_arguments" };
  const a = parsed.data;
  const cur = await client.query(`SELECT id, status FROM tasks WHERE id=$1 AND organisation_id=$2 FOR UPDATE`, [a.task_id, p.organisation_id]);
  if (!cur.rows[0]) return { ok: false, error: "task_not_found" };
  const expected = p.previous_state?.status;
  if (!expected || cur.rows[0].status !== expected) return { ok: false, error: "stale_state" }; // someone changed it since the agent looked
  await client.query(`UPDATE tasks SET status=$3, updated_at=now() WHERE id=$1 AND organisation_id=$2`, [a.task_id, p.organisation_id, a.status]);
  return {
    ok: true,
    result: { taskId: a.task_id, from: expected, to: a.status },
    effects: [() => writeActivity(p.organisation_id, approverId, "task", a.task_id, "updated", { status: a.status, viaAi: true, proposalId: p.id })],
  };
}

async function load(client: PoolClient, orgId: string, id: string): Promise<ProposalRow | null> {
  const r = await client.query(`SELECT * FROM ai_action_proposals WHERE id=$1 AND organisation_id=$2`, [id, orgId]);
  return r.rows[0] || null;
}

export async function approve(orgId: string, proposalId: string, approverId: string, meta: { ip?: string; ua?: string }): Promise<DecisionResult | null> {
  let effects: Array<() => Promise<unknown>> = [];
  const out = await withTx(async (client) => {
    const existing = await load(client, orgId, proposalId);
    if (!existing) return null;
    if (existing.status !== "pending") return { proposal: existing, replayed: true };
    if (!(ALLOWED_TOOLS as readonly string[]).includes(existing.tool)) {
      return { proposal: await finish(client, existing, "failed", approverId, null, "tool_not_allowed"), replayed: false };
    }
    if (new Date(existing.expires_at) < new Date()) {
      return { proposal: await finish(client, existing, "expired", null, null, "proposal_expired"), replayed: false };
    }
    // Atomic claim. Zero rows => somebody else got there first; return what they stored.
    const claim = await client.query(
      `UPDATE ai_action_proposals SET status='executing', approved_by=$3, decided_at=now() WHERE id=$1 AND organisation_id=$2 AND status='pending' RETURNING *`,
      [proposalId, orgId, approverId]
    );
    if (!claim.rows[0]) return { proposal: (await load(client, orgId, proposalId))!, replayed: true };
    const outcome = existing.tool === "propose_create_task" ? await runCreate(client, claim.rows[0], approverId) : await runUpdate(client, claim.rows[0], approverId);
    const final = outcome.ok
      ? await finish(client, claim.rows[0], "executed", approverId, outcome.result, null)
      : await finish(client, claim.rows[0], "failed", approverId, null, outcome.error);
    if (outcome.ok) effects = outcome.effects;
    await writeAudit(client, {
      organisationId: orgId, actorId: approverId, action: outcome.ok ? "ai.proposal.executed" : "ai.proposal.failed",
      resourceType: "ai_action_proposal", resourceId: proposalId, ip: meta.ip, userAgent: meta.ua,
      metadata: { tool: existing.tool, requestedBy: existing.requested_by, approvedBy: approverId, agentRunId: existing.agent_run_id,
                  correlationId: existing.correlation_id, summary: existing.summary, args: existing.args, error: outcome.ok ? undefined : outcome.error },
    });
    return { proposal: final, replayed: false };
  });
  // Side effects that talk to Redis/queues happen after commit and never fail the decision.
  for (const fx of effects) await fx().catch((e) => console.warn("ai_effect_failed", (e as Error).message));
  return out;
}

async function finish(client: PoolClient, p: ProposalRow, status: string, approver: string | null, result: unknown, error: string | null): Promise<ProposalRow> {
  const r = await client.query(
    `UPDATE ai_action_proposals SET status=$3, approved_by=COALESCE($4, approved_by), decided_at=COALESCE(decided_at, now()), result=$5, error_code=$6
     WHERE id=$1 AND organisation_id=$2 RETURNING *`,
    [p.id, p.organisation_id, status, approver, result ? JSON.stringify(result) : null, error]
  );
  return r.rows[0];
}

export async function reject(orgId: string, proposalId: string, userId: string, meta: { ip?: string; ua?: string }): Promise<DecisionResult | null> {
  return withTx(async (client) => {
    const existing = await load(client, orgId, proposalId);
    if (!existing) return null;
    if (existing.status !== "pending") return { proposal: existing, replayed: true };
    const r = await client.query(
      `UPDATE ai_action_proposals SET status='rejected', decided_at=now(), result=$3 WHERE id=$1 AND organisation_id=$2 AND status='pending' RETURNING *`,
      [proposalId, orgId, JSON.stringify({ rejectedBy: userId })]
    );
    await writeAudit(client, {
      organisationId: orgId, actorId: userId, action: "ai.proposal.rejected", resourceType: "ai_action_proposal", resourceId: proposalId,
      ip: meta.ip, userAgent: meta.ua, metadata: { tool: existing.tool, requestedBy: existing.requested_by, summary: existing.summary },
    });
    return { proposal: r.rows[0] || existing, replayed: !r.rows[0] };
  });
}

/** Reverse an executed proposal where that is safe; otherwise report why not (manual follow-up). */
export async function compensate(orgId: string, proposalId: string, userId: string, meta: { ip?: string; ua?: string }): Promise<DecisionResult | { error: string } | null> {
  return withTx(async (client) => {
    const lock = await client.query(`SELECT * FROM ai_action_proposals WHERE id=$1 AND organisation_id=$2 FOR UPDATE`, [proposalId, orgId]);
    const p: ProposalRow | undefined = lock.rows[0];
    if (!p) return null;
    if (p.status === "compensated") return { proposal: p, replayed: true };
    if (p.status !== "executed" || !p.result) return { error: "not_executed" };
    if (p.tool === "propose_create_task") {
      const taskId = String(p.result.taskId);
      const busy = await client.query(
        `SELECT (SELECT count(*) FROM comments WHERE task_id=$1) + (SELECT count(*) FROM subtasks WHERE task_id=$1) AS n`, [taskId]);
      if (Number(busy.rows[0].n) > 0) return { error: "task_has_activity" };
      await client.query(`DELETE FROM tasks WHERE id=$1 AND organisation_id=$2`, [taskId, orgId]);
    } else {
      const taskId = String(p.result.taskId);
      const cur = await client.query(`SELECT status FROM tasks WHERE id=$1 AND organisation_id=$2 FOR UPDATE`, [taskId, orgId]);
      if (!cur.rows[0]) return { error: "task_not_found" };
      if (cur.rows[0].status !== p.result.to) return { error: "stale_state" };
      await client.query(`UPDATE tasks SET status=$3, updated_at=now() WHERE id=$1 AND organisation_id=$2`, [taskId, orgId, p.result.from]);
    }
    const r = await client.query(`UPDATE ai_action_proposals SET status='compensated' WHERE id=$1 AND organisation_id=$2 RETURNING *`, [proposalId, orgId]);
    await writeAudit(client, {
      organisationId: orgId, actorId: userId, action: "ai.proposal.compensated", resourceType: "ai_action_proposal", resourceId: proposalId,
      ip: meta.ip, userAgent: meta.ua, metadata: { tool: p.tool, result: p.result },
    });
    return { proposal: r.rows[0], replayed: false };
  });
}
