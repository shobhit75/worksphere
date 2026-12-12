import { PoolClient } from "pg";
import { query } from "./db";
import { enqueue } from "./queue";

export async function writeAudit(
  client: PoolClient | null,
  row: {
    organisationId?: string | null;
    actorId?: string | null;
    action: string;
    resourceType: string;
    resourceId?: string | null;
    ip?: string;
    userAgent?: string;
    metadata?: unknown;
  }
) {
  const sql = `
    INSERT INTO audit_logs (organisation_id, actor_id, action, resource_type, resource_id, ip, user_agent, metadata)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
  `;
  const params = [
    row.organisationId || null,
    row.actorId || null,
    row.action,
    row.resourceType,
    row.resourceId || null,
    row.ip || null,
    row.userAgent || null,
    JSON.stringify(row.metadata || {}),
  ];
  if (client) await client.query(sql, params);
  else await query(sql, params);
}

export async function writeActivity(
  organisationId: string,
  actorId: string | null,
  entityType: string,
  entityId: string | null,
  action: string,
  payload: unknown = {}
) {
  const res = await query(
    `INSERT INTO activity_events (organisation_id, actor_id, entity_type, entity_id, action, payload)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [organisationId, actorId, entityType, entityId, action, JSON.stringify(payload)]
  );
  await enqueue("outbox", {
    topic: "activity.created",
    organisationId,
    payload: res.rows[0],
  });
  return res.rows[0];
}

export async function enqueueOutbox(topic: string, payload: unknown) {
  await query(`INSERT INTO outbox (topic, payload) VALUES ($1,$2)`, [topic, JSON.stringify(payload)]);
}
