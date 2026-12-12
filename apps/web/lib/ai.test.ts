import { describe, expect, it } from "vitest";
import { SseParser } from "./sse";
import { describeAiError, safeCitationHref, splitCitations } from "./ai";
import { ApiError } from "./api";

describe("SseParser", () => {
  it("reassembles frames split across chunks, including CRLF", () => {
    const p = new SseParser();
    expect(p.push('event: token\r\ndata: {"text":"He')).toEqual([]);
    expect(p.push('llo"}\r\n\r\nevent: final\ndata: {"a":1}\n\n')).toEqual([
      { event: "token", data: { text: "Hello" } },
      { event: "final", data: { a: 1 } },
    ]);
  });
  it("drops malformed JSON and data-less frames without throwing", () => {
    const p = new SseParser();
    expect(p.push("event: token\ndata: {nope\n\n: comment\n\nevent: x\n\n")).toEqual([]);
  });
});

describe("citations", () => {
  it("splits markers out of text", () => {
    expect(splitCitations("A [S1] and B [S12].")).toEqual([
      { text: "A " }, { text: "[S1]", ref: "S1" }, { text: " and B " }, { text: "[S12]", ref: "S12" }, { text: "." },
    ]);
  });
  it("only links same-app relative paths", () => {
    expect(safeCitationHref("/tasks?task=abc-1")).toBe("/tasks?task=abc-1");
    for (const bad of ["https://evil.example/x", "//evil.example", "javascript:alert(1)", "tasks", "/a b"]) expect(safeCitationHref(bad)).toBeNull();
  });
});

describe("error messages", () => {
  it("never echo server detail", () => {
    expect(describeAiError(new ApiError("stack trace sk-123", 500))).not.toContain("sk-123");
    expect(describeAiError(new ApiError("rate_limited", 429))).toMatch(/too quickly/);
    expect(describeAiError(new ApiError("ai_disabled", 503))).toMatch(/still works/);
    expect(describeAiError(new DOMException("x", "AbortError"))).toBe("Stopped.");
  });
});
