import { describe, expect, it } from "vitest";
import { NAV } from "./nav";
import { homeFor } from "./api";

describe("role navigation", () => {
  it("routes each role to a useful landing page", () => {
    expect(homeFor("platform_administrator")).toBe("/admin");
    expect(homeFor("project_manager")).toBe("/projects");
    expect(homeFor("team_member")).toBe("/tasks");
    expect(homeFor("auditor")).toBe("/audit");
  });
  it("does not expose write-only navigation to auditors", () => {
    expect(NAV.auditor.map((item) => item.href)).not.toContain("/org");
    expect(NAV.auditor.map((item) => item.href)).toContain("/audit");
  });
});
