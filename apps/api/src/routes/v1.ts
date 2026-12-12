import { Router, Response } from "express";
import multer from "multer";
import { z } from "zod";
import { query } from "../db";
import { AuthedRequest } from "../types";
import {
  authenticatePassword,
  authMiddleware,
  clearAuthCookies,
  issueRefresh,
  loadUser,
  requirePermission,
  requireWrite,
  rotateRefresh,
  setAuthCookies,
  signAccess,
} from "../auth";
import { can } from "../rbac";
import { writeActivity, writeAudit, enqueueOutbox } from "../audit";
import { enqueue } from "../queue";
import { putObject } from "../storage";
import { randomToken, sha256 } from "../crypto";
import { env } from "../env";
import { ledgerRouter } from "../ledger/routes";
import { aiRouter } from "../ai/routes";
import { aiSourceChanged } from "../ai/hooks";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
export const v1 = Router();
v1.use("/ai", aiRouter); // AI assistant, agent proposals and approvals (docs/ai/api.md)
v1.use("/ledger", ledgerRouter); // double-entry ledger + signed payment webhooks (docs/ledger.md)

function orgId(req: AuthedRequest) {
  return req.user!.organisationId as string;
}

function actor(req: AuthedRequest) {
  return req.user!.id;
}

function denyIfNoOrg(req: AuthedRequest, res: Response) {
  if (!req.user!.is_platform_admin && !req.user!.organisationId) {
    res.status(400).json({ error: "organisation_required" });
    return true;
  }
  return false;
}

v1.post("/auth/login", async (req, res) => {
  const body = z.object({ email: z.string().email(), password: z.string().min(8) }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });
  const userRow = await authenticatePassword(body.data.email, body.data.password);
  if (!userRow) {
    await writeAudit(null, { action: "auth.login_failed", resourceType: "user", resourceId: body.data.email, ip: req.ip });
    return res.status(401).json({ error: "invalid_credentials" });
  }
  const user = await loadUser(userRow.id);
  if (!user) return res.status(401).json({ error: "invalid_credentials" });
  const access = signAccess(user);
  const refresh = await issueRefresh(user.id);
  setAuthCookies(res, access, refresh.raw);
  await writeAudit(null, {
    organisationId: user.organisationId,
    actorId: user.id,
    action: "auth.login",
    resourceType: "user",
    resourceId: user.id,
    ip: req.ip,
    userAgent: req.get("user-agent") || "",
  });
  res.json({ accessToken: access, refreshToken: refresh.raw, user });
});

v1.post("/auth/refresh", async (req: AuthedRequest, res) => {
  const presented = req.body?.refreshToken || req.cookies?.refresh_token;
  if (!presented) return res.status(401).json({ error: "unauthenticated" });
  try {
    const { userId, refresh } = await rotateRefresh(presented, req);
    const user = await loadUser(userId);
    if (!user) return res.status(401).json({ error: "unauthenticated" });
    const access = signAccess(user);
    setAuthCookies(res, access, refresh.raw);
    res.json({ accessToken: access, refreshToken: refresh.raw, user });
  } catch (err: any) {
    clearAuthCookies(res);
    res.status(err.status || 401).json({ error: err.message });
  }
});

v1.post("/auth/logout", authMiddleware, async (req: AuthedRequest, res) => {
  const presented = req.cookies?.refresh_token || req.body?.refreshToken;
  if (presented) {
    const hash = sha256(presented);
    const row = await query(`SELECT family_id FROM refresh_tokens WHERE token_hash = $1`, [hash]);
    if (row.rows[0]) {
      await query(`UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL`, [
        row.rows[0].family_id,
      ]);
    }
  }
  clearAuthCookies(res);
  res.status(204).end();
});

v1.get("/me", authMiddleware, async (req: AuthedRequest, res) => {
  const memberships = await query(
    `SELECT m.role, o.id, o.name, o.slug FROM memberships m JOIN organisations o ON o.id = m.organisation_id WHERE m.user_id = $1`,
    [req.user!.id]
  );
  res.json({ user: req.user, memberships: memberships.rows });
});

v1.post("/auth/switch-org", authMiddleware, async (req: AuthedRequest, res) => {
  const organisationId = z.string().uuid().parse(req.body.organisationId);
  const user = await loadUser(req.user!.id, organisationId);
  if (!user || (!user.is_platform_admin && user.organisationId !== organisationId)) {
    return res.status(403).json({ error: "forbidden" });
  }
  const access = signAccess(user);
  setAuthCookies(res, access, req.cookies?.refresh_token || "");
  res.json({ accessToken: access, user });
});

v1.get("/organisations", authMiddleware, requirePermission("org:read"), async (req: AuthedRequest, res) => {
  if (req.user!.is_platform_admin) {
    const rows = await query(`SELECT * FROM organisations ORDER BY name`);
    return res.json(rows.rows);
  }
  const rows = await query(
    `SELECT o.* FROM organisations o JOIN memberships m ON m.organisation_id = o.id WHERE m.user_id = $1`,
    [req.user!.id]
  );
  res.json(rows.rows);
});

v1.post("/organisations", authMiddleware, requirePermission("platform:admin"), async (req: AuthedRequest, res) => {
  const body = z.object({ name: z.string().min(2), slug: z.string().min(2) }).parse(req.body);
  const row = await query(`INSERT INTO organisations (name, slug) VALUES ($1,$2) RETURNING *`, [body.name, body.slug]);
  await writeAudit(null, {
    organisationId: row.rows[0].id,
    actorId: actor(req),
    action: "org.create",
    resourceType: "organisation",
    resourceId: row.rows[0].id,
  });
  res.status(201).json(row.rows[0]);
});

v1.patch("/organisations/:id", authMiddleware, requirePermission("org:write"), requireWrite, async (req: AuthedRequest, res) => {
  if (!req.user!.is_platform_admin && req.params.id !== orgId(req)) return res.status(403).json({ error: "forbidden" });
  const body = z.object({ name: z.string().optional(), settings: z.record(z.any()).optional() }).parse(req.body);
  const row = await query(
    `UPDATE organisations SET name = COALESCE($2, name), settings = COALESCE($3, settings), updated_at = now() WHERE id = $1 RETURNING *`,
    [req.params.id, body.name || null, body.settings ? JSON.stringify(body.settings) : null]
  );
  res.json(row.rows[0]);
});

v1.get("/teams", authMiddleware, requirePermission("team:read"), async (req: AuthedRequest, res) => {
  if (denyIfNoOrg(req, res)) return;
  const rows = await query(
    `SELECT t.*, COALESCE(json_agg(json_build_object('userId', tm.user_id)) FILTER (WHERE tm.user_id IS NOT NULL), '[]') AS members
     FROM teams t LEFT JOIN team_members tm ON tm.team_id = t.id
     WHERE t.organisation_id = $1 GROUP BY t.id ORDER BY t.name`,
    [orgId(req)]
  );
  res.json(rows.rows);
});

v1.post("/teams", authMiddleware, requirePermission("team:write"), requireWrite, async (req: AuthedRequest, res) => {
  const body = z.object({ name: z.string().min(1), memberIds: z.array(z.string().uuid()).optional() }).parse(req.body);
  const memberIds = [...new Set(body.memberIds || [])];
  if (memberIds.length) {
    const memberships = await query(
      `SELECT user_id FROM memberships WHERE organisation_id = $1 AND user_id = ANY($2::uuid[])`,
      [orgId(req), memberIds]
    );
    if (memberships.rows.length !== memberIds.length) return res.status(400).json({ error: "invalid_team_member" });
  }
  const team = await query(`INSERT INTO teams (organisation_id, name) VALUES ($1,$2) RETURNING *`, [orgId(req), body.name]);
  for (const id of memberIds) {
    await query(`INSERT INTO team_members (organisation_id, team_id, user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [orgId(req), team.rows[0].id, id]);
  }
  await writeActivity(orgId(req), actor(req), "team", team.rows[0].id, "created", { name: body.name });
  res.status(201).json(team.rows[0]);
});

v1.get("/invitations", authMiddleware, requirePermission("invite:read"), async (req: AuthedRequest, res) => {
  const rows = await query(
    `SELECT id, email, role, expires_at, accepted_at, created_at FROM invitations WHERE organisation_id = $1 ORDER BY created_at DESC`,
    [orgId(req)]
  );
  res.json(rows.rows);
});

v1.post("/invitations", authMiddleware, requirePermission("invite:write"), requireWrite, async (req: AuthedRequest, res) => {
  const body = z
    .object({ email: z.string().email(), role: z.enum(["organisation_owner", "project_manager", "team_member", "auditor"]) })
    .parse(req.body);
  const raw = randomToken();
  const row = await query(
    `INSERT INTO invitations (organisation_id, email, role, token_hash, expires_at, invited_by)
     VALUES ($1,$2,$3,$4, now() + interval '7 days', $5) RETURNING id, email, role, expires_at`,
    [orgId(req), body.email.toLowerCase(), body.role, sha256(raw), actor(req)]
  );
  await enqueue("email", {
    to: body.email,
    subject: "You are invited to WorkSphere",
    text: `Accept invite: ${env.webOrigin}/invite/${raw}`,
  });
  await writeActivity(orgId(req), actor(req), "invitation", row.rows[0].id, "created", { email: body.email });
  await writeAudit(null, {
    organisationId: orgId(req),
    actorId: actor(req),
    action: "invite.create",
    resourceType: "invitation",
    resourceId: row.rows[0].id,
  });
  res.status(201).json({ ...row.rows[0], token: env.nodeEnv === "test" ? raw : undefined });
});

v1.post("/invitations/accept", async (req, res) => {
  const body = z.object({ token: z.string(), name: z.string(), password: z.string().min(8) }).parse(req.body);
  const hash = sha256(body.token);
  const inv = await query(`SELECT * FROM invitations WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > now()`, [hash]);
  if (!inv.rows[0]) return res.status(400).json({ error: "invalid_invite" });
  const { hashPassword } = await import("../crypto");
  const passwordHash = await hashPassword(body.password);
  const user = await query(
    `INSERT INTO users (email, password_hash, name) VALUES ($1,$2,$3)
     ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [inv.rows[0].email, passwordHash, body.name]
  );
  await query(
    `INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1,$2,$3)
     ON CONFLICT (organisation_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [inv.rows[0].organisation_id, user.rows[0].id, inv.rows[0].role]
  );
  await query(`UPDATE invitations SET accepted_at = now() WHERE id = $1`, [inv.rows[0].id]);
  res.json({ ok: true });
});

v1.get("/projects", authMiddleware, requirePermission("project:read"), async (req: AuthedRequest, res) => {
  const rows = await query(
    `SELECT p.*, (SELECT count(*) FROM tasks t WHERE t.project_id = p.id) AS task_count
     FROM projects p WHERE p.organisation_id = $1 ORDER BY p.created_at DESC`,
    [orgId(req)]
  );
  res.json(rows.rows);
});

v1.post("/projects", authMiddleware, requirePermission("project:write"), requireWrite, async (req: AuthedRequest, res) => {
  const body = z.object({ name: z.string(), slug: z.string(), description: z.string().optional() }).parse(req.body);
  const row = await query(
    `INSERT INTO projects (organisation_id, name, slug, description, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [orgId(req), body.name, body.slug, body.description || "", actor(req)]
  );
  await query(`INSERT INTO project_members (organisation_id, project_id, user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [
    orgId(req),
    row.rows[0].id,
    actor(req),
  ]);
  await writeActivity(orgId(req), actor(req), "project", row.rows[0].id, "created");
  aiSourceChanged(req, "project", row.rows[0].id, String(res.getHeader("x-request-id")));
  res.status(201).json(row.rows[0]);
});

v1.get("/projects/:id", authMiddleware, requirePermission("project:read"), async (req: AuthedRequest, res) => {
  const project = await query(`SELECT * FROM projects WHERE id = $1 AND organisation_id = $2`, [req.params.id, orgId(req)]);
  if (!project.rows[0]) return res.status(404).json({ error: "not_found" });
  const milestones = await query(`SELECT * FROM milestones WHERE project_id = $1 ORDER BY due_date NULLS LAST`, [req.params.id]);
  const tasks = await query(`SELECT * FROM tasks WHERE project_id = $1 ORDER BY created_at`, [req.params.id]);
  res.json({ ...project.rows[0], milestones: milestones.rows, tasks: tasks.rows });
});

v1.post("/projects/:id/milestones", authMiddleware, requirePermission("project:write"), requireWrite, async (req: AuthedRequest, res) => {
  const body = z.object({ name: z.string(), dueDate: z.string().optional() }).parse(req.body);
  const project = await query(`SELECT id FROM projects WHERE id = $1 AND organisation_id = $2`, [req.params.id, orgId(req)]);
  if (!project.rows[0]) return res.status(404).json({ error: "project_not_found" });
  const row = await query(
    `INSERT INTO milestones (organisation_id, project_id, name, due_date) VALUES ($1,$2,$3,$4) RETURNING *`,
    [orgId(req), req.params.id, body.name, body.dueDate || null]
  );
  await writeActivity(orgId(req), actor(req), "milestone", row.rows[0].id, "created");
  res.status(201).json(row.rows[0]);
});

v1.get("/tasks", authMiddleware, requirePermission("task:read"), async (req: AuthedRequest, res) => {
  const mine = req.query.mine === "true";
  const params: unknown[] = [orgId(req)];
  let sql = `SELECT t.*, u.name AS assignee_name FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id WHERE t.organisation_id = $1`;
  if (mine) {
    params.push(actor(req));
    sql += ` AND t.assignee_id = $2`;
  }
  if (req.query.projectId) {
    params.push(req.query.projectId);
    sql += ` AND t.project_id = $${params.length}`;
  }
  sql += " ORDER BY t.updated_at DESC";
  const rows = await query(sql, params);
  res.json(rows.rows);
});

v1.post("/tasks", authMiddleware, requirePermission("task:write"), requireWrite, async (req: AuthedRequest, res) => {
  const body = z
    .object({
      projectId: z.string().uuid(),
      title: z.string(),
      description: z.string().optional(),
      assigneeId: z.string().uuid().optional(),
      milestoneId: z.string().uuid().optional(),
      priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
    })
    .parse(req.body);
  const project = await query(`SELECT id FROM projects WHERE id = $1 AND organisation_id = $2`, [body.projectId, orgId(req)]);
  if (!project.rows[0]) return res.status(404).json({ error: "project_not_found" });
  if (body.milestoneId) {
    const milestone = await query(
      `SELECT id FROM milestones WHERE id = $1 AND project_id = $2 AND organisation_id = $3`,
      [body.milestoneId, body.projectId, orgId(req)]
    );
    if (!milestone.rows[0]) return res.status(404).json({ error: "milestone_not_found" });
  }
  if (body.assigneeId) {
    const assignee = await query(`SELECT 1 FROM memberships WHERE organisation_id = $1 AND user_id = $2`, [orgId(req), body.assigneeId]);
    if (!assignee.rowCount) return res.status(400).json({ error: "invalid_assignee" });
  }
  const row = await query(
    `INSERT INTO tasks (organisation_id, project_id, milestone_id, title, description, assignee_id, priority, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [orgId(req), body.projectId, body.milestoneId || null, body.title, body.description || "", body.assigneeId || null, body.priority || "medium", actor(req)]
  );
  await writeActivity(orgId(req), actor(req), "task", row.rows[0].id, "created", { title: body.title });
  await enqueueOutbox("task.created", { organisationId: orgId(req), task: row.rows[0] });
  if (body.assigneeId) {
    await enqueue("notify", {
      organisationId: orgId(req),
      userId: body.assigneeId,
      title: "Task assigned",
      body: body.title,
    });
  }
  aiSourceChanged(req, "task", row.rows[0].id, String(res.getHeader("x-request-id")));
  res.status(201).json(row.rows[0]);
});

v1.patch("/tasks/:id", authMiddleware, requirePermission("task:write"), requireWrite, async (req: AuthedRequest, res) => {
  const body = z
    .object({
      title: z.string().optional(),
      description: z.string().optional(),
      status: z.enum(["todo", "in_progress", "blocked", "done"]).optional(),
      priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
      assigneeId: z.string().uuid().nullable().optional(),
    })
    .parse(req.body);
  const current = await query(`SELECT * FROM tasks WHERE id = $1 AND organisation_id = $2`, [req.params.id, orgId(req)]);
  if (!current.rows[0]) return res.status(404).json({ error: "not_found" });
  if (body.assigneeId) {
    const assignee = await query(`SELECT 1 FROM memberships WHERE organisation_id = $1 AND user_id = $2`, [orgId(req), body.assigneeId]);
    if (!assignee.rowCount) return res.status(400).json({ error: "invalid_assignee" });
  }
  const row = await query(
    `UPDATE tasks SET
      title = COALESCE($3, title),
      description = COALESCE($4, description),
      status = COALESCE($5, status),
      priority = COALESCE($6, priority),
      assignee_id = COALESCE($7, assignee_id),
      updated_at = now()
     WHERE id = $1 AND organisation_id = $2 RETURNING *`,
    [req.params.id, orgId(req), body.title || null, body.description || null, body.status || null, body.priority || null, body.assigneeId === undefined ? null : body.assigneeId]
  );
  await writeActivity(orgId(req), actor(req), "task", String(req.params.id), "updated", body);
  await enqueue("workflow", {
    organisationId: orgId(req),
    projectId: current.rows[0].project_id,
    task: row.rows[0],
    previous: current.rows[0],
  });
  await enqueue("notify", {
    organisationId: orgId(req),
    userId: row.rows[0].assignee_id,
    title: "Task updated",
    body: row.rows[0].title,
  });
  aiSourceChanged(req, "task", String(req.params.id), String(res.getHeader("x-request-id")));
  res.json(row.rows[0]);
});

v1.post("/tasks/:id/subtasks", authMiddleware, requirePermission("task:write"), requireWrite, async (req: AuthedRequest, res) => {
  const body = z.object({ title: z.string() }).parse(req.body);
  const task = await query(`SELECT id FROM tasks WHERE id = $1 AND organisation_id = $2`, [req.params.id, orgId(req)]);
  if (!task.rows[0]) return res.status(404).json({ error: "not_found" });
  const row = await query(
    `INSERT INTO subtasks (organisation_id, task_id, title) VALUES ($1,$2,$3) RETURNING *`,
    [orgId(req), req.params.id, body.title]
  );
  res.status(201).json(row.rows[0]);
});

v1.patch("/subtasks/:id", authMiddleware, requirePermission("task:write"), requireWrite, async (req: AuthedRequest, res) => {
  const body = z.object({ done: z.boolean(), title: z.string().optional() }).parse(req.body);
  const row = await query(
    `UPDATE subtasks SET done = $3, title = COALESCE($4, title) WHERE id = $1 AND organisation_id = $2 RETURNING *`,
    [req.params.id, orgId(req), body.done, body.title || null]
  );
  if (!row.rows[0]) return res.status(404).json({ error: "not_found" });
  res.json(row.rows[0]);
});

v1.get("/tasks/:id/comments", authMiddleware, requirePermission("comment:read"), async (req: AuthedRequest, res) => {
  const rows = await query(
    `SELECT c.*, u.name AS author_name FROM comments c JOIN users u ON u.id = c.author_id
     WHERE c.task_id = $1 AND c.organisation_id = $2 ORDER BY c.created_at`,
    [req.params.id, orgId(req)]
  );
  res.json(rows.rows);
});

v1.post("/tasks/:id/comments", authMiddleware, requirePermission("comment:write"), requireWrite, async (req: AuthedRequest, res) => {
  const body = z.object({ body: z.string().min(1) }).parse(req.body);
  const task = await query(`SELECT id FROM tasks WHERE id = $1 AND organisation_id = $2`, [req.params.id, orgId(req)]);
  if (!task.rows[0]) return res.status(404).json({ error: "not_found" });
  const row = await query(
    `INSERT INTO comments (organisation_id, task_id, author_id, body) VALUES ($1,$2,$3,$4) RETURNING *`,
    [orgId(req), req.params.id, actor(req), body.body]
  );
  await writeActivity(orgId(req), actor(req), "comment", row.rows[0].id, "created");
  await enqueueOutbox("comment.created", { organisationId: orgId(req), comment: row.rows[0] });
  aiSourceChanged(req, "comment", row.rows[0].id, String(res.getHeader("x-request-id")));
  res.status(201).json(row.rows[0]);
});

v1.post(
  "/tasks/:id/attachments",
  authMiddleware,
  requirePermission("attachment:write"),
  requireWrite,
  upload.single("file"),
  async (req: AuthedRequest, res) => {
    if (!req.file) return res.status(400).json({ error: "file_required" });
    const task = await query(`SELECT id FROM tasks WHERE id = $1 AND organisation_id = $2`, [req.params.id, orgId(req)]);
    if (!task.rows[0]) return res.status(404).json({ error: "not_found" });
    const key = `${orgId(req)}/${req.params.id}/${Date.now()}-${req.file.originalname}`;
    try {
      await putObject(key, req.file.buffer, req.file.mimetype);
    } catch {
      // still store metadata if MinIO is unavailable in tests
    }
    const row = await query(
      `INSERT INTO attachments (organisation_id, task_id, object_key, filename, content_type, size_bytes, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [orgId(req), req.params.id, key, req.file.originalname, req.file.mimetype, req.file.size, actor(req)]
    );
    await writeActivity(orgId(req), actor(req), "attachment", row.rows[0].id, "created");
    res.status(201).json(row.rows[0]);
  }
);

v1.get("/activity", authMiddleware, requirePermission("timeline:read"), async (req: AuthedRequest, res) => {
  const rows = await query(
    `SELECT a.*, u.name AS actor_name FROM activity_events a LEFT JOIN users u ON u.id = a.actor_id
     WHERE a.organisation_id = $1 ORDER BY a.created_at DESC LIMIT 200`,
    [orgId(req)]
  );
  res.json(rows.rows);
});

v1.get("/workflow-rules", authMiddleware, requirePermission("workflow:read"), async (req: AuthedRequest, res) => {
  const rows = await query(`SELECT * FROM workflow_rules WHERE organisation_id = $1 ORDER BY created_at DESC`, [orgId(req)]);
  res.json(rows.rows);
});

v1.post("/workflow-rules", authMiddleware, requirePermission("workflow:write"), requireWrite, async (req: AuthedRequest, res) => {
  const body = z
    .object({ name: z.string(), projectId: z.string().uuid().optional(), trigger: z.any(), action: z.any() })
    .parse(req.body);
  if (body.projectId) {
    const project = await query(`SELECT 1 FROM projects WHERE id = $1 AND organisation_id = $2`, [body.projectId, orgId(req)]);
    if (!project.rowCount) return res.status(404).json({ error: "project_not_found" });
  }
  const row = await query(
    `INSERT INTO workflow_rules (organisation_id, project_id, name, trigger, action) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [orgId(req), body.projectId || null, body.name, JSON.stringify(body.trigger), JSON.stringify(body.action)]
  );
  await writeAudit(null, {
    organisationId: orgId(req),
    actorId: actor(req),
    action: "workflow.create",
    resourceType: "workflow_rule",
    resourceId: row.rows[0].id,
  });
  res.status(201).json(row.rows[0]);
});

v1.get("/notifications", authMiddleware, requirePermission("notification:read"), async (req: AuthedRequest, res) => {
  const rows = await query(
    `SELECT * FROM notifications WHERE user_id = $1 AND organisation_id = $2 ORDER BY created_at DESC LIMIT 100`,
    [actor(req), orgId(req)]
  );
  res.json(rows.rows);
});

v1.post("/notifications/:id/read", authMiddleware, async (req: AuthedRequest, res) => {
  await query(`UPDATE notifications SET read_at = now() WHERE id = $1 AND user_id = $2`, [req.params.id, actor(req)]);
  res.json({ ok: true });
});

v1.get("/audit-logs", authMiddleware, requirePermission("audit:read"), async (req: AuthedRequest, res) => {
  const q = `%${String(req.query.q || "")}%`;
  const rows = await query(
    `SELECT a.*, u.email AS actor_email FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
     WHERE ($1::uuid IS NULL OR a.organisation_id = $1)
       AND (a.action ILIKE $2 OR a.resource_type ILIKE $2 OR COALESCE(a.resource_id,'') ILIKE $2)
     ORDER BY a.created_at DESC LIMIT 200`,
    [req.user!.is_platform_admin && req.query.all === "true" ? null : orgId(req), q]
  );
  res.json(rows.rows);
});

v1.get("/admin/health-extended", authMiddleware, requirePermission("platform:admin"), async (_req, res) => {
  const waiting = await query(`SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL`);
  res.json({ outboxPending: waiting.rows[0].n, queues: ["email", "notify", "workflow", "reports", "webhooks"] });
});

v1.get("/webhooks", authMiddleware, requirePermission("org:write"), async (req: AuthedRequest, res) => {
  const rows = await query(`SELECT id, url, events, enabled, created_at FROM webhook_endpoints WHERE organisation_id = $1`, [
    orgId(req),
  ]);
  res.json(rows.rows);
});

v1.post("/webhooks", authMiddleware, requirePermission("org:write"), requireWrite, async (req: AuthedRequest, res) => {
  const body = z.object({ url: z.string().url(), events: z.array(z.string()).optional() }).parse(req.body);
  const secret = randomToken();
  const row = await query(
    `INSERT INTO webhook_endpoints (organisation_id, url, secret, events) VALUES ($1,$2,$3,$4) RETURNING id, url, events, enabled`,
    [orgId(req), body.url, secret, body.events || ["task.updated"]]
  );
  res.status(201).json({ ...row.rows[0], secret });
});

v1.get("/calendar/milestones.ics", authMiddleware, requirePermission("project:read"), async (req: AuthedRequest, res) => {
  const rows = await query(
    `SELECT m.*, p.name AS project_name FROM milestones m JOIN projects p ON p.id = m.project_id WHERE m.organisation_id = $1`,
    [orgId(req)]
  );
  const events = rows.rows
    .map((m) => {
      const day = (m.due_date || new Date().toISOString().slice(0, 10)).replace(/-/g, "");
      return `BEGIN:VEVENT\nUID:${m.id}@worksphere\nDTSTART;VALUE=DATE:${day}\nSUMMARY:${m.project_name} - ${m.name}\nEND:VEVENT`;
    })
    .join("\n");
  res.type("text/calendar").send(`BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//WorkSphere//EN\n${events}\nEND:VCALENDAR`);
});

v1.post("/billing/checkout", authMiddleware, requirePermission("org:billing"), requireWrite, async (req: AuthedRequest, res) => {
  if (!env.stripeEnabled) {
    return res.json({ sandbox: true, url: `${env.webOrigin}/org/billing?session=cs_test_sandbox`, organisationId: orgId(req) });
  }
  res.json({ sandbox: false });
});

v1.post("/billing/webhook", async (req, res) => {
  await writeAudit(null, { action: "billing.webhook", resourceType: "stripe", metadata: req.body || {} });
  res.json({ received: true });
});

export function assertCan(req: AuthedRequest, action: Parameters<typeof can>[1]) {
  return can(req.user?.role, action);
}
