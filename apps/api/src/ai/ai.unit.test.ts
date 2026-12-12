import { describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { parseSse, formatSse } from "./sse";
import { MemoryLimiter } from "./limiter";
import { mintServiceToken } from "./serviceToken";
import { aiEnv, checkAiConfig } from "./env";
import { createTaskArgs, updateStatusArgs } from "./executor";

function streamOf(chunks: string[]) {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({ start(c) { chunks.forEach((x) => c.enqueue(enc.encode(x))); c.close(); } });
}
async function collect(s: ReadableStream<Uint8Array>) {
  const out: unknown[] = [];
  for await (const f of parseSse(s)) out.push(f);
  return out;
}

describe("sse parser", () => {
  it("parses frames regardless of chunk boundaries", async () => {
    const wire = formatSse("token", { text: "hé" }) + formatSse("final", { ok: true });
    for (const size of [1, 3, 7, wire.length]) {
      const parts = wire.match(new RegExp(`[\\s\\S]{1,${size}}`, "g"))!;
      expect(await collect(streamOf(parts))).toEqual([{ event: "token", data: { text: "hé" } }, { event: "final", data: { ok: true } }]);
    }
  });
  it("drops malformed frames instead of forwarding them", async () => {
    expect(await collect(streamOf(["event: token\ndata: {nope\n\n", formatSse("final", { a: 1 })]))).toEqual([{ event: "final", data: { a: 1 } }]);
  });
});

describe("limiter", () => {
  it("allows up to the limit inside the window then blocks with retryAfter", async () => {
    let t = 0;
    const l = new MemoryLimiter(() => t);
    expect((await l.hit("u", 2, 60)).allowed).toBe(true);
    expect((await l.hit("u", 2, 60)).allowed).toBe(true);
    const blocked = await l.hit("u", 2, 60);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfter).toBeGreaterThan(0);
    expect((await l.hit("other", 2, 60)).allowed).toBe(true);
    t = 61_000;
    expect((await l.hit("u", 2, 60)).allowed).toBe(true);
  });
});

describe("service token", () => {
  it("is short-lived and carries tenant + role + correlation id", () => {
    const tok = mintServiceToken({ userId: "u1", organisationId: "o1", role: "team_member", correlationId: "cid-1" });
    const c = jwt.verify(tok, aiEnv.serviceSecret, { audience: aiEnv.audience, issuer: aiEnv.issuer }) as jwt.JwtPayload;
    expect([c.sub, c.org, c.role, c.cid]).toEqual(["u1", "o1", "team_member", "cid-1"]);
    expect(c.exp! - c.iat!).toBeLessThanOrEqual(120);
  });
  it("is rejected with the wrong secret", () => {
    const tok = mintServiceToken({ userId: "u", organisationId: "o", role: "team_member", correlationId: "c" });
    expect(() => jwt.verify(tok, "x".repeat(40))).toThrow();
  });
});

describe("production config guard", () => {
  const DEV = "dev-ai-service-secret-change-me-0123456789";
  it("refuses the development or a short secret in production", () => {
    expect(checkAiConfig("production", true, DEV)).toMatch(/AI_SERVICE_SECRET/);
    expect(checkAiConfig("production", true, "short")).toMatch(/AI_SERVICE_SECRET/);
  });
  it("accepts a strong secret in production, and anything when AI is off or in development", () => {
    expect(checkAiConfig("production", true, "k".repeat(40))).toBeNull();
    expect(checkAiConfig("production", false, DEV)).toBeNull();
    expect(checkAiConfig("development", true, DEV)).toBeNull();
  });
});

describe("proposal argument schemas", () => {
  it("are strict: unknown keys are rejected", () => {
    expect(createTaskArgs.safeParse({ project_id: "00000000-0000-4000-8000-000000000001", title: "x", assignee: "evil" }).success).toBe(false);
    expect(updateStatusArgs.safeParse({ task_id: "00000000-0000-4000-8000-000000000001", status: "deleted" }).success).toBe(false);
    expect(createTaskArgs.safeParse({ project_id: "not-a-uuid", title: "x" }).success).toBe(false);
    expect(createTaskArgs.safeParse({ project_id: "00000000-0000-4000-8000-000000000001", title: "  " }).success).toBe(false);
  });
});
