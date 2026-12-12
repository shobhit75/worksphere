import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "./app";
import { migrate } from "./migrate";
import { seed } from "./seed";
import { pool } from "./db";

const hasDb = !!process.env.DATABASE_URL && process.env.RUN_DB_TESTS === "true";

describe.skipIf(!hasDb)("api security", () => {
  const app = createApp();

  it("rejects auditor writes and isolates tenants", async () => {
    await migrate();
    await seed();
    const auditor = await request(app).post("/v1/auth/login").send({
      email: "auditor@acme.local",
      password: "Password123!",
    });
    expect(auditor.status).toBe(200);
    const patch = await request(app)
      .patch(auditor.body.user.organisationId ? `/v1/tasks/00000000-0000-0000-0000-000000000000` : "/v1/tasks/00000000-0000-0000-0000-000000000000")
      .set("Authorization", `Bearer ${auditor.body.accessToken}`)
      .send({ title: "nope" });
    expect(patch.status).toBe(403);

    const other = await request(app).post("/v1/auth/login").send({
      email: "owner@other.local",
      password: "Password123!",
    });
    const acme = await request(app).post("/v1/auth/login").send({
      email: "owner@acme.local",
      password: "Password123!",
    });
    const acmeProjects = await request(app)
      .get("/v1/projects")
      .set("Authorization", `Bearer ${acme.body.accessToken}`);
    const otherProjects = await request(app)
      .get("/v1/projects")
      .set("Authorization", `Bearer ${other.body.accessToken}`);
    const acmeIds = acmeProjects.body.map((p: { id: string }) => p.id);
    const otherIds = otherProjects.body.map((p: { id: string }) => p.id);
    expect(acmeIds.some((id: string) => otherIds.includes(id))).toBe(false);
    await pool.end();
  });
});
