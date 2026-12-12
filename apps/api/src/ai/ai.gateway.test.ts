import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "http";
import request from "supertest";
import { createApp } from "../app";
import { migrate } from "../migrate";
import { seed } from "../seed";
import { pool, query } from "../db";
import { connection } from "../queue";
import { AiTransport, setTransport } from "./transport";
import { MemoryLimiter, setLimiter } from "./limiter";
import { invalidateFlagCache } from "./flags";
import { aiEnv } from "./env";
import { purgeExpired } from "./store";

const hasDb = !!process.env.DATABASE_URL && process.env.RUN_DB_TESTS === "true";

type Call = { principal: any; method: string; path: string; body: any };
let calls: Call[] = [];
let behaviour: (c: Call, signal?: AbortSignal) => Promise<Response> | Response = () => new Response("{}", { status: 200 });
const fake: AiTransport = async (principal, method, path, body, signal) => {
  const c = { principal, method, path, body };
  calls.push(c);
  return behaviour(c, signal);
};

function sse(frames: Array<[string, unknown]>) {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({ start(ctl) { frames.forEach(([e, d]) => ctl.enqueue(enc.encode(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`))); ctl.close(); } }), { status: 200 });
}
const answer = (over: any = {}) => ({
  answer: "Blocked until the security team approves [S1].", citations: [{ ref: "S1", document_id: "d", chunk_id: "c", source_type: "task", source_ref: "/tasks?task=1", title: "Rotate", snippet: "s", score: 0.8 }],
  grounded: true, confidence: 0.7, degraded: false, status: "ok", notice: "AI-generated", usage: { input_tokens: 100, output_tokens: 10, estimated_cost_usd: 0 },
  meta: { correlation_id: "x", provider: "mock", model: "m", prompt_id: "ask", prompt_version: "1.1.0", retrieved_chunks: 1, fallback_used: false }, ...over,
});

describe.skipIf(!hasDb)("AI gateway", () => {
  const app = createApp();
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};
  let projectA = "", projectOther = "";

  async function login(key: string, email: string) {
    const r = await request(app).post("/v1/auth/login").send({ email, password: "Password123!" });
    tokens[key] = r.body.accessToken;
    ids[key] = r.body.user?.id;
  }
  const as = (k: string) => ({ Authorization: `Bearer ${tokens[k]}` });
  const post = (k: string, path: string, body: unknown = {}) => request(app).post(`/v1/ai${path}`).set(as(k)).send(body as object);
  const get = (k: string, path: string) => request(app).get(`/v1/ai${path}`).set(as(k));

  beforeAll(async () => {
    await migrate();
    await seed();
    setTransport(fake);
    setLimiter(new MemoryLimiter());
    for (const [k, e] of [["owner", "owner@acme.local"], ["pm", "pm@acme.local"], ["member", "member@acme.local"], ["auditor", "auditor@acme.local"], ["outsider", "owner@other.local"], ["admin", "admin@atlas.local"]]) await login(k, e);
    projectA = (await request(app).get("/v1/projects").set(as("owner"))).body[0].id;
    const created = await request(app).post("/v1/projects").set(as("outsider")).send({ name: "Other secret project", slug: `other-secret-${Date.now()}` });
    projectOther = created.body.id;
  });
  beforeEach(() => {
    calls = [];
    behaviour = () => sse([["status", { stage: "retrieving" }], ["token", { text: "Blocked " }], ["final", answer()]]);
    setLimiter(new MemoryLimiter());
    aiEnv.rateLimitPerMin = 20;
  });
  afterAll(async () => {
    setTransport(null);
    setLimiter(null);
    await pool.end();
    await connection.quit();
  });

  // ------------------------------------------------------------------ access control
  describe("access control", () => {
    it("requires authentication", async () => {
      expect((await request(app).post("/v1/ai/ask").send({ question: "hello there" })).status).toBe(401);
    });
    it("gives platform administrators no AI access to tenant data", async () => {
      expect((await post("admin", "/ask", { question: "hello there" })).status).toBe(403);
      expect((await get("admin", "/status")).body.enabled).toBe(false);
      expect(calls).toHaveLength(0);
    });
    it("rejects unknown fields and bad input before calling the model", async () => {
      expect((await post("member", "/ask", { question: "hello there", organisationId: "x" })).status).toBe(400);
      expect((await post("member", "/ask", { question: "x" })).status).toBe(400);
      expect((await post("member", "/ask", { question: "y".repeat(2001) })).status).toBe(400);
      expect(calls).toHaveLength(0);
    });
    it("takes the tenant from the authenticated session, never from the client", async () => {
      const r = await request(app).post("/v1/ai/ask").set(as("member")).set("x-organisation-id", "11111111-1111-4111-8111-111111111111").send({ question: "what is blocked?" });
      expect([401, 403]).toContain(r.status); // forged tenant header is refused by the existing auth layer
      expect(calls).toHaveLength(0);
    });
    it("refuses a project from another organisation", async () => {
      expect((await post("member", "/ask", { question: "status please", projectId: projectOther })).status).toBe(404);
      expect(calls).toHaveLength(0);
    });
    it("reports capabilities per role", async () => {
      expect((await get("member", "/status")).body).toMatchObject({ enabled: true, canApprove: true });
      expect((await get("auditor", "/status")).body).toMatchObject({ enabled: true, canApprove: false });
    });
  });

  // ------------------------------------------------------------------ ask / streaming
  describe("ask", () => {
    it("streams events, persists the exchange and forwards tenant+role from the session", async () => {
      const r = await post("member", "/ask", { question: "Why is Rotate API credentials blocked?" });
      expect(r.status).toBe(200);
      expect(r.headers["content-type"]).toContain("text/event-stream");
      const events = [...r.text.matchAll(/^event: (\w+)/gm)].map((m) => m[1]);
      expect(events).toEqual(["meta", "status", "token", "final"]);
      expect(calls[0].principal).toMatchObject({ userId: ids.member, role: "team_member" });
      expect(calls[0].principal.correlationId).toBe(r.headers["x-request-id"]);
      const final = JSON.parse(r.text.split("event: final\ndata: ")[1].split("\n")[0]);
      expect(final.messageId).toBeTruthy();
      const conv = await get("member", `/conversations/${final.conversationId}`);
      expect(conv.body.messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
      expect(conv.body.messages[1].citations[0].source_ref).toBe("/tasks?task=1");
    });

    it("stores request metadata but never prompt or answer text", async () => {
      const marker = "UNIQUE-PROMPT-MARKER-8841";
      await post("member", "/ask", { question: `Tell me about ${marker}` });
      const rows = await query(`SELECT row_to_json(r)::text AS j FROM ai_requests r WHERE correlation_id IS NOT NULL ORDER BY created_at DESC LIMIT 3`);
      const dump = rows.rows.map((x: any) => x.j).join("\n");
      expect(dump).not.toContain(marker);
      expect(dump).not.toContain("security team");
      const last = await query(`SELECT * FROM ai_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`, [ids.member]);
      expect(last.rows[0]).toMatchObject({ kind: "ask", status: "ok", prompt_version: "1.1.0", provider: "mock", input_tokens: 100 });
    });

    it("keeps conversations private to their owner", async () => {
      const r = await post("member", "/ask", { question: "private question here" });
      const id = JSON.parse(r.text.split("event: meta\ndata: ")[1].split("\n")[0]).conversationId;
      expect((await get("pm", `/conversations/${id}`)).status).toBe(404);
      expect((await get("outsider", `/conversations/${id}`)).status).toBe(404);
      expect((await request(app).delete(`/v1/ai/conversations/${id}`).set(as("pm"))).status).toBe(404);
      expect((await request(app).delete(`/v1/ai/conversations/${id}`).set(as("member"))).status).toBe(204);
      expect((await get("member", `/conversations/${id}`)).status).toBe(404);
    });

    it("maps upstream failure to a safe error and the core app keeps working", async () => {
      behaviour = () => new Response("secret stack trace with sk-123", { status: 500 });
      const r = await post("member", "/ask", { question: "is the model down?" });
      expect(r.status).toBe(502);
      expect(JSON.stringify(r.body)).not.toContain("stack");
      expect(r.body).toMatchObject({ error: "ai_unavailable", core: "available" });
      expect((await request(app).get("/v1/tasks").set(as("member"))).status).toBe(200);
    });

    it("maps an unreachable service to 503", async () => {
      behaviour = () => { throw new Error("ECONNREFUSED"); };
      expect((await post("member", "/ask", { question: "service down?" })).status).toBe(503);
    });

    it("passes upstream 429 through with retry-after", async () => {
      behaviour = () => new Response("{}", { status: 429, headers: { "retry-after": "7" } });
      const r = await post("member", "/ask", { question: "too many requests" });
      expect(r.status).toBe(429);
      expect(r.headers["retry-after"]).toBe("7");
    });

    it("rate limits per user and records it", async () => {
      aiEnv.rateLimitPerMin = 2;
      expect((await post("member", "/ask", { question: "one question" })).status).toBe(200);
      expect((await post("member", "/ask", { question: "two question" })).status).toBe(200);
      const r = await post("member", "/ask", { question: "three question" });
      expect(r.status).toBe(429);
      expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
      expect((await post("pm", "/ask", { question: "other user fine" })).status).toBe(200);
    });

    it("drops unknown upstream event types", async () => {
      behaviour = () => sse([["debug", { prompt: "LEAK" }], ["final", answer()]]);
      const r = await post("member", "/ask", { question: "weird upstream" });
      expect(r.text).not.toContain("LEAK");
    });

    it("emits an error event when the upstream stream ends without a final answer", async () => {
      behaviour = () => sse([["token", { text: "partial" }]]);
      const r = await post("member", "/ask", { question: "truncated stream" });
      expect(r.text).toContain("event: error");
      const last = await query(`SELECT status, error_code FROM ai_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`, [ids.member]);
      expect(last.rows[0]).toMatchObject({ status: "error", error_code: "stream_ended_early" });
    });

    it("aborts the upstream call when the browser cancels", async () => {
      let upstreamAborted = false;
      behaviour = (_c, signal) => {
        const enc = new TextEncoder();
        return new Response(new ReadableStream({
          start(ctl) {
            ctl.enqueue(enc.encode('event: token\ndata: {"text":"hi"}\n\n'));
            // like a real fetch body: aborting the request errors the stream
            signal?.addEventListener("abort", () => { upstreamAborted = true; ctl.error(new Error("aborted")); });
          },
        }), { status: 200 });
      };
      const server = http.createServer(app).listen(0);
      const port = (server.address() as any).port;
      const ac = new AbortController();
      const res = await fetch(`http://127.0.0.1:${port}/v1/ai/ask`, { method: "POST", headers: { ...as("member"), "content-type": "application/json" }, body: JSON.stringify({ question: "please cancel me" }), signal: ac.signal });
      const reader = res.body!.getReader();
      await reader.read(); // meta frame arrives
      ac.abort();
      await new Promise((r) => setTimeout(r, 400));
      server.close();
      expect(upstreamAborted).toBe(true);
      const last = await query(`SELECT status FROM ai_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`, [ids.member]);
      expect(last.rows[0].status).toBe("cancelled");
    });
  });

  // ------------------------------------------------------------------ feedback
  describe("feedback", () => {
    it("lets the owner rate and correct an answer (upsert) and nobody else", async () => {
      const r = await post("member", "/ask", { question: "rate this answer" });
      const f = JSON.parse(r.text.split("event: final\ndata: ")[1].split("\n")[0]);
      expect((await post("pm", `/messages/${f.messageId}/feedback`, { rating: "up" })).status).toBe(404);
      expect((await post("member", `/messages/${f.messageId}/feedback`, { rating: "down", correction: "It was the platform team." })).status).toBe(201);
      expect((await post("member", `/messages/${f.messageId}/feedback`, { rating: "up" })).status).toBe(201);
      const conv = await get("member", `/conversations/${f.conversationId}`);
      expect(conv.body.messages[1]).toMatchObject({ feedback_rating: "up" });
      expect((await query(`SELECT count(*)::int AS n FROM ai_feedback WHERE message_id=$1`, [f.messageId])).rows[0].n).toBe(1);
    });
  });

  // ------------------------------------------------------------------ kill switch
  describe("feature flags", () => {
    it("disables AI at runtime while core features keep working", async () => {
      await query(`UPDATE feature_flags SET enabled=false WHERE key='ai_assistant'`);
      invalidateFlagCache();
      try {
        const r = await post("member", "/ask", { question: "are you there?" });
        expect(r.status).toBe(503);
        expect(r.body).toMatchObject({ error: "ai_disabled", core: "available" });
        expect(calls).toHaveLength(0);
        expect((await request(app).get("/v1/tasks").set(as("member"))).status).toBe(200);
        expect((await get("member", "/status")).body.enabled).toBe(false);
      } finally {
        await query(`UPDATE feature_flags SET enabled=true WHERE key='ai_assistant'`);
        invalidateFlagCache();
      }
    });
  });

  // ------------------------------------------------------------------ agent proposals & approvals
  describe("agent proposals and approval", () => {
    let seq = 0;
    const proposal = (tool: string, args: any, key: string, extra: any = {}) => ({ tool, args, summary: `do ${tool}`, idempotency_key: key, previous_state: null, ...extra });
    const run = (proposals: any[], threadId: string, over: any = {}) => ({
      thread_id: threadId, status: "awaiting_approval", node: "await_approval", steps: 2, observations: [], proposals, message: "Drafted.", reason: null, notice: "n",
      usage: { input_tokens: 5, output_tokens: 5, estimated_cost_usd: 0 }, meta: { correlation_id: "x", provider: "mock", model: "m", prompt_id: "agent_decide", prompt_version: "1.0.0" }, ...over,
    });
    async function startRun(who: string, proposals: any[]) {
      const threadId = `thread-test-${Date.now()}-${++seq}`;
      behaviour = () => new Response(JSON.stringify(run(proposals, threadId)), { status: 200, headers: { "content-type": "application/json" } });
      const r = await post(who, "/agent/runs", { goal: "create a task", threadId });
      return { r, threadId };
    }
    const tasksCount = async (title: string) => (await query(`SELECT count(*)::int AS n FROM tasks WHERE title=$1`, [title])).rows[0].n;

    it("stores only valid, in-tenant, allow-listed proposals and drops the rest", async () => {
      const key = `k-${Date.now()}-a`;
      const { r } = await startRun("member", [
        proposal("propose_create_task", { project_id: projectA, title: "Valid one", description: "", priority: "low" }, key),
        proposal("propose_create_task", { project_id: projectOther, title: "Cross tenant", description: "", priority: "low" }, key + "x"),
        proposal("delete_everything", { all: true }, key + "y"),
        proposal("propose_create_task", { project_id: projectA, title: "Extra field", assignee: "z" }, key + "z"),
      ]);
      expect(r.status).toBe(201);
      expect(r.body.proposals.map((p: any) => p.args.title)).toEqual(["Valid one"]);
      const dropped = await query(`SELECT count(*)::int AS n FROM audit_logs WHERE action='ai.proposal.dropped'`);
      expect(dropped.rows[0].n).toBeGreaterThan(0);
      expect(r.body.status).toBe("awaiting_approval");
    });

    it("is idempotent when the same run is submitted twice", async () => {
      const key = `k-${Date.now()}-b`;
      const props = [proposal("propose_create_task", { project_id: projectA, title: "Idem once", description: "", priority: "low" }, key)];
      const threadId = `thread-idem-${Date.now()}`;
      behaviour = () => new Response(JSON.stringify(run(props, threadId)), { status: 200 });
      await post("member", "/agent/runs", { goal: "make it", threadId });
      await post("member", "/agent/runs", { goal: "make it", threadId });
      expect((await query(`SELECT count(*)::int AS n FROM ai_action_proposals WHERE idempotency_key=$1`, [key])).rows[0].n).toBe(1);
    });

    it("never changes data until approved; approval creates the task exactly once, even with concurrent clicks", async () => {
      const title = `Approved ${Date.now()}`;
      const { r, threadId } = await startRun("member", [proposal("propose_create_task", { project_id: projectA, title, description: "", priority: "high" }, `k-${Date.now()}-c`)]);
      const id = r.body.proposals[0].id;
      expect(await tasksCount(title)).toBe(0);
      const results = await Promise.all(Array.from({ length: 6 }, () => post("member", `/proposals/${id}/approve`)));
      expect(results.every((x) => x.status === 200)).toBe(true);
      expect(results.filter((x) => !x.body.replayed)).toHaveLength(1);
      expect(await tasksCount(title)).toBe(1);
      expect((await post("member", `/proposals/${id}/approve`)).body.replayed).toBe(true);
      expect(await tasksCount(title)).toBe(1);
      const row = (await query(`SELECT status, approved_by, requested_by FROM ai_action_proposals WHERE id=$1`, [id])).rows[0];
      expect(row).toMatchObject({ status: "executed", approved_by: ids.member, requested_by: ids.member });
      const audit = (await query(`SELECT metadata FROM audit_logs WHERE action='ai.proposal.executed' AND resource_id=$1`, [id])).rows;
      expect(audit).toHaveLength(1);
      expect(audit[0].metadata).toMatchObject({ approvedBy: ids.member, requestedBy: ids.member, tool: "propose_create_task", agentRunId: threadId });
      const resume = calls.filter((c) => c.path.endsWith("/resume"));
      expect(resume.length).toBeGreaterThanOrEqual(1);
      expect(resume[0].body.outcomes[0].status).toBe("executed");
    });

    it("lets a manager approve a member's proposal and records both people", async () => {
      const title = `Manager approved ${Date.now()}`;
      const { r } = await startRun("member", [proposal("propose_create_task", { project_id: projectA, title, description: "", priority: "low" }, `k-${Date.now()}-d`)]);
      const id = r.body.proposals[0].id;
      expect((await post("pm", `/proposals/${id}/approve`)).status).toBe(200);
      const row = (await query(`SELECT approved_by, requested_by FROM ai_action_proposals WHERE id=$1`, [id])).rows[0];
      expect(row).toMatchObject({ approved_by: ids.pm, requested_by: ids.member });
    });

    it("blocks auditors and other tenants from approving", async () => {
      const title = `Blocked ${Date.now()}`;
      const { r } = await startRun("member", [proposal("propose_create_task", { project_id: projectA, title, description: "", priority: "low" }, `k-${Date.now()}-e`)]);
      const id = r.body.proposals[0].id;
      expect((await post("auditor", `/proposals/${id}/approve`)).status).toBe(403);
      expect((await post("outsider", `/proposals/${id}/approve`)).status).toBe(404);
      expect((await post("admin", `/proposals/${id}/approve`)).status).toBe(403);
      expect(await tasksCount(title)).toBe(0);
    });

    it("rejecting makes no change and finishes the run", async () => {
      const title = `Rejected ${Date.now()}`;
      const { r } = await startRun("member", [proposal("propose_create_task", { project_id: projectA, title, description: "", priority: "low" }, `k-${Date.now()}-f`)]);
      const id = r.body.proposals[0].id;
      expect((await post("member", `/proposals/${id}/reject`)).body.proposal.status).toBe("rejected");
      expect((await post("member", `/proposals/${id}/approve`)).body.proposal.status).toBe("rejected"); // cannot approve after reject
      expect(await tasksCount(title)).toBe(0);
      expect(calls.some((c) => c.path.endsWith("/resume") && c.body.outcomes[0].status === "rejected")).toBe(true);
    });

    it("fails safely when the task changed since the agent looked (stale state)", async () => {
      const t = (await request(app).post("/v1/tasks").set(as("member")).send({ projectId: projectA, title: `Stale ${Date.now()}` })).body;
      const { r } = await startRun("member", [proposal("propose_update_task_status", { task_id: t.id, status: "done" }, `k-${Date.now()}-g`, { previous_state: { status: "in_progress" } })]);
      const res = await post("member", `/proposals/${r.body.proposals[0].id}/approve`);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("stale_state");
      expect((await query(`SELECT status FROM tasks WHERE id=$1`, [t.id])).rows[0].status).toBe("todo");
    });

    it("applies a status change and compensates it back", async () => {
      const t = (await request(app).post("/v1/tasks").set(as("member")).send({ projectId: projectA, title: `Compensate ${Date.now()}` })).body;
      const { r } = await startRun("member", [proposal("propose_update_task_status", { task_id: t.id, status: "done" }, `k-${Date.now()}-h`, { previous_state: { status: "todo" } })]);
      const id = r.body.proposals[0].id;
      expect((await post("member", `/proposals/${id}/approve`)).status).toBe(200);
      expect((await query(`SELECT status FROM tasks WHERE id=$1`, [t.id])).rows[0].status).toBe("done");
      expect((await post("member", `/proposals/${id}/compensate`)).body.proposal.status).toBe("compensated");
      expect((await query(`SELECT status FROM tasks WHERE id=$1`, [t.id])).rows[0].status).toBe("todo");
      expect((await post("member", `/proposals/${id}/compensate`)).body.replayed).toBe(true);
    });

    it("refuses to compensate a created task that has since gained activity", async () => {
      const title = `Busy ${Date.now()}`;
      const { r } = await startRun("member", [proposal("propose_create_task", { project_id: projectA, title, description: "", priority: "low" }, `k-${Date.now()}-i`)]);
      const id = r.body.proposals[0].id;
      await post("member", `/proposals/${id}/approve`);
      const taskId = (await query(`SELECT id FROM tasks WHERE title=$1`, [title])).rows[0].id;
      await request(app).post(`/v1/tasks/${taskId}/comments`).set(as("member")).send({ body: "someone replied" });
      const c = await post("member", `/proposals/${id}/compensate`);
      expect(c.status).toBe(409);
      expect(c.body.error).toBe("task_has_activity");
      expect(await tasksCount(title)).toBe(1);
    });

    it("expires stale proposals instead of executing them", async () => {
      const title = `Expired ${Date.now()}`;
      const { r } = await startRun("member", [proposal("propose_create_task", { project_id: projectA, title, description: "", priority: "low" }, `k-${Date.now()}-j`)]);
      const id = r.body.proposals[0].id;
      await query(`UPDATE ai_action_proposals SET expires_at = now() - interval '1 minute' WHERE id=$1`, [id]);
      expect((await post("member", `/proposals/${id}/approve`)).status).toBe(409);
      expect(await tasksCount(title)).toBe(0);
    });

    it("lists only the caller's own proposals", async () => {
      const { r } = await startRun("member", [proposal("propose_create_task", { project_id: projectA, title: "Mine", description: "", priority: "low" }, `k-${Date.now()}-k`)]);
      const mine = (await get("member", "/proposals?status=pending")).body.map((p: any) => p.id);
      expect(mine).toContain(r.body.proposals[0].id);
      expect((await get("pm", "/proposals?status=pending")).body.map((p: any) => p.id)).not.toContain(r.body.proposals[0].id);
    });

    it("surfaces an unavailable agent as a safe error", async () => {
      behaviour = () => { throw new Error("down"); };
      const r = await post("member", "/agent/runs", { goal: "create a task" });
      expect(r.status).toBe(503);
      expect(r.body.core).toBe("available");
    });
  });

  // ------------------------------------------------------------------ index freshness, admin, retention
  describe("operations", () => {
    it("notifies the index when a task is created through the normal API", async () => {
      await request(app).post("/v1/tasks").set(as("member")).send({ projectId: projectA, title: `Index me ${Date.now()}` });
      await new Promise((r) => setTimeout(r, 150));
      expect(calls.some((c) => c.path === "/v1/index/source" && c.body.source_type === "task")).toBe(true);
    });

    it("never fails a business request because the index hook failed", async () => {
      behaviour = () => { throw new Error("index down"); };
      const r = await request(app).post("/v1/tasks").set(as("member")).send({ projectId: projectA, title: `Still works ${Date.now()}` });
      expect(r.status).toBe(201);
    });

    it("restricts reindex to managers and reports usage without content", async () => {
      behaviour = () => new Response(JSON.stringify({ seen: 3, indexed: 3 }), { status: 200 });
      expect((await post("member", "/admin/reindex")).status).toBe(403);
      expect((await post("pm", "/admin/reindex")).status).toBe(200);
      const usage = await get("auditor", "/admin/usage");
      expect(usage.status).toBe(200);
      expect(usage.body).toHaveProperty("p95_latency_ms");
      expect(JSON.stringify(usage.body)).not.toContain("question");
      expect((await get("member", "/admin/usage")).status).toBe(403);
    });

    it("purges expired conversation content", async () => {
      const r = await post("member", "/ask", { question: "to be expired" });
      const f = JSON.parse(r.text.split("event: final\ndata: ")[1].split("\n")[0]);
      await query(`UPDATE ai_messages SET expires_at = now() - interval '1 day' WHERE conversation_id=$1`, [f.conversationId]);
      const purged = await purgeExpired();
      expect(purged.messages).toBeGreaterThanOrEqual(2);
      expect((await query(`SELECT count(*)::int AS n FROM ai_messages WHERE conversation_id=$1`, [f.conversationId])).rows[0].n).toBe(0);
    });
  });
});
