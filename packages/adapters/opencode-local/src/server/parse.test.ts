import { describe, expect, it } from "vitest";
import { parseOpenCodeJsonl, isOpenCodeUnknownSessionError } from "./parse.js";

describe("parseOpenCodeJsonl", () => {
  it("parses assistant text, usage, cost, and errors", () => {
    const stdout = [
      JSON.stringify({
        type: "text",
        sessionID: "session_123",
        part: { text: "Hello from OpenCode" },
      }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "session_123",
        part: {
          reason: "done",
          cost: 0.0025,
          tokens: {
            input: 120,
            output: 40,
            reasoning: 10,
            cache: { read: 20, write: 0 },
          },
        },
      }),
      JSON.stringify({
        type: "error",
        sessionID: "session_123",
        error: { message: "model unavailable" },
      }),
    ].join("\n");

    const parsed = parseOpenCodeJsonl(stdout);
    expect(parsed.sessionId).toBe("session_123");
    expect(parsed.summary).toBe("Hello from OpenCode");
    expect(parsed.usage).toEqual({
      inputTokens: 120,
      cachedInputTokens: 20,
      outputTokens: 50,
      cacheCreationInputTokens: 0,
    });
    expect(parsed.costUsd).toBeCloseTo(0.0025, 6);
    expect(parsed.errorMessage).toContain("model unavailable");
    expect(parsed.toolErrors).toEqual([]);
  });

  it("keeps failed tool calls separate from fatal run errors", () => {
    const stdout = [
      JSON.stringify({
        type: "tool_use",
        sessionID: "session_123",
        part: {
          state: {
            status: "error",
            error: "File not found: e2b-adapter-result.txt",
          },
        },
      }),
      JSON.stringify({
        type: "text",
        sessionID: "session_123",
        part: { text: "Recovered and completed the task" },
      }),
    ].join("\n");

    const parsed = parseOpenCodeJsonl(stdout);
    expect(parsed.sessionId).toBe("session_123");
    expect(parsed.summary).toBe("Recovered and completed the task");
    expect(parsed.errorMessage).toBeNull();
    expect(parsed.toolErrors).toEqual(["File not found: e2b-adapter-result.txt"]);
  });

  it("silently skips events with missing or null type (regression: openai gpt-5.5 Responses-API items)", () => {
    // The opencode binary crashes on stream items with no `type` field when using
    // certain OpenAI models (e.g. gpt-5.5 Responses API). Our NDJSON parser must
    // tolerate these gracefully so that any output emitted before the crash is preserved.
    const stdout = [
      JSON.stringify({ type: "text", sessionID: "session_456", part: { text: "partial output" } }),
      JSON.stringify({ sessionID: "session_456" }),        // missing type
      JSON.stringify({ type: null, sessionID: "session_456" }),  // null type
      JSON.stringify({ type: "", sessionID: "session_456" }),    // empty type
    ].join("\n");

    const parsed = parseOpenCodeJsonl(stdout);
    expect(parsed.sessionId).toBe("session_456");
    expect(parsed.summary).toBe("partial output");
    expect(parsed.errorMessage).toBeNull();
  });

  it("detects unknown session errors", () => {
    expect(isOpenCodeUnknownSessionError("Session not found: s_123", "")).toBe(true);
    expect(isOpenCodeUnknownSessionError("", "unknown session id")).toBe(true);
    expect(isOpenCodeUnknownSessionError("", "Session unavailable")).toBe(true);
    expect(
      isOpenCodeUnknownSessionError(
        JSON.stringify({ type: "error", error: { message: "Session unavailable" } }),
        "",
      ),
    ).toBe(true);
    expect(
      isOpenCodeUnknownSessionError(
        JSON.stringify({ type: "text", part: { text: "The logs said Session unavailable" } }),
        "",
      ),
    ).toBe(false);
    expect(isOpenCodeUnknownSessionError("all good", "")).toBe(false);
    expect(isOpenCodeUnknownSessionError("Provider unavailable", "")).toBe(false);
  });
});

describe("parseOpenCodeJsonl long-context usage (BLO-68145)", () => {
  const step = (input: number, read: number, write: number) =>
    JSON.stringify({
      type: "step_finish",
      part: { tokens: { input, output: 10, reasoning: 5, cache: { read, write } } },
    });

  it("reports cache writes and totals only the steps above 272K", () => {
    const parsed = parseOpenCodeJsonl([step(272_000, 0, 0), step(1_000, 271_000, 1_000)].join("\n"));
    expect(parsed.usage).toEqual({
      inputTokens: 273_000,
      cachedInputTokens: 271_000,
      outputTokens: 30,
      cacheCreationInputTokens: 1_000,
    });
    expect(parsed.longContextUsage).toEqual({
      inputTokens: 1_000,
      cachedInputTokens: 271_000,
      outputTokens: 15,
      cacheCreationInputTokens: 1_000,
    });
  });
});
