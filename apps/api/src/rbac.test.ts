import { describe, expect, it } from "vitest";
import { can } from "./rbac";

describe("rbac", () => {
  it("allows owners to invite and forbids auditors from writing tasks", () => {
    expect(can("organisation_owner", "invite:write")).toBe(true);
    expect(can("auditor", "task:write")).toBe(false);
    expect(can("auditor", "audit:read")).toBe(true);
    expect(can("team_member", "workflow:write")).toBe(false);
    expect(can("platform_administrator", "platform:admin")).toBe(true);
  });
});
