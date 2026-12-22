import { describe, expect, it } from "vitest";
import { interpretCodexRun } from "./result.js";
import { sessionCodec } from "./session.js";

const jsonl = (...events: unknown[]) => events.map((event) => JSON.stringify(event)).join("\n");
const completed = (input: number, cached: number, output: number) =>
  jsonl(
    { type: "thread.started", thread_id: "t1" },
    { type: "item.completed", item: { type: "agent_message", text: "done" } },
    { type: "turn.completed", usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } },
  );
const interpret = (stdout: string, savedSession: Record<string, unknown> = {}, exitCode = 0) =>
  interpretCodexRun({
    stdout,
    exitCode,
    model: "gpt-6-luna",
    biller: "openai",
    savedSession,
    fallbackSessionId: null,
    workspace: { cwd: "/w" },
    podTerminatedReason: null,
  });

describe("interpretCodexRun", () => {
  it("reports a fresh thread's usage as this run's, with a cost", () => {
    const result = interpret(completed(200, 80, 14));
    expect(result).toMatchObject({ exitCode: 0, errorMessage: null, summary: "done", sessionId: "t1", usageBasis: "per_run" });
    expect(result.usage).toEqual({ inputTokens: 200, cachedInputTokens: 80, outputTokens: 14 });
    expect(result.costUsd).toBeCloseTo((120 * 0.1 + 80 * 0.01 + 14 * 0.5) / 1e6, 12);
    expect(result.sessionParams).toEqual({ sessionId: "t1", cwd: "/w", usageTotals: result.usage });
  });

  it("subtracts the saved thread totals on resume, and they survive the session codec", () => {
    const saved = sessionCodec.deserialize(sessionCodec.serialize(interpret(completed(200, 80, 14)).sessionParams!))!;
    const result = interpret(completed(300, 120, 21), saved);
    expect(result.usage).toEqual({ inputTokens: 100, cachedInputTokens: 40, outputTokens: 7 });
    expect(result.usageBasis).toBe("per_run");
  });

  it("leaves a resumed thread with no saved totals for the server to delta, without a cost", () => {
    const result = interpret(completed(300, 120, 21), { sessionId: "t1" });
    expect(result).toMatchObject({ usageBasis: "session_cumulative", costUsd: null });
  });

  it("classifies the usage limit as provider quota", () => {
    const message = "You’ve hit your usage limit. Try again later.";
    const result = interpret(jsonl({ type: "error", message }, { type: "turn.failed", error: { message } }), {}, 1);
    expect(result).toMatchObject({ errorCode: "provider_quota", errorFamily: "provider_quota", errorMessage: message });
  });

  it("does not read an auth failure out of command output", () => {
    const stdout = jsonl(
      { type: "item.completed", item: { type: "command_execution", aggregated_output: "401 Unauthorized: invalid oauth token" } },
      { type: "turn.failed", error: { message: "boom" } },
    );
    expect(interpret(stdout, {}, 1)).toMatchObject({ errorCode: null, errorFamily: null, errorMessage: "boom" });
  });

  it("fails a run whose log has no completed turn", () => {
    const result = interpretCodexRun({
      stdout: "",
      exitCode: null,
      model: null,
      biller: "openai",
      savedSession: {},
      fallbackSessionId: null,
      workspace: {},
      podTerminatedReason: null,
    });
    expect(result).toMatchObject({ exitCode: 1, errorMessage: "Codex exited with code -1" });
  });

  it("needs a completion signal when the exit code is unknown", () => {
    const run = (stdout: string, jobSucceeded: boolean, podTerminatedReason: string | null = null) =>
      interpretCodexRun({
        stdout,
        exitCode: null,
        model: null,
        biller: "openai",
        savedSession: {},
        fallbackSessionId: null,
        workspace: {},
        podTerminatedReason,
        jobSucceeded,
      });
    const unfinished = jsonl({ type: "item.completed", item: { type: "agent_message", text: "working" } });
    expect(run(unfinished, false).exitCode).toBe(1);
    expect(run(unfinished, true).errorMessage).toBeNull();
    expect(run(completed(1, 0, 1), false).errorMessage).toBeNull();
  });

  it("reports an OOM kill over a stray warning line", () => {
    const result = interpretCodexRun({
      stdout: "warning: something harmless",
      exitCode: 137,
      model: null,
      biller: "openai",
      savedSession: {},
      fallbackSessionId: null,
      workspace: {},
      podTerminatedReason: "OOMKilled",
    });
    expect(result.errorMessage).toBe("Pod exited: OOMKilled (exit 137)");
  });

  it("clears a session Codex no longer has", () => {
    const result = interpret("Error: thread/resume failed: no rollout found for thread id t9", { sessionId: "t9" }, 1);
    expect(result).toMatchObject({ errorCode: "session_unavailable", clearSession: true, sessionId: null });
  });
});
