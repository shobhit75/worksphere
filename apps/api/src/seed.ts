import { query } from "./db";
import { hashPassword } from "./crypto";

const PASSWORD = "Password123!";

export async function seed() {
  const existing = await query(`SELECT 1 FROM users WHERE email = $1`, ["admin@atlas.local"]);
  if (existing.rowCount) return;

  const passwordHash = await hashPassword(PASSWORD);

  const admin = await query(
    `INSERT INTO users (email, password_hash, name, is_platform_admin) VALUES ($1,$2,$3,true) RETURNING id`,
    ["admin@atlas.local", passwordHash, "Platform Admin"]
  );
  const owner = await query(
    `INSERT INTO users (email, password_hash, name) VALUES ($1,$2,$3) RETURNING id`,
    ["owner@acme.local", passwordHash, "Avery Owner"]
  );
  const pm = await query(
    `INSERT INTO users (email, password_hash, name) VALUES ($1,$2,$3) RETURNING id`,
    ["pm@acme.local", passwordHash, "Parker Manager"]
  );
  const member = await query(
    `INSERT INTO users (email, password_hash, name) VALUES ($1,$2,$3) RETURNING id`,
    ["member@acme.local", passwordHash, "Taylor Member"]
  );
  const auditor = await query(
    `INSERT INTO users (email, password_hash, name) VALUES ($1,$2,$3) RETURNING id`,
    ["auditor@acme.local", passwordHash, "Riley Auditor"]
  );
  const outsider = await query(
    `INSERT INTO users (email, password_hash, name) VALUES ($1,$2,$3) RETURNING id`,
    ["owner@other.local", passwordHash, "Other Org Owner"]
  );

  const org = await query(
    `INSERT INTO organisations (name, slug, settings) VALUES ($1,$2,$3) RETURNING id`,
    ["Acme Delivery", "acme", JSON.stringify({ timezone: "UTC" })]
  );
  const other = await query(
    `INSERT INTO organisations (name, slug) VALUES ($1,$2) RETURNING id`,
    ["Other Corp", "other"]
  );

  const orgId = org.rows[0].id;
  const otherId = other.rows[0].id;

  await query(`INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1,$2,'organisation_owner')`, [orgId, owner.rows[0].id]);
  await query(`INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1,$2,'project_manager')`, [orgId, pm.rows[0].id]);
  await query(`INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1,$2,'team_member')`, [orgId, member.rows[0].id]);
  await query(`INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1,$2,'auditor')`, [orgId, auditor.rows[0].id]);
  await query(`INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1,$2,'organisation_owner')`, [otherId, outsider.rows[0].id]);

  const team = await query(`INSERT INTO teams (organisation_id, name) VALUES ($1,$2) RETURNING id`, [orgId, "Core Delivery"]);
  await query(`INSERT INTO team_members (organisation_id, team_id, user_id) VALUES ($1,$2,$3)`, [orgId, team.rows[0].id, pm.rows[0].id]);
  await query(`INSERT INTO team_members (organisation_id, team_id, user_id) VALUES ($1,$2,$3)`, [orgId, team.rows[0].id, member.rows[0].id]);

  const project = await query(
    `INSERT INTO projects (organisation_id, name, slug, description, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [orgId, "Website Launch", "website-launch", "Public launch of the customer portal", owner.rows[0].id]
  );
  const projectId = project.rows[0].id;
  await query(`INSERT INTO project_members (organisation_id, project_id, user_id) VALUES ($1,$2,$3)`, [orgId, projectId, pm.rows[0].id]);
  await query(`INSERT INTO project_members (organisation_id, project_id, user_id) VALUES ($1,$2,$3)`, [orgId, projectId, member.rows[0].id]);

  const milestone = await query(
    `INSERT INTO milestones (organisation_id, project_id, name, due_date, status) VALUES ($1,$2,$3,$4,'in_progress') RETURNING id`,
    [orgId, projectId, "Beta", "2026-12-15"]
  );

  const task = await query(
    `INSERT INTO tasks (organisation_id, project_id, milestone_id, title, description, status, priority, assignee_id, created_by)
     VALUES ($1,$2,$3,$4,$5,'in_progress','high',$6,$7) RETURNING id`,
    [orgId, projectId, milestone.rows[0].id, "Design checkout flow", "Wireframes and implementation", member.rows[0].id, pm.rows[0].id]
  );
  await query(`INSERT INTO subtasks (organisation_id, task_id, title, done) VALUES ($1,$2,$3,false)`, [
    orgId, task.rows[0].id, "Mobile mockups",
  ]);
  await query(`INSERT INTO comments (organisation_id, task_id, author_id, body) VALUES ($1,$2,$3,$4)`, [
    orgId, task.rows[0].id, pm.rows[0].id, "Please include guest checkout.",
  ]);
  await query(
    `INSERT INTO workflow_rules (organisation_id, project_id, name, trigger, action)
     VALUES ($1,$2,$3,$4,$5)`,
    [
      orgId,
      projectId,
      "Notify on done",
      JSON.stringify({ event: "task.status_changed", to: "done" }),
      JSON.stringify({ type: "notify_assignee", title: "Task completed" }),
    ]
  );
  await query(
    `INSERT INTO activity_events (organisation_id, actor_id, entity_type, entity_id, action, payload)
     VALUES ($1,$2,'project',$3,'created','{}')`,
    [orgId, owner.rows[0].id, projectId]
  );
  await query(
    `INSERT INTO audit_logs (organisation_id, actor_id, action, resource_type, resource_id, metadata)
     VALUES ($1,$2,'seed','organisation',$3,'{"source":"seed"}')`,
    [orgId, admin.rows[0].id, String(orgId)]
  );
  await query(`INSERT INTO feature_flags (key, enabled) VALUES ('subscriptions', false) ON CONFLICT DO NOTHING`);
  await query(`INSERT INTO notification_prefs (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [member.rows[0].id]);
  console.log("seeded demo users (password Password123!)");
}
