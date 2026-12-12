import { Worker, Job } from "bullmq";
import { connection, enqueue } from "./queue";
import { query } from "./db";
import { sendMail } from "./mail";
import { publishRealtime } from "./realtime";
import { signWebhook } from "./crypto";

async function handleEmail(job: Job) {
  const { to, subject, text } = job.data;
  await sendMail(to, subject, text);
}

async function handleNotify(job: Job) {
  const { organisationId, userId, title, body } = job.data;
  if (!userId) return;
  const row = await query(
    `INSERT INTO notifications (organisation_id, user_id, title, body) VALUES ($1,$2,$3,$4) RETURNING *`,
    [organisationId, userId, title, body]
  );
  await publishRealtime(organisationId, "notification.created", row.rows[0]);
}

async function handleWorkflow(job: Job) {
  const { organisationId, projectId, task, previous } = job.data;
  const rules = await query(
    `SELECT * FROM workflow_rules WHERE organisation_id = $1 AND enabled = true AND (project_id IS NULL OR project_id = $2)`,
    [organisationId, projectId]
  );
  for (const rule of rules.rows) {
    const trigger = rule.trigger;
    if (trigger.event === "task.status_changed" && previous.status !== task.status && (!trigger.to || trigger.to === task.status)) {
      if (rule.action.type === "notify_assignee" && task.assignee_id) {
        await enqueue("notify", {
          organisationId,
          userId: task.assignee_id,
          title: rule.action.title || rule.name,
          body: task.title,
        });
      }
    }
  }
  await publishRealtime(organisationId, "task.updated", task);
  await enqueue("webhooks", { organisationId, event: "task.updated", payload: task });
}

async function handleWebhooks(job: Job) {
  const { organisationId, event, payload } = job.data;
  const hooks = await query(
    `SELECT * FROM webhook_endpoints WHERE organisation_id = $1 AND enabled = true AND $2 = ANY(events)`,
    [organisationId, event]
  );
  const body = JSON.stringify({ event, payload });
  for (const hook of hooks.rows) {
    const sig = signWebhook(hook.secret, body);
    const res = await fetch(hook.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-atlas-signature": sig },
      body,
    }).catch((err) => ({ ok: false, status: 0, error: String(err) }));
    if (!("ok" in res) || !res.ok) {
      throw new Error(`webhook_failed_${hook.id}`);
    }
  }
}

async function handleOutbox(_job: Job) {
  const pending = await query(`SELECT * FROM outbox WHERE published_at IS NULL ORDER BY created_at LIMIT 50`);
  for (const row of pending.rows) {
    try {
      await enqueue(row.topic.startsWith("task") || row.topic.startsWith("comment") ? "webhooks" : "notify", {
        ...row.payload,
        event: row.topic,
      });
      await query(`UPDATE outbox SET published_at = now() WHERE id = $1`, [row.id]);
    } catch (err: any) {
      await query(`UPDATE outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1`, [row.id, String(err)]);
    }
  }
}

async function handleReports(job: Job) {
  // Analytics worker consumes Redis reports queue; this Node worker no-ops if Python handles it.
  console.log("report job acknowledged", job.id);
}

export function startWorkers() {
  const handlers: Record<string, (job: Job) => Promise<void>> = {
    email: handleEmail,
    notify: handleNotify,
    workflow: handleWorkflow,
    webhooks: handleWebhooks,
    outbox: handleOutbox,
    reports: handleReports,
  };
  return Object.entries(handlers).map(
    ([name, processor]) =>
      new Worker(
        name,
        async (job) => {
          await processor(job);
        },
        {
          connection,
          stalledInterval: 15000,
        }
      )
  );
}

export async function pollOutboxForever() {
  for (;;) {
    await handleOutbox({ data: {} } as Job);
    await new Promise((r) => setTimeout(r, 4000));
  }
}
