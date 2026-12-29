import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type * as k8s from "@kubernetes/client-node";
import { ApiException } from "@kubernetes/client-node";
import type { Writable } from "node:stream";
import { readFile, mkdir, writeFile, stat, rm } from "node:fs/promises";
// Default export, not the named bindings above: execute.ts calls `fs.unlink(…)`
// as a property read on this same object, so spying here patches the call it
// actually makes.
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

// This suite doesn't exercise per-agent mcp.json layering (that's covered in
// job-manifest.test.ts), so keep it hermetic against whatever the adapter
// container's real /paperclip/.mcp.json baseline happens to contain — an
// ambient non-empty file there would otherwise make buildJobManifest() stage
// a real mcpConfigSecret (BLO-17980) on every execute() call in this file,
// with no test-local Secret-create/delete mocking to match.
process.env.PAPERCLIP_SHARED_MCP_BASELINE_PATH = "";

// All K8s API mock functions — declared before vi.mock() so the factory can
// reference them.  The mock's logApi.log default is a never-resolving promise,
// simulating the FAR-10 hang where K8s API drops the connection indefinitely.
const mockLogFn = vi.fn();
const mockGetSelfPodInfo = vi.fn();
const mockBatchListJobs = vi.fn();
const mockBatchCreateJob = vi.fn();
const mockBatchReadJob = vi.fn();
const mockBatchDeleteJob = vi.fn();
const mockBatchPatchJob = vi.fn();
const mockCoreListPods = vi.fn();
const mockCoreDeletePod = vi.fn();
const mockCoreReadPodLog = vi.fn();
const mockCoreCreateSecret = vi.fn();
const mockCoreReadSecret = vi.fn();
const mockCorePatchSecret = vi.fn();

/**
 * Adoption became a merge PATCH in BLO-32424 (the service account holds
 * `patch` on secrets but not `update`, so the old PUT was refused 403 on every
 * collision).  That lands it on the same `patchNamespacedSecret` the
 * ownerReference attach already uses, so a raw call count now conflates two
 * unrelated writes.  They are distinguishable by body shape: the
 * ownerReference attach sends a JSON Patch *array*, adoption sends a
 * merge-patch *object*.
 */
function adoptPatchCalls(): { name: string; body: { metadata?: { resourceVersion?: string } } }[] {
  return mockCorePatchSecret.mock.calls.map((c) => c[0]).filter((arg) => !Array.isArray(arg?.body));
}

/** The complement of `adoptPatchCalls()` — the JSON Patch *array* writes. */
function ownerRefPatchCalls(): [{ name: string; body: unknown[] }, { middleware: { pre: (c: unknown) => void }[] }][] {
  return mockCorePatchSecret.mock.calls.filter((c) => Array.isArray(c[0]?.body)) as never;
}
const mockCoreDeleteSecret = vi.fn();
const mockCoreListSecrets = vi.fn();
// PEN-4932 stage 4b — the per-agent workspace claim. Only reached when a run is
// opted in; every other test here leaves them untouched, which is itself the
// assertion that the gate is off by default.
//
// Replaced at the `getPvc`/`createPvc` level rather than at `getCoreApi`.
// `workspace-pvc.ts` imports those two from this module, and they close over
// k8s-client's own module-scope `getCoreApi` — so overriding the EXPORTED
// `getCoreApi` leaves them talking to the real cluster. Measured: the first
// draft of these tests issued a live `readNamespacedPersistentVolumeClaim` and
// failed on the cluster's 403.
const mockGetPvc = vi.fn();
const mockCreatePvc = vi.fn();
// vi.hoisted ensures a single vi.fn() instance shared between the mock factory
// (which runs at hoist time) and the test body (which calls mockResolvedValue).
// A plain const would be re-assigned at its original position, leaving the
// factory with a stale reference to a different vi.fn() instance.
const mockReadSkillEntries = vi.hoisted(() => vi.fn());

// Module-level state for fs mock - kept for future use if mock is needed
const mockFsContent = new Map<string, string>();

// A narrowed Job's mount targets are created under /paperclip, which may exist
// on the machine running the tests. Not a spy, so resetAllMocks leaves it alone.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const mkdir = async (dir: string, options?: { recursive?: boolean }) =>
    dir.startsWith("/paperclip/") ? undefined : actual.mkdir(dir, options);
  return { ...actual, mkdir, default: { ...actual, mkdir } };
});

// Partial mock via importOriginal, same reason as the prompt-cache and
// server-utils mocks below: only the API accessors need replacing, and a
// whole-module replacement silently drops every other export the module gains
// later (BLO-32734 added SELF_POD_DATA_MOUNT_PATH and broke 4 tests here that
// way). k8s-client.ts has no import-time side effects, so evaluating the real
// module is free.
vi.mock("./k8s-client.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./k8s-client.js")>();
  return Object.assign(Object.create(null), original, {
    getLogApi: () => ({ log: mockLogFn }),
    getBatchApi: () => ({
      listNamespacedJob: mockBatchListJobs,
      createNamespacedJob: mockBatchCreateJob,
      readNamespacedJob: mockBatchReadJob,
      deleteNamespacedJob: mockBatchDeleteJob,
      patchNamespacedJob: mockBatchPatchJob,
    }),
    getCoreApi: () => ({
      listNamespacedPod: mockCoreListPods,
      deleteNamespacedPod: mockCoreDeletePod,
      readNamespacedPodLog: mockCoreReadPodLog,
      createNamespacedSecret: mockCoreCreateSecret,
      readNamespacedSecret: mockCoreReadSecret,
      patchNamespacedSecret: mockCorePatchSecret,
      deleteNamespacedSecret: mockCoreDeleteSecret,
      listNamespacedSecret: mockCoreListSecrets,
    }),
    getAuthzApi: () => ({}),
    getSelfPodInfo: mockGetSelfPodInfo,
    getPvc: mockGetPvc,
    createPvc: mockCreatePvc,
    resetCache: vi.fn(),
  });
});

const mockPrepareBundle = vi.fn();
// Partial mock via importOriginal, matching the server-utils mock below: only
// prepareClaudePromptBundle needs replacing, and a whole-module replacement
// silently drops every other export the module gains later (BLO-32055 added
// readCatalogBackedSkillKeys and broke 23 tests here that way).
vi.mock("./prompt-cache.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./prompt-cache.js")>();
  return Object.assign(Object.create(null), original, {
    prepareClaudePromptBundle: mockPrepareBundle,
  });
});

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const original = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  // Enumerate all original exports so transitive deps (job-manifest.ts, parse.ts,
  // prompt-cache.ts, etc.) keep working.  Only readPaperclipRuntimeSkillEntries
  // is replaced so tests run without real fs.stat I/O under fake timers.
  return Object.assign(Object.create(null), original, {
    readPaperclipRuntimeSkillEntries: mockReadSkillEntries,
  });
});

const {
  isK8s404,
  buildPartialRunError,
  classifyOrphan,
  cleanupJob,
  isReapablePodLogPath,
  describePodTerminatedError,
  describeTruncationCause,
  extractContainerLogDiagnostic,
  shouldAbortForCancellation,
  selectJobOwnedPod,
  teardownCancelledJob,
  waitForJobCompletion,
  describeFiredTimeoutBound,
  buildTimeoutExecutionResult,
  execute,
  promptBundleSizingKey,
  describeProjectionRefusal,
  rememberProjectionSizingUnlessUncacheable,
  peekProjectionSizing,
  buildMemoryDirective,
  tailPodLogFile,
} = await import("./execute.js");

// Real class, not a stub: the prompt-cache mock above is a partial that passes
// `original` through, so this is the exact constructor execute.ts imports and
// the `instanceof` guard under test compares against.
const { ClaudeSkillSourceUnavailableError } = await import("./prompt-cache.js");

// Not mocked (the only `vi.mock` above passes job-manifest's exports through),
// so this is the exact producer the adapter stamps onto the Job.  The reap
// guard's positive control calls it rather than restating its output — see
// `isReapablePodLogPath` below.
const { buildPodLogPath } = await import("./job-manifest.js");

function makeJob(opts: {
  runId?: string;
  name?: string;
  uid?: string;
  agentId?: string;
  taskId?: string;
  sessionId?: string;
  isolationMode?: "isolated" | "shared" | "run" | "workspace";
  isolationKey?: string;
  adapterType?: string;
  terminal?: boolean;
  podLogPath?: string;
}): k8s.V1Job {
  const labels: Record<string, string> = {
    "paperclip.io/adapter-type": opts.adapterType ?? "claude_k8s",
  };
  if (opts.agentId) labels["paperclip.io/agent-id"] = opts.agentId;
  if (opts.runId) labels["paperclip.io/run-id"] = opts.runId;
  if (opts.taskId) labels["paperclip.io/task-id"] = opts.taskId;
  if (opts.sessionId) labels["paperclip.io/session-id"] = opts.sessionId;
  if (opts.isolationMode) labels["paperclip.io/isolation-mode"] = opts.isolationMode;
  if (opts.isolationKey) labels["paperclip.io/isolation-key"] = opts.isolationKey;
  return {
    metadata: {
      name: opts.name ?? "ac-job",
      uid: opts.uid,
      namespace: "paperclip",
      labels,
      ...(opts.podLogPath ? { annotations: { "paperclip.io/pod-log-path": opts.podLogPath } } : {}),
    },
    status: opts.terminal
      ? { conditions: [{ type: "Complete", status: "True" }] }
      : { conditions: [] },
  } as k8s.V1Job;
}

// serviceAccountName is now required (BLO-21812): buildJobManifest throws
// when neither the per-agent config nor this fleet-wide env fallback
// resolves. Tests in this file exercise unrelated execute() behavior and
// don't set serviceAccountName per-ctx, so give them a working default here;
// tests that specifically cover the resolution/refusal behavior live in
// job-manifest.test.ts and manage this env var themselves.
beforeEach(() => {
  process.env.PAPERCLIP_DEFAULT_SERVICE_ACCOUNT_NAME = "test-default-sa";
  // The BLO-21857 orphan-secret sweep runs on the execute() path. Without a
  // default here it would reject inside its own best-effort catch, so every
  // test in this file would pass while never exercising the wire-up at all.
  mockCoreListSecrets.mockResolvedValue({ items: [] });
});

afterEach(() => {
  delete process.env.PAPERCLIP_DEFAULT_SERVICE_ACCOUNT_NAME;
});

describe("isK8s404", () => {
  it("returns false for non-Error values", () => {
    expect(isK8s404(null)).toBe(false);
    expect(isK8s404(undefined)).toBe(false);
    expect(isK8s404("string error")).toBe(false);
    expect(isK8s404(404)).toBe(false);
  });

  it("returns false for unrelated errors", () => {
    expect(isK8s404(new Error("something went wrong"))).toBe(false);
    expect(isK8s404(new Error("HTTP-Code: 500 Message: Internal Server Error"))).toBe(false);
  });

  it("detects 404 from v1.0+ message format", () => {
    const err = new Error("HTTP-Code: 404 Message: Unknown API Status Code! Body: ...");
    expect(isK8s404(err)).toBe(true);
  });

  it("detects 404 from v0.x response.statusCode", () => {
    const err = Object.assign(new Error("Not Found"), {
      response: { statusCode: 404 },
    });
    expect(isK8s404(err)).toBe(true);
  });

  it("detects 404 from v1.0+ response.status", () => {
    const err = Object.assign(new Error("Not Found"), {
      response: { status: 404 },
    });
    expect(isK8s404(err)).toBe(true);
  });

  it("detects 404 from direct statusCode property", () => {
    const err = Object.assign(new Error("Not Found"), { statusCode: 404 });
    expect(isK8s404(err)).toBe(true);
  });

  it("does not match non-404 status codes on response", () => {
    const err = Object.assign(new Error("Forbidden"), {
      response: { statusCode: 403 },
    });
    expect(isK8s404(err)).toBe(false);
  });
});

describe("buildPartialRunError", () => {
  const initLine = JSON.stringify({
    type: "system",
    subtype: "init",
    model: "claude-sonnet-4-6",
    session_id: "sess_abc",
  });

  it("returns parse-failure message when exitCode is 0", () => {
    expect(buildPartialRunError(0, "", "")).toBe("Failed to parse Claude JSON output");
    expect(buildPartialRunError(0, "claude-sonnet-4-6", initLine)).toBe(
      "Failed to parse Claude JSON output",
    );
  });

  it("returns generic exit message when stdout is empty", () => {
    expect(buildPartialRunError(1, "", "")).toBe("Claude exited with code 1");
    expect(buildPartialRunError(null, "", "")).toBe("Claude exited with code -1");
  });

  it("returns init-only message when stdout is init-only with non-zero exit code (FAR-101)", () => {
    const msg = buildPartialRunError(1, "claude-sonnet-4-6", initLine);
    expect(msg).toBe(
      "Claude exited immediately after init (model: claude-sonnet-4-6) (exit code 1) — the model may be unsupported or the session may have been rejected before producing output",
    );
  });

  it("includes model from parsedStream when stdout is init-only", () => {
    const msg = buildPartialRunError(null, "MiniMax-M2.7", initLine);
    expect(msg).toContain("MiniMax-M2.7");
    expect(msg).not.toContain("type");
    expect(msg).not.toContain("system");
  });

  it("uses first non-system line as content when present", () => {
    const stdout = [initLine, "Error: no API key configured"].join("\n");
    const msg = buildPartialRunError(1, "claude-sonnet-4-6", stdout);
    expect(msg).toBe("Claude exited with code 1: Error: no API key configured");
  });

  it("returns init-only message when stdout has init + result event but no plain content (structured artefact, not surfaced verbatim)", () => {
    // In production, buildPartialRunError is only called when parseClaudeStreamJson
    // returns null (no result event).  If somehow a result event appears here, the
    // raw JSON blob must not be shown — the init-only message is cleaner and avoids
    // leaking protocol internals to the UI.
    const resultLike = JSON.stringify({ type: "result", subtype: "error", result: "rate limit" });
    const stdout = [initLine, resultLike].join("\n");
    const msg = buildPartialRunError(2, "claude-sonnet-4-6", stdout);
    expect(msg).toContain("Claude exited immediately after init");
    expect(msg).toContain("claude-sonnet-4-6");
    expect(msg).not.toMatch(/\{.*type.*result/);
  });

  it("skips rate_limit_event and surfaces model hint (FAR-32 Anthropic/Nancy repro)", () => {
    // Reproduces the second variant from FAR-32: init event + rate_limit_event +
    // assistant event (thinking only, no result).  The rate_limit_event JSON blob
    // must not appear verbatim in the error message.
    const rateLimitEvent = JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", resetsAt: 1777056000, rateLimitType: "five_hour" },
      uuid: "3ab8f9eb-b9d6-4bf6-9c39-4608427717fc",
      session_id: "ad5f3e11-3c0c-4144-b53d-d4b959e57cee",
    });
    const stdout = [initLine, rateLimitEvent].join("\n");
    const msg = buildPartialRunError(null, "claude-opus-4-7", stdout);
    expect(msg).toContain("claude-opus-4-7");
    expect(msg).toContain("did not produce a result");
    expect(msg).not.toContain("rate_limit_event");
    expect(msg).not.toContain("rateLimitType");
  });

  it("skips assistant events and surfaces model hint (FAR-32: MiniMax-M2.7 output_tokens=0)", () => {
    // Reproduces the exact failure: init event + assistant event with only a
    // thinking block and output_tokens=0, no result event.  The assistant JSON
    // blob must not be surfaced verbatim as the error message.
    const assistantEvent = JSON.stringify({
      type: "assistant",
      message: {
        id: "063ad6038e4c889faa7c95168e007d73",
        type: "message",
        role: "assistant",
        content: [{ type: "thinking", thinking: "Let me start…", signature: "abc123" }],
        model: "MiniMax-M2.7",
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 11013, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    });
    const stdout = [initLine, assistantEvent].join("\n");
    const msg = buildPartialRunError(null, "MiniMax-M2.7", stdout);
    expect(msg).toContain("MiniMax-M2.7");
    expect(msg).toContain("did not produce a result");
    expect(msg).not.toContain("063ad6038e4c889faa7c95168e007d73");
    expect(msg).not.toContain("output_tokens");
    expect(msg).not.toContain("thinking");
  });

  it("skips user events alongside system events", () => {
    const userEvent = JSON.stringify({ type: "user", message: { role: "user", content: [] } });
    const stdout = [initLine, userEvent, "Error: API quota exceeded"].join("\n");
    const msg = buildPartialRunError(1, "claude-sonnet-4-6", stdout);
    expect(msg).toBe("Claude exited with code 1: Error: API quota exceeded");
  });

  it("null exitCode renders as -1 in message", () => {
    const msg = buildPartialRunError(null, "", "Some plain error text");
    expect(msg).toBe("Claude exited with code -1: Some plain error text");
  });

  it("skips multiple consecutive system events", () => {
    const anotherSystem = JSON.stringify({ type: "system", subtype: "other" });
    const stdout = [initLine, anotherSystem, "real error line"].join("\n");
    const msg = buildPartialRunError(1, "model-x", stdout);
    expect(msg).toBe("Claude exited with code 1: real error line");
  });

  it("appends pod terminated reason/message when state is provided (FAR-100)", () => {
    const msg = buildPartialRunError(1, "claude-sonnet-4-6", initLine, {
      exitCode: 1,
      reason: "Error",
      message: "model not supported",
      signal: null,
    });
    expect(msg).toContain("Claude exited immediately after init");
    expect(msg).toContain("claude-sonnet-4-6");
    expect(msg).toContain("[pod: reason=Error, message=model not supported]");
  });

  it("flags exit 137 as OOMKilled in pod cause", () => {
    const msg = buildPartialRunError(137, "claude-sonnet-4-6", initLine, {
      exitCode: 137,
      reason: "OOMKilled",
      message: null,
      signal: null,
    });
    expect(msg).toContain("[pod: reason=OOMKilled, SIGKILL (commonly OOMKilled)]");
  });

  it("appends pod cause to content-line message", () => {
    const stdout = [initLine, "Error: bad request"].join("\n");
    const msg = buildPartialRunError(1, "claude-sonnet-4-6", stdout, {
      exitCode: 1,
      reason: "Error",
      message: null,
      signal: null,
    });
    expect(msg).toBe("Claude exited with code 1: Error: bad request [pod: reason=Error]");
  });

  it("does not append anything when podState is null (back-compat)", () => {
    const msg = buildPartialRunError(1, "claude-sonnet-4-6", initLine, null);
    expect(msg).not.toContain("[pod:");
  });

  it("appends a container log tail for empty stdout failures", () => {
    const msg = buildPartialRunError(128, "claude-opus-5[1m]", "", {
      exitCode: 128,
      reason: "Error",
      message: null,
      signal: null,
    }, "OAuth failed: Bearer <redacted> and token=<redacted>");

    expect(msg).toContain("Claude exited with code 128");
    expect(msg).toContain("reason=Error");
    expect(msg).toContain("container_log=OAuth failed: Bearer <redacted>");
    expect(msg).toContain("token=<redacted>");
  });

  it("redacts sensitive tokens in container log diagnostics", () => {
    const diagnostic = extractContainerLogDiagnostic([
      "ignored",
      "OAuth failed: Bearer eyJhbGciOiFake.token and token=secret-value",
      "figma=figd_secret gbrain=gbrain_at_secret api_key=abc123",
    ].join("\n"));

    expect(diagnostic).toContain("OAuth failed: Bearer <redacted>");
    expect(diagnostic).toContain("token=<redacted>");
    expect(diagnostic).toContain("figd_<redacted>");
    expect(diagnostic).toContain("gbrain_at_<redacted>");
    expect(diagnostic).toContain("api_key=<redacted>");
    expect(diagnostic).not.toContain("eyJhbGciOiFake");
    expect(diagnostic).not.toContain("secret-value");
  });

  it("handles serialized diagnostic lines (BLO-67473)", () => {
    const diagnostic = extractContainerLogDiagnostic(
      String.raw`{"text":"OAuth\nBearer abc123\ntoken=secret-value \u001bsk-NOTAREAL0123"}`,
    );

    expect(diagnostic).not.toContain("abc123");
    expect(diagnostic).not.toContain("secret-value");
    expect(diagnostic).not.toContain("NOTAREAL0123");
  });
});

describe("classifyOrphan", () => {
  const taskId = "task-xyz";
  const sessionId = "sess-123";

  // --- Happy path: reattach ---
  it("returns reattach when taskId matches and both sessionIds match", () => {
    const job = makeJob({ taskId, sessionId });
    expect(classifyOrphan(job, { taskId, sessionId })).toBe("reattach");
  });

  it("returns reattach when taskId matches and expected sessionId is null (missing on current side)", () => {
    const job = makeJob({ taskId, sessionId });
    expect(classifyOrphan(job, { taskId, sessionId: null })).toBe("reattach");
  });

  it("returns reattach when taskId matches and job has no session-id label (missing on job side)", () => {
    const job = makeJob({ taskId });
    expect(classifyOrphan(job, { taskId, sessionId })).toBe("reattach");
  });

  it("returns reattach when taskId matches and neither side has a sessionId", () => {
    const job = makeJob({ taskId });
    expect(classifyOrphan(job, { taskId, sessionId: null })).toBe("reattach");
  });

  // --- Block: task unknown ---
  it("returns block_task_unknown when expected taskId is null", () => {
    const job = makeJob({ taskId, sessionId });
    expect(classifyOrphan(job, { taskId: null, sessionId })).toBe("block_task_unknown");
  });

  it("returns block_task_unknown when job has no task-id label", () => {
    const job = makeJob({ sessionId });
    expect(classifyOrphan(job, { taskId, sessionId })).toBe("block_task_unknown");
  });

  // --- Block: task mismatch ---
  it("returns block_task_mismatch when both sides have taskId but they differ", () => {
    const job = makeJob({ taskId: "task-other", sessionId });
    expect(classifyOrphan(job, { taskId, sessionId })).toBe("block_task_mismatch");
  });

  // --- Block: session mismatch ---
  it("returns block_session_mismatch when taskId matches but sessionIds differ", () => {
    const job = makeJob({ taskId, sessionId: "sess-other" });
    expect(classifyOrphan(job, { taskId, sessionId })).toBe("block_session_mismatch");
  });

  // --- Terminal orphan (caller filters these before classifyOrphan) ---
  it("returns reattach for terminal job (caller is responsible for filtering terminals)", () => {
    const job = makeJob({ taskId, sessionId, terminal: true });
    // classifyOrphan does not check terminal status — that is the caller's job
    expect(classifyOrphan(job, { taskId, sessionId })).toBe("reattach");
  });
});

// Regression: FAR-10 — waitForPod must throw on phase=Failed, not return the pod name.
// These tests cover describePodTerminatedError, the helper that waitForPod uses to build
// the error message before throwing.  Verifies that phase=Failed with no claude logs
// produces a structured, actionable error instead of silently entering the log-stream path.
describe("describePodTerminatedError", () => {
  it("includes exit code and reason when claude container status is available", () => {
    const cs = [
      {
        name: "claude",
        state: { terminated: { exitCode: 137, reason: "OOMKilled" } },
      },
    ] as k8s.V1ContainerStatus[];
    const msg = describePodTerminatedError("mypod", "Failed", cs);
    expect(msg).toContain("137");
    expect(msg).toContain("OOMKilled");
    expect(msg).toContain("phase=Failed");
  });

  it("falls back to message field when reason is absent", () => {
    const cs = [
      {
        name: "claude",
        state: { terminated: { exitCode: 1, message: "signal: killed" } },
      },
    ] as k8s.V1ContainerStatus[];
    const msg = describePodTerminatedError("mypod", "Failed", cs);
    expect(msg).toContain("signal: killed");
    expect(msg).toContain("1");
  });

  it("returns generic message when no claude container status is present", () => {
    const msg = describePodTerminatedError("mypod", "Failed", []);
    expect(msg).toBe("Pod mypod reached phase=Failed");
  });

  it("ignores non-claude containers", () => {
    const cs = [
      {
        name: "sidecar",
        state: { terminated: { exitCode: 0, reason: "Completed" } },
      },
    ] as k8s.V1ContainerStatus[];
    const msg = describePodTerminatedError("mypod", "Failed", cs);
    expect(msg).toBe("Pod mypod reached phase=Failed");
  });

  it("handles null exitCode gracefully", () => {
    const cs = [
      {
        name: "claude",
        state: { terminated: { exitCode: null, reason: "Error" } },
      },
    ] as unknown as k8s.V1ContainerStatus[];
    const msg = describePodTerminatedError("mypod", "Failed", cs);
    expect(msg).toContain("unknown");
    expect(msg).toContain("Error");
  });
});

describe("describeTruncationCause", () => {
  it("annotates exit code 137 as SIGKILL/OOM", () => {
    const msg = describeTruncationCause({ exitCode: 137, reason: "OOMKilled", message: "Memory cgroup out of memory", signal: null });
    expect(msg).toContain("exit code 137");
    expect(msg).toContain("SIGKILL");
    expect(msg).toContain("OOMKilled");
    expect(msg).toContain("Memory cgroup out of memory");
  });

  it("annotates exit code 143 as SIGTERM", () => {
    const msg = describeTruncationCause({ exitCode: 143, reason: null, message: null, signal: null });
    expect(msg).toContain("exit code 143");
    expect(msg).toContain("SIGTERM");
  });

  it("falls back to 'pod state unavailable' when state is null", () => {
    const msg = describeTruncationCause(null);
    expect(msg).toContain("pod state unavailable");
  });

  it("emits 'no exit code' when exitCode is null but state exists", () => {
    const msg = describeTruncationCause({ exitCode: null, reason: "Error", message: null, signal: null });
    expect(msg).toContain("no exit code");
    expect(msg).toContain("reason=Error");
  });
});

describe("execute: all-invalid agent.id (N4)", () => {
  it("returns hard error without creating a Job when agent.id sanitizes to null", async () => {
    const logs: string[] = [];
    const result = await execute({
      runId: "run-001",
      agent: { id: "@@@", companyId: "co1", name: "Bad Agent", adapterType: "claude_k8s", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {},
      context: {},
      onLog: async (_stream, msg) => { logs.push(msg); },
    });
    expect(result.errorCode).toBe("k8s_agent_id_invalid");
    expect(result.errorMessage).toContain("@@@");
    // getSelfPodInfo must NOT have been called (early return before K8s calls)
    const { getSelfPodInfo } = await import("./k8s-client.js");
    expect(getSelfPodInfo).not.toHaveBeenCalled();
  });
});


// ─── Helpers shared across execute() integration tests ───────────────────────

/**
 * ownerReferences entry the Job controller stamps on every pod it creates.
 * Pod fixtures must carry it (or a controller-uid label) to be read as THIS
 * execution's pod — a same-name pod without it is a stale earlier attempt and
 * is ignored (BLO-34577, `selectJobOwnedPod`).
 */
function jobOwnerRef(uid: string, name = "ac-job") {
  return { apiVersion: "batch/v1", kind: "Job", name, uid, controller: true, blockOwnerDeletion: true };
}

function makeCtx(overrides: Partial<AdapterExecutionContext> = {}): AdapterExecutionContext {
  return {
    runId: "run-test-001",
    agent: {
      id: "agent-abc",
      companyId: "co1",
      name: "Test Agent",
      adapterType: "claude_k8s",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
      isolation: { isolationMode: "shared", isolationKey: "agent-shared:agent-abc" },
    },
    config: {},
    context: {},
    onLog: vi.fn().mockResolvedValue(undefined),
    onExternalRuntimeLaunched: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as AdapterExecutionContext;
}

describe("execute: isolation descriptor is required for the data volume", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockReadSkillEntries.mockResolvedValue([]);
    mockGetSelfPodInfo.mockResolvedValue(makeSelfPodResult());
    mockBatchListJobs.mockResolvedValue({ items: [] });
    mockPrepareBundle.mockResolvedValue(makeBundle());
    mockBatchCreateJob.mockResolvedValue({ metadata: { uid: "uid-1" } });
  });

  it("creates no Job when the run has no isolation descriptor", async () => {
    const result = await execute(
      makeCtx({ runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null } }),
    );
    expect(result.errorCode).toBe("k8s_isolation_key_invalid");
    expect(result.errorMessage).toContain("whole data volume");
    expect(mockBatchCreateJob).not.toHaveBeenCalled();
  });
});

function makeIsolatedRuntime(isolationKey: string): AdapterExecutionContext["runtime"] {
  return {
    sessionId: null,
    sessionParams: null,
    sessionDisplayId: null,
    taskKey: null,
    isolation: {
      isolationMode: "workspace",
      isolationKey,
      workspaceRoot: "/paperclip/workspaces/workspace-1",
      homeRoot: "/paperclip/k8s-isolation/workspace-1/home",
      sessionRoot: "/paperclip/k8s-isolation/workspace-1/session",
      cacheRoot: "/runtime-cache/paperclip-workspaces/workspace-1/cache",
      tmpRoot: "/runtime-cache/paperclip-workspaces/workspace-1/tmp",
      storage: {
        workspace: "persistent",
        home: "persistent",
        session: "persistent",
        cache: "ephemeral",
      },
      sessionScope: { taskKey: "task-current", isolationKey },
    } as NonNullable<AdapterExecutionContext["runtime"]["isolation"]>,
  };
}

// execute() pre-creates every scoped `subPath` target with a real recursive
// `fs.mkdir` (BLO-32734). `makeIsolatedRuntime`'s roots sit on `/paperclip`,
// so unmocked that writes onto whatever volume the suite runs beside — on an
// agent pod, the live shared PVC. Every describe whose tests drive execute()
// with that runtime stubs `mkdir` (spied on the same default-export object
// execute.ts calls through); this asserts the stub actually intercepted them.
const ISOLATED_RUNTIME_SCOPED_DIRS = [
  "/paperclip/workspaces/workspace-1",
  "/paperclip/k8s-isolation/workspace-1/home",
  "/paperclip/k8s-isolation/workspace-1/session",
  "/paperclip/work/co1",
  "/paperclip/wt/co1",
];

function expectScopedDirsPreCreatedThroughMock(): void {
  for (const dir of ISOLATED_RUNTIME_SCOPED_DIRS) {
    expect(fsPromises.mkdir).toHaveBeenCalledWith(dir, { recursive: true });
  }
}

function makeSelfPodResult() {
  return {
    namespace: "paperclip",
    image: "paperclipai/paperclip:latest",
    imagePullSecrets: [],
    dnsConfig: undefined,
    nodeSelector: {},
    tolerations: [],
    pvcClaimName: "paperclip-data",
    secretVolumes: [],
    inheritedEnv: {},
    inheritedEnvValueFrom: [],
    inheritedEnvFrom: [],
  };
}

function makeBundle() {
  return {
    bundleKey: "test-bundle",
    rootDir: "/tmp/test-bundle",
    addDir: "/tmp/test-bundle",
    instructionsFilePath: null,
  };
}

// Valid minimal Claude stream-json output used in happy-path tests.
const CLAUDE_HAPPY_OUTPUT = [
  JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-4-6", session_id: "sess_test123" }),
  JSON.stringify({
    type: "result",
    subtype: "success",
    result: "Done.",
    session_id: "sess_test123",
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10 },
    total_cost_usd: 0.001,
  }),
].join("\n") + "\n";

describe("execute: stdout accumulator regression", () => {
  it("assigns the captured pod log to the outer stdout used by the parser", async () => {
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(/\n\s*stdout = tailResult\.status === "fulfilled" \? tailResult\.value : "";/);
    expect(source).not.toMatch(/\n\s*let stdout = tailResult\.status === "fulfilled" \? tailResult\.value : "";/);
  });
});

describe("execute: pod log transport selection (PEN-5120)", () => {
  // Source-level, in the same idiom as the accumulator regression above, and for
  // the same reason: the choice between the two transports is made once, inside
  // a function this suite cannot drive to the collection stage without standing
  // up a whole live-pod harness. What matters is not reachable by behaviour here
  // but IS reachable by structure — so pin the structure.

  it("NEGATIVE CONTROL: the shared-claim path still goes through tailPodLogFile", async () => {
    // Done-when #2 for PEN-5120: today's fleet behaviour is unchanged. The file
    // tail must remain the ELSE branch, reached whenever the builder did not
    // report the transcript as streamed — not merely "present somewhere".
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(
      /:\s*tailPodLogFile\(podLogPath,\s*\{\s*onLog:\s*wrappedOnLog,\s*stopSignal:\s*logStopSignal\s*\}\);/,
    );
  });

  it("gates the stream collector on the builder's flag and a resolved pod name", async () => {
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(/const collectStdout = podLogStreamed && podName\s*\n?\s*\?\s*collectPodLogFromContainerStdout\(/);
  });

  it("takes the flag from the builder rather than re-deriving the claim", async () => {
    // A second derivation here could disagree with the one that shaped the pod
    // command, and the permissive direction of that disagreement is a server
    // tailing a file no pod writes.
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(/podLogStreamed = built\.podLogStreamedToContainerStdout;/);
    expect(source).not.toMatch(/podLogStreamed = !serverHoldsJobDataClaim/);
  });

  it("skips the on-disk re-read only on the streamed path", async () => {
    // The re-read compares lengths against a file THIS process wrote from the
    // same accumulator, so on the streamed path it can only ever differ by the
    // trailing newline — and would print a misleading warning every run.
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(/if \(podLogPath && !podLogStreamed\) \{/);
  });
});

describe("execute: process signal handlers (BLO-49139)", () => {
  it("registers no process signal listener", async () => {
    // The host server owns shutdown. This adapter used to re-raise SIGTERM
    // from a `once` listener, which killed the host's drain mid-flight.
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).not.toMatch(/process\.(on|once|addListener|prependListener|prependOnceListener)\(\s*["'`]SIG/);
    expect(source).not.toMatch(/process\.kill\(\s*process\.pid/);
  });
});

// ─── execute: per-agent workspace claim (PEN-4932 stage 4b) ──────────────────

describe("execute: per-agent workspace claim", () => {
  let mkdirSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    mkdirSpy = vi.spyOn(fsPromises, "mkdir").mockResolvedValue(undefined);
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    mockReadSkillEntries.mockResolvedValue([]);
    mockGetSelfPodInfo.mockResolvedValue(makeSelfPodResult());
    mockPrepareBundle.mockResolvedValue(makeBundle());
    mockBatchListJobs.mockResolvedValue({ items: [] });
    // Stop the run at Job creation: everything this suite asserts has already
    // happened by then, and the manifest is readable off the rejected call.
    mockBatchCreateJob.mockRejectedValue(new Error("create reached"));
  });

  afterEach(() => {
    mkdirSpy.mockRestore();
    vi.unstubAllGlobals();
    delete process.env.PAPERCLIP_API_URL;
  });

  /** The `data` volume of the Job this run tried to create. */
  function createdDataClaim(): string | undefined {
    const body = mockBatchCreateJob.mock.calls[0]?.[0]?.body;
    return body?.spec?.template?.spec?.volumes?.find((v: { name: string }) => v.name === "data")
      ?.persistentVolumeClaim?.claimName;
  }

  it("NEGATIVE CONTROL: touches no PVC API and mounts the shared claim when not opted in", async () => {
    // This is the whole fleet today. The gate defaults off, so the PVC calls are
    // not merely unused — they are never reached.
    const result = await execute(makeCtx());
    expect(result.errorCode).toBe("k8s_job_create_failed");
    expect(mockGetPvc).not.toHaveBeenCalled();
    expect(mockCreatePvc).not.toHaveBeenCalled();
    expect(createdDataClaim()).toBe("paperclip-data");
  });

  it("provisions this agent's claim and mounts THAT claim on the Job", async () => {
    // The join the swap is: the claim the server creates and the claim the Job
    // mounts have to be one object. Asserted as an equality between the two
    // observed names rather than against a literal, so a drift between the
    // provisioner's derivation and the builder's cannot pass.
    mockGetPvc.mockResolvedValue(null);
    mockCreatePvc.mockResolvedValue({});

    const result = await execute(makeCtx({ config: { enablePerAgentWorkspaceVolume: true } } as Partial<AdapterExecutionContext>));

    expect(result.errorCode).toBe("k8s_job_create_failed");
    const [createdNamespace, createdBody] = mockCreatePvc.mock.calls[0] ?? [];
    expect(createdNamespace).toBe("paperclip");
    expect(createdBody?.metadata?.name).toBe("agent-workspace-agent-abc");
    // RWX, not RWO — an agent's concurrent run pods land on different nodes.
    expect(createdBody?.spec?.accessModes).toEqual(["ReadWriteMany"]);
    expect(createdBody?.metadata?.labels?.["paperclip.io/agent-id"]).toBe("agent-abc");
    expect(createdDataClaim()).toBe(createdBody?.metadata?.name);
    expect(createdDataClaim()).not.toBe("paperclip-data");
  });

  it("adopts an existing claim without creating a second one", async () => {
    mockGetPvc.mockResolvedValue({ spec: { accessModes: ["ReadWriteMany"] } });

    await execute(makeCtx({ config: { enablePerAgentWorkspaceVolume: true } } as Partial<AdapterExecutionContext>));

    expect(mockCreatePvc).not.toHaveBeenCalled();
    expect(createdDataClaim()).toBe("agent-workspace-agent-abc");
  });

  it("provisions NOTHING when an operator claim outranks the per-agent one", async () => {
    // `resolveDataClaimName` puts `workspaceVolumeClaim` above the per-agent
    // claim, so for an agent carrying both, the per-agent PVC is never mounted.
    // Creating and re-reading it every run would be waste — and a transient API
    // error on that unused claim would fail the run for a volume the Job does
    // not use. (Ally, #3172.)
    await execute(
      makeCtx({
        config: { enablePerAgentWorkspaceVolume: true, workspaceVolumeClaim: "operator-claim" },
      } as Partial<AdapterExecutionContext>),
    );

    expect(mockGetPvc).not.toHaveBeenCalled();
    expect(mockCreatePvc).not.toHaveBeenCalled();
    expect(createdDataClaim()).toBe("operator-claim");
  });

  it("fails the run and creates NO Job when the claim cannot be provisioned", async () => {
    // Fail closed. The alternative — falling back to the shared claim — would
    // quietly restore the node-wide blast radius on exactly the runs where
    // something is already wrong, and would deliver the prompt bundle for the
    // wrong claim shape.
    mockGetPvc.mockRejectedValue(new Error("HTTP-Code: 500 Message: Internal Server Error"));

    const result = await execute(makeCtx({ config: { enablePerAgentWorkspaceVolume: true } } as Partial<AdapterExecutionContext>));

    expect(result.errorCode).toBe("k8s_agent_workspace_pvc_failed");
    expect(result.errorMessage).toContain("agent-workspace-agent-abc");
    expect(mockBatchCreateJob).not.toHaveBeenCalled();
  });

  it("refuses to adopt a claim that is not ReadWriteMany", async () => {
    // RWO on a claim several concurrent pods mount is `Multi-Attach`, which
    // wedges every concurrent run of this agent — worse than the blast radius
    // being fixed. `accessModes` is immutable on a bound PVC, so this is not
    // repairable under a run.
    mockGetPvc.mockResolvedValue({ spec: { accessModes: ["ReadWriteOnce"] } });

    const result = await execute(makeCtx({ config: { enablePerAgentWorkspaceVolume: true } } as Partial<AdapterExecutionContext>));

    expect(result.errorCode).toBe("k8s_agent_workspace_pvc_failed");
    expect(result.errorMessage).toContain("ReadWriteMany");
    expect(mockBatchCreateJob).not.toHaveBeenCalled();
  });
});

// ─── execute: concurrency guard paths ────────────────────────────────────────

describe("execute: concurrency guard", () => {
  let mkdirSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    mkdirSpy = vi.spyOn(fsPromises, "mkdir").mockResolvedValue(undefined);
    vi.clearAllMocks();
    // As the real API answers a read of a Job that was never created.
    mockBatchReadJob.mockRejectedValue(new ApiException(404, "Not Found", {}, {}));
    vi.unstubAllGlobals();
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: "prior-run", status: "running", startedAt: new Date().toISOString() }),
    }));
    mockReadSkillEntries.mockResolvedValue([]);
    mockGetSelfPodInfo.mockResolvedValue(makeSelfPodResult());
    // Model the real API: a successful pod delete makes the pods go
    // away, so the BLO-35486 teardown poll observes an empty list. Tests that
    // want the "pod outlived teardown" branch override this.
    mockCoreDeletePod.mockImplementation(async () => {
      mockCoreListPods.mockResolvedValue({ items: [] });
      return {};
    });
  });

  afterEach(() => {
    mkdirSpy.mockRestore();
    vi.unstubAllGlobals();
    delete process.env.PAPERCLIP_API_URL;
  });

  it("returns k8s_concurrency_guard_unreachable when listNamespacedJob throws", async () => {
    mockBatchListJobs.mockRejectedValue(new Error("K8s API unavailable"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await execute(makeCtx());
      expect(result.errorCode).toBe("k8s_concurrency_guard_unreachable");
      expect(result.errorMessage).toContain("K8s API unavailable");
      const line = warn.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes("claude_k8s.concurrency_guard_unreachable"));
      expect(line).toBeDefined();
      expect(JSON.parse(line!)).toMatchObject({ error: "K8s API unavailable", errorName: "Error", mutexWaitMs: expect.any(Number) });
    } finally {
      warn.mockRestore();
    }
  });

  it("fails closed when listNamespacedJob never settles", async () => {
    vi.useFakeTimers();
    try {
      mockBatchListJobs.mockImplementation(() => new Promise(() => {}));
      const resultPromise = execute(makeCtx());

      await vi.advanceTimersByTimeAsync(15_000);
      const result = await resultPromise;

      expect(result.errorCode).toBe("k8s_concurrency_guard_unreachable");
      expect(result.errorMessage).toContain("timed out after 15s");
      expect(mockBatchCreateJob).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  const guardLines = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes("claude_k8s.concurrency_guard_list_"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  it("logs that a timed-out guard list later settled, and how late", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mockBatchListJobs.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve({ items: [] }), 22_000)),
      );
      const resultPromise = execute(makeCtx());

      await vi.advanceTimersByTimeAsync(15_000);
      const result = await resultPromise;
      expect(result.errorCode).toBe("k8s_concurrency_guard_unreachable");
      expect(guardLines(warn)).toEqual([
        expect.objectContaining({ event: "claude_k8s.concurrency_guard_list_slow", waitedMs: 15_000, timedOut: true }),
      ]);

      await vi.advanceTimersByTimeAsync(7_000);
      expect(guardLines(warn)[1]).toMatchObject({
        event: "claude_k8s.concurrency_guard_list_settled_late",
        outcome: "ok",
        elapsedMs: 22_000,
      });
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("logs a late guard list failure by error name only", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mockBatchListJobs.mockImplementation(
        () => new Promise((_resolve, reject) => setTimeout(() => reject(new TypeError("secret body")), 20_000)),
      );
      const resultPromise = execute(makeCtx());
      await vi.advanceTimersByTimeAsync(20_000);
      await resultPromise;

      const late = guardLines(warn)[1]!;
      expect(late).toMatchObject({ outcome: "failed", errorName: "TypeError", elapsedMs: 20_000 });
      expect(JSON.stringify(late)).not.toContain("secret body");
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("logs a slow guard list that beats the deadline, and nothing for a fast one", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mockBatchListJobs.mockImplementation(
        () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("boom")), 6_000)),
      );
      const slow = execute(makeCtx());
      await vi.advanceTimersByTimeAsync(6_000);
      await slow;
      expect(guardLines(warn)).toEqual([
        expect.objectContaining({ event: "claude_k8s.concurrency_guard_list_slow", waitedMs: 6_000, timedOut: false }),
      ]);

      warn.mockClear();
      mockBatchListJobs.mockRejectedValue(new Error("boom"));
      await execute(makeCtx());
      expect(guardLines(warn)).toEqual([]);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("returns k8s_concurrent_run_blocked when reattach disabled and orphan is running", async () => {
    const orphan = makeJob({ runId: "prior-run", agentId: "agent-abc", terminal: false });
    mockBatchListJobs.mockResolvedValue({ items: [orphan] });
    const result = await execute(makeCtx({ config: { reattachOrphanedJobs: false } } as Partial<AdapterExecutionContext>));
    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
    expect(result.errorMessage).toContain("active run");
  });

  it("deletes stale orphan and proceeds when the run-id lookup is terminal", async () => {
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    const orphan = makeJob({ runId: "prior-run", agentId: "agent-abc", taskId: "task-current" });
    mockBatchListJobs.mockResolvedValue({ items: [orphan] });
    mockBatchDeleteJob.mockResolvedValue({});
    mockBatchCreateJob.mockRejectedValue(new Error("create reached"));
    mockPrepareBundle.mockResolvedValue(makeBundle());
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: "prior-run", status: "failed", finishedAt: "2026-05-25T00:00:00.000Z" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({ context: { taskId: "task-current" }, authToken: "token-1" } as Partial<AdapterExecutionContext>));

    expect(fetchMock).toHaveBeenCalledWith("https://paperclip.test/api/heartbeat-runs/prior-run", {
      headers: { Authorization: "Bearer token-1" },
    });
    expect(mockBatchDeleteJob).toHaveBeenCalledWith({
      name: "ac-job",
      namespace: "paperclip",
      body: { propagationPolicy: "Background" },
    });
    expect(result.errorCode).toBe("k8s_job_create_failed");
    expect(result.errorMessage).toContain("create reached");
  });

  // BLO-39114: this path reaps *another* run's Job, and it is the only code
  // that will ever delete that run's pod log — the run died before reaching
  // its own cleanupJob.  It omitted podLogPath, so the file leaked forever.
  it("reaps the stale run's pod log when it deletes that run's Job", async () => {
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    const tmpRoot = path.join(os.tmpdir(), "blo-39114-admission");
    await mkdir(tmpRoot, { recursive: true });
    const stalePodLog = path.join(tmpRoot, "prior-run.pod.ndjson");
    await writeFile(stalePodLog, '{"type":"system"}\n', "utf-8");
    try {
      const orphan = makeJob({
        runId: "prior-run",
        agentId: "agent-abc",
        taskId: "task-current",
        podLogPath: stalePodLog,
      });
      mockBatchListJobs.mockResolvedValue({ items: [orphan] });
      mockBatchDeleteJob.mockResolvedValue({});
      mockBatchCreateJob.mockRejectedValue(new Error("create reached"));
      mockPrepareBundle.mockResolvedValue(makeBundle());
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: "prior-run", status: "failed", finishedAt: "2026-05-25T00:00:00.000Z" }),
      }));

      await execute(makeCtx({ context: { taskId: "task-current" }, authToken: "token-1" } as Partial<AdapterExecutionContext>));

      expect(await stat(stalePodLog).then(() => true, () => false)).toBe(false);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  // BLO-39114 review: the annotation is read verbatim off a mutable Job, so
  // this is the one cleanupJob call whose path is externally sourced.  An
  // annotation that is not shaped like a pod log must not reach fs.unlink.
  it("refuses to unlink a stale Job's annotation that is not shaped like a pod log", async () => {
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    const tmpRoot = path.join(os.tmpdir(), "blo-39114-implausible");
    await mkdir(tmpRoot, { recursive: true });
    const bystander = path.join(tmpRoot, "not-a-pod-log.yaml");
    await writeFile(bystander, "kind: Config\n", "utf-8");
    const onLog = vi.fn();
    try {
      mockBatchListJobs.mockResolvedValue({
        items: [makeJob({ runId: "prior-run", agentId: "agent-abc", taskId: "task-current", podLogPath: bystander })],
      });
      mockBatchDeleteJob.mockResolvedValue({});
      mockBatchCreateJob.mockRejectedValue(new Error("create reached"));
      mockPrepareBundle.mockResolvedValue(makeBundle());
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: "prior-run", status: "failed", finishedAt: "2026-05-25T00:00:00.000Z" }),
      }));

      await execute(makeCtx({ context: { taskId: "task-current" }, onLog, authToken: "token-1" } as Partial<AdapterExecutionContext>));

      // The file survives...
      expect(await stat(bystander).then(() => true, () => false)).toBe(true);
      // ...and the refusal is reported, not silent.
      expect(onLog).toHaveBeenCalledWith("stderr", expect.stringContaining("refusing to unlink it"));
      // The Job itself is still reaped — the guard is about the file only.
      expect(mockBatchDeleteJob).toHaveBeenCalled();
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("reaps a stale orphan without the pod-teardown wait", async () => {
    // BLO-35486: only listNamespacedJob is inside the 15s guard timeout; the
    // reap loop is not. Waiting for pods here would add up to 60s per stale
    // Job, serially, at every run start, with nothing bounding it.
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    const orphan = makeJob({ runId: "prior-run", agentId: "agent-abc", taskId: "task-current" });
    mockBatchListJobs.mockResolvedValue({ items: [orphan] });
    mockBatchDeleteJob.mockResolvedValue({});
    mockBatchCreateJob.mockRejectedValue(new Error("create reached"));
    mockPrepareBundle.mockResolvedValue(makeBundle());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));
    // The orphan still has a pod.  Without the opt-out, the teardown wait would
    // list it and issue a per-pod delete; with it, nothing touches pods.  (With
    // the reset mock, the list returned undefined, read as `gone`, and this
    // assertion passed with the opt-out deleted.)
    mockCoreListPods.mockResolvedValueOnce({ items: [{ metadata: { name: "ac-job-pod" } }] });

    const result = await execute(makeCtx({ context: { taskId: "task-current" } } as Partial<AdapterExecutionContext>));

    expect(result.errorCode).toBe("k8s_job_create_failed");
    expect(mockBatchDeleteJob).toHaveBeenCalledWith(expect.objectContaining({ name: "ac-job" }));
    expect(mockCoreDeletePod).not.toHaveBeenCalled();
  });

  it("deletes stale orphan and proceeds when the run-id lookup is missing", async () => {
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    const orphan = makeJob({ runId: "missing-run", agentId: "agent-abc", taskId: "task-current" });
    mockBatchListJobs.mockResolvedValue({ items: [orphan] });
    mockBatchDeleteJob.mockResolvedValue({});
    mockBatchCreateJob.mockRejectedValue(new Error("create reached"));
    mockPrepareBundle.mockResolvedValue(makeBundle());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));

    const result = await execute(makeCtx({ context: { taskId: "task-current" } } as Partial<AdapterExecutionContext>));

    expect(mockBatchDeleteJob).toHaveBeenCalledWith({
      name: "ac-job",
      namespace: "paperclip",
      body: { propagationPolicy: "Background" },
    });
    expect(result.errorCode).toBe("k8s_job_create_failed");
  });

  it("blocks when the run-id lookup is still active", async () => {
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    const orphan = makeJob({ runId: "active-run", agentId: "agent-abc", taskId: "task-current" });
    mockBatchListJobs.mockResolvedValue({ items: [orphan] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: "active-run", status: "running", startedAt: new Date().toISOString() }),
    }));

    const result = await execute(makeCtx({ context: { taskId: "task-current" } } as Partial<AdapterExecutionContext>));

    expect(mockBatchDeleteJob).not.toHaveBeenCalled();
    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
    expect(result.errorMessage).toContain("active run");
  });

  it("ignores only the exact persisted lifecycle Job for the current run", async () => {
    const current = makeJob({ runId: "run-test-001", agentId: "agent-abc", name: "current-job", uid: "current-uid" });
    mockBatchListJobs.mockResolvedValue({ items: [current] });
    mockBatchCreateJob.mockRejectedValue(new Error("create reached"));
    mockPrepareBundle.mockResolvedValue(makeBundle());

    const result = await execute(makeCtx({
      externalRuntime: { reservationId: "reservation-1", slotId: 0, jobName: "current-job", jobUid: "current-uid" },
    }));

    expect(result.errorCode).toBe("k8s_job_create_failed");
    expect(result.errorMessage).toContain("create reached");
  });

  it("blocks a second same-run Job even when the current lifecycle Job is present", async () => {
    const current = makeJob({ runId: "run-test-001", agentId: "agent-abc", name: "current-job", uid: "current-uid" });
    const duplicate = makeJob({ runId: "run-test-001", agentId: "agent-abc", name: "duplicate-job", uid: "duplicate-uid" });
    mockBatchListJobs.mockResolvedValue({ items: [current, duplicate] });

    const result = await execute(makeCtx({
      externalRuntime: { reservationId: "reservation-1", slotId: 0, jobName: "current-job", jobUid: "current-uid" },
    }));

    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
    expect(result.errorMessage).toContain("duplicate-job");
    expect(mockBatchCreateJob).not.toHaveBeenCalled();
  });

  it("allows active jobs with a different isolation key", async () => {
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    const other = makeJob({
      runId: "active-run",
      agentId: "agent-abc",
      taskId: "task-other",
      isolationMode: "workspace",
      isolationKey: "other-key",
    });
    mockBatchListJobs.mockResolvedValue({ items: [other] });
    mockBatchCreateJob.mockRejectedValue(new Error("create reached"));
    mockPrepareBundle.mockResolvedValue(makeBundle());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: "active-run", status: "running", startedAt: new Date().toISOString() }),
    }));

    const result = await execute(makeCtx({
      config: { isolationMode: "isolated", isolationKey: "ignored-config-key" },
      runtime: makeIsolatedRuntime("current-key"),
    }));

    expect(result.errorCode).toBe("k8s_job_create_failed");
    expect(result.errorMessage).toContain("create reached");
    expect(mockPrepareBundle).toHaveBeenCalledWith(expect.objectContaining({
      rootDir: expect.stringContaining("current-key/prompt-cache"),
    }));
    expectScopedDirsPreCreatedThroughMock();
  });

  // BLO-37760. `rootDir` is a POD address, but the bundle is written by THIS
  // process, which reaches the volume at SELF_POD_DATA_MOUNT_PATH. Under a
  // custom workspaceMountPath the two diverge, so execute() must hand over both
  // mounts — and the config-source root must be derived from the pod's mount
  // rather than from a literal /paperclip.
  it("hands the prompt bundle both address spaces under a custom workspaceMountPath", async () => {
    mockBatchListJobs.mockResolvedValue({ items: [] });
    mockBatchCreateJob.mockRejectedValue(new Error("create reached"));
    mockPrepareBundle.mockResolvedValue(makeBundle());

    const result = await execute(makeCtx({
      config: {
        isolationMode: "isolated",
        isolationKey: "key-1",
        workspaceMountPath: "/srv/agent-data",
      },
    }));

    expect(result.errorCode).toBe("k8s_job_create_failed");
    const args = mockPrepareBundle.mock.calls.at(-1)?.[0];
    // The root the container will be handed lives under the POD's mount.
    expect(args.rootDir.startsWith("/srv/agent-data/")).toBe(true);
    expect(args.rootDir.endsWith("/prompt-cache")).toBe(true);
    expect(args.rootDir.startsWith("/paperclip/")).toBe(false);
    // ...and both mounts are supplied, so the writer can translate it.
    const { SELF_POD_DATA_MOUNT_PATH } = await import("./k8s-client.js");
    expect(args.podDataMountPath).toBe("/srv/agent-data");
    expect(args.serverDataMountPath).toBe(SELF_POD_DATA_MOUNT_PATH);
    expect(args.podDataMountPath).not.toBe(args.serverDataMountPath);
  });

  // A RUNTIME isolation descriptor leaves `promptCacheRoot` empty, so
  // `resolvePromptCacheRoot` falls through to its own derived root — a
  // different branch from the config-source case above, and the one that used
  // to hardcode `/paperclip`. Reverting that derivation must turn this red.
  it("derives the runtime-descriptor prompt-cache fallback from the pod mount, not a literal /paperclip", async () => {
    mockBatchListJobs.mockResolvedValue({ items: [] });
    mockBatchCreateJob.mockRejectedValue(new Error("create reached"));
    mockPrepareBundle.mockResolvedValue(makeBundle());

    await execute(makeCtx({
      config: { workspaceMountPath: "/srv/agent-data" },
      runtime: makeIsolatedRuntime("key-1"),
    }));

    const args = mockPrepareBundle.mock.calls.at(-1)?.[0];
    expect(args.rootDir).toBe(
      "/srv/agent-data/instances/default/data/k8s-isolation/co1/agent-abc/key-1/prompt-cache",
    );
    expect(args.rootDir.startsWith("/paperclip/")).toBe(false);
  });

  // The no-op control for the same path: the default mount is the only
  // configuration in production use.
  it("keeps the default-mount prompt-cache root and mounts byte-identical", async () => {
    mockBatchListJobs.mockResolvedValue({ items: [] });
    mockBatchCreateJob.mockRejectedValue(new Error("create reached"));
    mockPrepareBundle.mockResolvedValue(makeBundle());

    await execute(makeCtx({ config: { isolationMode: "isolated", isolationKey: "key-1" } }));

    const args = mockPrepareBundle.mock.calls.at(-1)?.[0];
    const { SELF_POD_DATA_MOUNT_PATH } = await import("./k8s-client.js");
    expect(args.rootDir.startsWith(`${SELF_POD_DATA_MOUNT_PATH}/`)).toBe(true);
    expect(args.podDataMountPath).toBe(SELF_POD_DATA_MOUNT_PATH);
    expect(args.serverDataMountPath).toBe(SELF_POD_DATA_MOUNT_PATH);
  });

  it("recognizes legacy isolated labels when allowing a different isolation key", async () => {
    const other = makeJob({
      runId: "active-run",
      agentId: "agent-abc",
      taskId: "task-other",
      isolationMode: "isolated",
      isolationKey: "legacy-other-key",
    });
    mockBatchListJobs.mockResolvedValue({ items: [other] });
    mockBatchCreateJob.mockRejectedValue(new Error("create reached"));
    mockPrepareBundle.mockResolvedValue(makeBundle());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: "active-run", status: "running", startedAt: new Date().toISOString() }),
    }));

    const result = await execute(makeCtx({ runtime: makeIsolatedRuntime("current-key") }));

    expect(result.errorCode).toBe("k8s_job_create_failed");
    expect(result.errorMessage).toContain("create reached");
    expectScopedDirsPreCreatedThroughMock();
  });

  it("blocks active jobs with the same isolation key", async () => {
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    const same = makeJob({
      runId: "active-run",
      agentId: "agent-abc",
      taskId: "task-current",
      isolationMode: "workspace",
      isolationKey: "same-key",
    });
    mockBatchListJobs.mockResolvedValue({ items: [same] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: "active-run", status: "running", startedAt: new Date().toISOString() }),
    }));

    const result = await execute(makeCtx({ runtime: makeIsolatedRuntime("same-key") }));

    expect(mockBatchCreateJob).not.toHaveBeenCalled();
    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
  });

  it("reports the conflicting isolation key, task, and session for an isolated block", async () => {
    const same = makeJob({
      runId: "active-run",
      agentId: "agent-abc",
      taskId: "task-conflict",
      sessionId: "session-conflict",
      isolationMode: "workspace",
      isolationKey: "same-key",
    });
    mockBatchListJobs.mockResolvedValue({ items: [same] });
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return { ok: true, status: 202 };
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: "active-run", status: "running", startedAt: new Date().toISOString() }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      authToken: "run-token",
      runtime: makeIsolatedRuntime("same-key"),
    }));

    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
    const reportCall = fetchMock.mock.calls.find(([url, init]) =>
      String(url).endsWith("/api/metrics/claude-k8s/concurrent-run-blocked")
      && (init as RequestInit | undefined)?.method === "POST"
    );
    expect(reportCall).toBeDefined();
    expect(JSON.parse((reportCall![1] as RequestInit).body as string)).toEqual({
      agentId: "agent-abc",
      companyId: "co1",
      reason: "live_job_for_active_run",
      isolationMode: "workspace",
      isolationKey: "same-key",
      taskKey: "task-conflict",
      sessionId: "session-conflict",
    });
  });

  it("fails closed and reports unknown isolation metadata for an unlabeled live Job", async () => {
    const unlabeled = makeJob({
      runId: "active-run",
      agentId: "agent-abc",
      taskId: "task-conflict",
    });
    mockBatchListJobs.mockResolvedValue({ items: [unlabeled] });
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return { ok: true, status: 202 };
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: "active-run", status: "running", startedAt: new Date().toISOString() }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      authToken: "run-token",
      runtime: makeIsolatedRuntime("current-key"),
    }));

    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
    const reportCall = fetchMock.mock.calls.find(([url, init]) =>
      String(url).endsWith("/api/metrics/claude-k8s/concurrent-run-blocked")
      && (init as RequestInit | undefined)?.method === "POST"
    );
    expect(reportCall).toBeDefined();
    expect(JSON.parse((reportCall![1] as RequestInit).body as string)).toMatchObject({
      reason: "unknown_isolation_blocked",
      isolationMode: "workspace",
      isolationKey: "current-key",
      taskKey: "task-conflict",
    });
  });

  it("reports shared-mode serialization without changing the fail-closed result", async () => {
    const active = makeJob({
      runId: "active-run",
      agentId: "agent-abc",
      taskId: "task-conflict",
      isolationMode: "shared",
      isolationKey: "agent-sharedagent-abc",
    });
    mockBatchListJobs.mockResolvedValue({ items: [active] });
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return { ok: true, status: 202 };
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: "active-run", status: "running", startedAt: new Date().toISOString() }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({ authToken: "run-token" }));

    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
    const reportCall = fetchMock.mock.calls.find(([url, init]) =>
      String(url).endsWith("/api/metrics/claude-k8s/concurrent-run-blocked")
      && (init as RequestInit | undefined)?.method === "POST"
    );
    expect(reportCall).toBeDefined();
    expect(JSON.parse((reportCall![1] as RequestInit).body as string)).toMatchObject({
      reason: "shared_mode_serialized",
      isolationMode: "shared",
      isolationKey: "agent-sharedagent-abc",
      taskKey: "task-conflict",
    });
  });

  // The one reason `ClaudeK8sConcurrentRunBlockedRate` actually alerts on
  // (BLO-4296 AC2). It needs a live Job that carries valid isolation metadata
  // but NO run-id label, so `classifyConcurrentBlock` falls past the
  // shared-mode and unknown-isolation arms to the null `conflictingRunId`.
  // The neighbouring unlabeled-Job test takes the unknown-isolation arm
  // instead, so without this case the alerting branch has no adapter-level
  // assertion that it emits the reason the rule matches on.
  it("reports a true orphan as live_job_for_unknown_run when the live Job has isolation labels but no run-id", async () => {
    const orphan = makeJob({
      agentId: "agent-abc",
      taskId: "task-conflict",
      sessionId: "session-conflict",
      isolationMode: "workspace",
      isolationKey: "orphan-key",
    });
    mockBatchListJobs.mockResolvedValue({ items: [orphan] });
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return { ok: true, status: 202 };
      throw new Error("run-table lookup must not run for a Job with no run-id label");
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({
      authToken: "run-token",
      runtime: makeIsolatedRuntime("current-key"),
    }));

    expect(result.errorCode).toBe("k8s_orphan_task_unknown");
    const reportCall = fetchMock.mock.calls.find(([url, init]) =>
      String(url).endsWith("/api/metrics/claude-k8s/concurrent-run-blocked")
      && (init as RequestInit | undefined)?.method === "POST"
    );
    expect(reportCall).toBeDefined();
    expect(JSON.parse((reportCall![1] as RequestInit).body as string)).toMatchObject({
      reason: "live_job_for_unknown_run",
      isolationMode: "workspace",
      isolationKey: "orphan-key",
      taskKey: "task-conflict",
      sessionId: "session-conflict",
    });
  });

  it("still blocks unlabeled jobs as unknown orphans without consulting the run table", async () => {
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    const orphan = makeJob({ agentId: "agent-abc", taskId: "task-current" });
    mockBatchListJobs.mockResolvedValue({ items: [orphan] });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(makeCtx({ context: { taskId: "task-current" } } as Partial<AdapterExecutionContext>));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.errorCode).toBe("k8s_orphan_task_unknown");
  });

  it("returns k8s_concurrent_run_blocked when active run orphan has no task label", async () => {
    const orphan = makeJob({ runId: "prior-run", agentId: "agent-abc" }); // no taskId label
    mockBatchListJobs.mockResolvedValue({ items: [orphan] });
    const result = await execute(makeCtx());
    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
    expect(result.errorMessage).toContain("active run");
  });

  it("returns k8s_concurrent_run_blocked when orphan task-id mismatches current task", async () => {
    const orphan = makeJob({ runId: "prior-run", agentId: "agent-abc", taskId: "task-other" });
    mockBatchListJobs.mockResolvedValue({ items: [orphan] });
    const result = await execute(
      makeCtx({ context: { taskId: "task-current" } } as Partial<AdapterExecutionContext>),
    );
    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
    expect(result.errorMessage).toContain("active run");
  });

  it("returns k8s_concurrent_run_blocked when active run task matches but session differs", async () => {
    const orphan = makeJob({
      runId: "prior-run",
      agentId: "agent-abc",
      taskId: "task-match",
      sessionId: "sess-other",
    });
    mockBatchListJobs.mockResolvedValue({ items: [orphan] });
    const result = await execute(
      makeCtx({
        context: { taskId: "task-match" },
        runtime: { ...makeCtx().runtime, sessionId: "sess-current" },
      } as Partial<AdapterExecutionContext>),
    );
    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
    expect(result.errorMessage).toContain("active run");
  });

  it("returns k8s_concurrent_run_blocked when same-run job is still running", async () => {
    // runId matches → samRun.length > 0 → blocked
    const sameRunJob = makeJob({ runId: "run-test-001", agentId: "agent-abc", terminal: false });
    mockBatchListJobs.mockResolvedValue({ items: [sameRunJob] });
    const result = await execute(makeCtx());
    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
    expect(result.errorMessage).toContain("still running for this agent");
  });

  it("ignores terminating jobs (deletionTimestamp set) and proceeds past the concurrency guard", async () => {
    // A job being force-deleted has deletionTimestamp set but no Complete/Failed condition.
    // The guard must treat it as terminal so subsequent runs are not blocked.
    const terminating: k8s.V1Job = {
      metadata: {
        name: "terminating-job",
        namespace: "paperclip",
        labels: { "paperclip.io/agent-id": "agent-abc", "paperclip.io/adapter-type": "claude_k8s" },
        deletionTimestamp: new Date(),
      },
      status: { conditions: [] },
    };
    mockBatchListJobs.mockResolvedValue({ items: [terminating] });
    // Guard passes → next failure is job creation (no further mocks set up)
    mockBatchCreateJob.mockRejectedValue(new Error("quota exceeded"));
    mockPrepareBundle.mockResolvedValue(makeBundle());
    const result = await execute(makeCtx());
    // Must NOT be a concurrency error — the guard let us through
    expect(result.errorCode).not.toBe("k8s_concurrent_run_blocked");
    expect(result.errorCode).toBe("k8s_job_create_failed");
  });

  it("blocks a matching active-run orphan instead of reattaching", async () => {
    const orphan = makeJob({
      runId: "prior-run",
      agentId: "agent-abc",
      taskId: "task-match",
      sessionId: "sess-match",
    });
    mockBatchListJobs.mockResolvedValue({ items: [orphan] });
    const result = await execute(
      makeCtx({
        context: { taskId: "task-match" },
        runtime: { ...makeCtx().runtime, sessionId: "sess-match" },
      } as Partial<AdapterExecutionContext>),
    );

    expect(mockBatchPatchJob).not.toHaveBeenCalled();
    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
    expect(result.errorMessage).toContain("active run");
  });
});

// ─── execute: skill-source classification (BLO-32055) ────────────────────────

// The seam this PR exists to produce. Both halves were already covered and the
// JOIN was not: prompt-cache.test.ts proves the error carries the right
// `catalogBacked` flag, recovery-classifiers.test.ts proves the classifier
// treats `skill_materialization_pending` as transient — but nothing asserted
// that execute() maps one to the other. Invert the ternary or drop the
// `instanceof` guard and every other test in this PR still passes while the
// stated acceptance criterion silently regresses to `adapter_failed`.
describe("execute: skill source unavailable", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockReadSkillEntries.mockResolvedValue([]);
    mockGetSelfPodInfo.mockResolvedValue(makeSelfPodResult());
    mockBatchListJobs.mockResolvedValue({ items: [] });
  });

  function makeSkillError(catalogBacked: boolean) {
    return new ClaudeSkillSourceUnavailableError({
      skillKey: "garrytan/gstack/investigate",
      skillSource: "/paperclip/instances/default/skills/co/__runtime__/investigate--9debdeaf08",
      missingPath:
        "/paperclip/instances/default/skills/co/__runtime__/investigate--9debdeaf08/SKILL.md",
      catalogBacked,
      cause: Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
    });
  }

  it("classifies a catalog-backed skill as retryable skill_materialization_pending", async () => {
    // A catalog row exists => the sweep is mid-refresh and the tree completes on
    // its own. Measured live at 43m36s to self-heal, so this MUST stay retryable.
    mockPrepareBundle.mockRejectedValueOnce(makeSkillError(true));
    const result = await execute(makeCtx());
    expect(result.errorCode).toBe("skill_materialization_pending");
    expect(result.errorCode).not.toBe("adapter_failed");
    expect(mockBatchCreateJob).not.toHaveBeenCalled();
  });

  it("classifies a non-catalog-backed skill as non-retryable skill_not_found", async () => {
    // No catalog row => the path is a bundled skill in a read-only image path,
    // i.e. a packaging fault no retry can fix. Keeps the existing permanent code.
    mockPrepareBundle.mockRejectedValueOnce(makeSkillError(false));
    const result = await execute(makeCtx());
    expect(result.errorCode).toBe("skill_not_found");
    expect(mockBatchCreateJob).not.toHaveBeenCalled();
  });

  it("rethrows a non-skill bundle failure rather than laundering it", async () => {
    // Pins the `instanceof` guard. Without it, any prepareClaudePromptBundle
    // failure would be reported as a skill fault. The rethrow propagates out of
    // execute() entirely — it does NOT become a typed result — so the caller
    // keeps classifying it as the anonymous adapter fault it has always been.
    // That is the pre-existing behaviour for every non-skill bundle failure and
    // this change must not alter it.
    mockPrepareBundle.mockRejectedValueOnce(new Error("disk full"));
    await expect(execute(makeCtx())).rejects.toThrow("disk full");
    expect(mockBatchCreateJob).not.toHaveBeenCalled();
  });
});

// ─── execute: job creation paths ─────────────────────────────────────────────

describe("execute: job creation", () => {
  let mkdirSpy: ReturnType<typeof vi.spyOn>;
  afterEach(() => {
    mkdirSpy.mockRestore();
  });

  // The Job's pod, present but unplaceable. Left unset, the reset mock
  // resolved `undefined`, and this block leaned on TWO separate readings of
  // that: `waitForPod` did `podList.items` and threw a TypeError — which is
  // what made these cases fail fast instead of waiting out the 120s scheduling
  // budget — and teardown's old `podList?.items ?? []` read it as gone without
  // any list having succeeded, i.e. they passed on the BLO-42185 fail-open
  // itself. Same shape, and same fix, as the `cleanupJob pod-log reaping`
  // beforeEach. Unschedulable keeps the fast failure honest: the Job was
  // created, its pod exists, and it cannot be placed. Parameterised by uid
  // because selectJobOwnedPod scopes to the Job that owns the pod, so a case
  // reattaching to a different uid must supply its own.
  const unschedulablePodList = (jobUid: string) => ({
    items: [{
      metadata: { name: "pod-unschedulable", ownerReferences: [jobOwnerRef(jobUid)] },
      status: {
        phase: "Pending",
        conditions: [
          { type: "PodScheduled", status: "False", reason: "Unschedulable", message: "no nodes available" },
        ],
        containerStatuses: [],
        initContainerStatuses: [],
      },
    }],
  });

  // Single source for this block's defaults: `armJobCreationDefaults` below is
  // called mid-test by `deterministicJobName`, and it had drifted from the
  // beforeEach it claims to re-apply — it re-armed neither mockCoreListPods nor
  // mockCoreDeletePod, so the second execute() of those cases ran against the
  // unset mock described above. Calling it here keeps the two from diverging
  // again.
  beforeEach(() => {
    armJobCreationDefaults();
    // After the reset inside armJobCreationDefaults, as before (BLO-32734).
    mkdirSpy = vi.spyOn(fsPromises, "mkdir").mockResolvedValue(undefined);
  });

  // BLO-68235: cleanup deletes the pod, so the cause must be read before it.
  it.each([
    ["OOMKilled", "oom_killed"],
    ["Error", "claude_truncated"],
  ])("reports a truncated run's %s termination though cleanup deletes the pod", async (reason, errorCode) => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-dead", ownerReferences: [jobOwnerRef("job-uid-1")] },
        status: {
          phase: "Running",
          initContainerStatuses: [],
          containerStatuses: [{ name: "claude", state: { terminated: { exitCode: 137, reason } } }],
        },
      }],
    });
    mockBatchReadJob.mockResolvedValue({
      metadata: { uid: "job-uid-1" },
      status: { conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded" }] },
    });
    const transcript = [
      { type: "system", subtype: "init", model: "m", session_id: "s" },
      { type: "assistant", session_id: "s", message: { role: "assistant", content: [{ type: "text", text: "hi" }], usage: { output_tokens: 1 } } },
    ].map((e) => JSON.stringify(e)).join("\n");
    const { POD_LOG_STREAM_MARKER } = await import("./job-manifest.js");
    mockLogFn.mockImplementation(async (_ns: string, _pod: string, _container: string, sink: NodeJS.WritableStream) => {
      sink.end(transcript.split("\n").map((l) => `2026-01-01T00:00:00Z ${POD_LOG_STREAM_MARKER}${l}\n`).join(""));
      return new AbortController();
    });

    // A claim the server does not hold puts the run on the streamed log path.
    const result = await execute(makeCtx({ config: { workspaceVolumeClaim: "operator-claim" } } as Partial<AdapterExecutionContext>));

    expect(mockCoreDeletePod).toHaveBeenCalled();
    expect(result.errorCode).toBe(errorCode);
    expect(result.exitCode).toBe(137);
    expect(result.errorMessage).toContain("truncated mid-stream");
    expect(result.errorMessage).toContain(`reason=${reason}`);
    expect(result.errorMessage).not.toContain("pod is gone");
  }, 20_000);

  it("keeps the run's output when a follow-up pod read fails", async () => {
    const pod = (phase: string) => ({
      items: [{
        metadata: { name: "pod-lag", ownerReferences: [jobOwnerRef("job-uid-1")] },
        status: { phase, initContainerStatuses: [], containerStatuses: [{ name: "claude", state: { running: {} } }] },
      }],
    });
    // waitForPod, then the first post-exit read, then the failing re-read.
    mockCoreListPods
      .mockResolvedValueOnce(pod("Running"))
      .mockResolvedValueOnce(pod("Failed"))
      .mockRejectedValueOnce(new Error("apiserver 503"))
      .mockResolvedValue({
        items: [{
          ...pod("Failed").items[0],
          status: { phase: "Failed", initContainerStatuses: [], containerStatuses: [{ name: "claude", state: { terminated: { exitCode: 137, reason: "OOMKilled" } } }] },
        }],
      });
    mockBatchReadJob.mockResolvedValue({
      metadata: { uid: "job-uid-1" },
      status: { conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded" }] },
    });

    mockLogFn.mockImplementation(async (_ns: string, _pod: string, _container: string, sink: NodeJS.WritableStream) => {
      sink.end();
      return new AbortController();
    });

    const result = await execute(makeCtx({ config: { workspaceVolumeClaim: "operator-claim" } } as Partial<AdapterExecutionContext>));

    expect(result.errorMessage).toContain("Claude exited");
    expect(result.errorMessage).toContain("reason=OOMKilled");
  }, 20_000);

  it("returns k8s_job_create_failed when createNamespacedJob throws", async () => {
    mockBatchCreateJob.mockRejectedValue(new Error("quota exceeded"));
    const result = await execute(makeCtx());
    expect(result.errorCode).toBe("k8s_job_create_failed");
    expect(result.errorMessage).toContain("quota exceeded");
  });

  // ── BLO-31665: an AlreadyExists 409 must not kill the run ────────────────
  //
  // Secret names are `${jobName}-{prompt,env,mcp}` where jobName embeds
  // shortHash(agentId:runId), so a name collision is a collision with this
  // same run — a leftover from an earlier attempt. Before this guard every
  // throw from the create was fatal, and three agents sat in `status: error`
  // holding a stale k8s_*_secret_create_failed for a Secret that no longer
  // existed. These drive the real execute() path, not the helper directly.
  //
  // The 409 is the genuine `ApiException` the client throws (it sets `code`
  // and leaves `statusCode`/`response` undefined), so these fixtures match the
  // production shape and the unit-test ones. An earlier revision built a plain
  // Error and described it as "status only in the message" — that account of
  // the incident was retracted; see the isK8s409 comment in execute.ts.
  const alreadyExists409 = () =>
    new ApiException(
      409,
      "Conflict",
      { kind: "Status", status: "Failure", reason: "AlreadyExists", code: 409 },
      {},
    ) as unknown as Error;

  // A prompt over the 256 KiB threshold forces the prompt Secret path.
  const largePromptCtx = () =>
    makeCtx({ context: { paperclipTaskMarkdown: "x".repeat(300 * 1024) } } as Partial<AdapterExecutionContext>);

  // A sensitive-named adapterConfig env var forces the *env* Secret path
  // (isSensitiveEnvName routes it to a secretKeyRef — BLO-17980).
  // Pod-log paths derive from runId, and execute() refuses while an earlier test's unlink of the same path is
  // still outstanding (module-global); a fresh runId per test keeps a slow real unlink from leaking across tests.
  let envSecretRunId = "";
  beforeEach(() => {
    envSecretRunId = `run-env-secret-${Math.random().toString(36).slice(2)}`;
  });
  const envSecretCtx = () =>
    makeCtx({
      runId: envSecretRunId,
      agent: {
        id: "agent-abc",
        companyId: "co1",
        name: "Test Agent",
        adapterType: "claude_k8s",
        adapterConfig: { env: { MY_API_TOKEN: "s3cret" } },
      },
    } as unknown as Partial<AdapterExecutionContext>);

  // The server retries "service unavailable" as a new run, and a gateway timeout under the same run.
  const jobRead = (code: number) => () => Promise.reject(new ApiException(code, "Read", {}, {}));
  // Echoes the annotations of the create just sent, as the server would for the Job it stored.
  const ownJob = () =>
    Promise.resolve({ metadata: { annotations: mockBatchCreateJob.mock.calls.at(-1)?.[0].body.metadata.annotations } });
  const earlierAttemptJob = () =>
    Promise.resolve({
      metadata: {
        labels: { "paperclip.io/run-id": envSecretRunId },
        annotations: { "paperclip.io/create-attempt": "earlier" },
      },
    });
  const withheld = "may already have a Job (see the run log)";
  const upstream = 'Body: "Service Unavailable"\nHeaders: {}';
  it.each([
    [503, "is this run's", ownJob, withheld, 1, 1],
    [504, "is this run's", ownJob, "(see the run log) (gateway timeout)", 1, 1],
    [503, "is an earlier attempt's", earlierAttemptJob, withheld, 0, 0],
    [503, "cannot be read", jobRead(500), withheld, 0, 0],
    [503, "is gone", jobRead(404), upstream, 0, 1],
    [504, "cannot be read", jobRead(500), "(see the run log) (gateway timeout)", 0, 0],
    [504, "is not there yet", jobRead(404), "(see the run log) (gateway timeout)", 0, 1],
  ])("handles a Job create %i when the Job %s", async (status, _state, readJob, ending, jobDeletes, deletes) => {
    const text = status === 503 ? "Service Unavailable" : "gateway timeout";
    mockBatchCreateJob.mockRejectedValue(new ApiException(status, "Failed", text, {}));
    mockBatchReadJob.mockImplementation(readJob);

    const result = await execute(envSecretCtx());
    expect(result.errorMessage?.endsWith(ending)).toBe(true);
    expect(mockBatchDeleteJob).toHaveBeenCalledTimes(jobDeletes);
    expect(mockCoreDeleteSecret).toHaveBeenCalledTimes(deletes);
  });

  it("keeps the Secrets when a landed Job cannot be torn down", async () => {
    vi.useFakeTimers();
    try {
      mockBatchCreateJob.mockRejectedValue(new ApiException(503, "Failed", "Service Unavailable", {}));
      mockBatchReadJob.mockImplementation(ownJob);
      mockCoreDeletePod.mockRejectedValue(new Error("forbidden"));
      const ctx = envSecretCtx();

      const pending = execute(ctx);
      await vi.advanceTimersByTimeAsync(90_000);
      await pending;

      expect(mockCoreDeletePod).toHaveBeenCalled();
      expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
      expect(ctx.onLog).toHaveBeenCalledWith(
        "stderr",
        expect.stringContaining("could not be torn down; keeping the run Secrets"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  const errno = (code: string) => Object.assign(new Error(`connect ${code}`), { code });
  const webhook = 'Body: "failed calling webhook: Post https://hook/?timeout=10s: connection refused"';
  it.each([
    ["is refused a connection", errno("ECONNREFUSED")],
    ["cannot resolve the API host", errno("ENOTFOUND")],
    ["gets no DNS answer", errno("EAI_AGAIN")],
    ["fails an admission webhook", new ApiException(500, "Failed", webhook, {})],
  ])("treats a Job create that %s as absent without reading it", async (_case, error) => {
    mockBatchCreateJob.mockRejectedValue(error);
    mockBatchReadJob.mockImplementation(jobRead(500));

    const result = await execute(envSecretCtx());

    expect(result.errorMessage).not.toContain(withheld);
    expect(mockBatchReadJob).not.toHaveBeenCalled();
    expect(mockCoreDeleteSecret).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the connection dropped", errno("ECONNRESET"), withheld],
    ["etcd timed out", new ApiException(500, "Failed", "etcdserver: request timed out", {}), withheld],
  ])("releases the Secrets on a 404 when %s, and words the error by whether it can still commit", async (_case, error, ending) => {
    mockBatchCreateJob.mockRejectedValue(error);

    const result = await execute(envSecretCtx());

    expect(result.errorMessage?.endsWith(ending)).toBe(true);
    expect(mockCoreDeleteSecret).toHaveBeenCalledTimes(1);
  });

  // A landed Job whose delete never answers, so the teardown bound expires.
  const armStalledTeardown = () => {
    mockBatchCreateJob.mockRejectedValue(new ApiException(503, "Failed", "Service Unavailable", {}));
    mockBatchReadJob.mockImplementation(ownJob);
    mockBatchDeleteJob.mockReturnValue(new Promise(() => {}));
  };

  it("returns from a timed-out teardown when the outcome log line stalls", async () => {
    vi.useFakeTimers();
    try {
      armStalledTeardown();
      const ctx = envSecretCtx();
      ctx.onLog = vi.fn((_stream: string, line: string) =>
        line.includes("; keeping the run Secrets") ? new Promise<void>(() => {}) : Promise.resolve());

      let done = false;
      void execute(ctx).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(120_000);

      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns when the pod-log unlink stalls, and does not relaunch until it settles", async () => {
    vi.useFakeTimers();
    let settle!: () => void;
    const unlink = vi.spyOn(fsPromises, "unlink").mockReturnValue(new Promise<void>((resolve) => (settle = resolve)));
    const run = async () => {
      let result: Awaited<ReturnType<typeof execute>> | undefined;
      void execute(envSecretCtx()).then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(120_000);
      return result;
    };
    try {
      armStalledTeardown();
      expect(await run()).toBeDefined();

      mockBatchCreateJob.mockClear();
      expect(await run()).toMatchObject({
        errorCode: "k8s_pod_log_unlink_pending",
        errorMessage: expect.stringContaining("is still being removed"),
      });
      expect(mockBatchCreateJob).not.toHaveBeenCalled();

      settle();
      unlink.mockResolvedValue(undefined);
      mockBatchReadJob.mockImplementation(jobRead(404));
      await run();
      expect(mockBatchCreateJob).toHaveBeenCalled();
    } finally {
      settle?.();
      unlink.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does no more teardown once the bound has expired", async () => {
    vi.useFakeTimers();
    try {
      mockBatchCreateJob.mockRejectedValue(new ApiException(503, "Failed", "Service Unavailable", {}));
      mockBatchReadJob.mockImplementation(ownJob);
      let answer!: (list: unknown) => void;
      mockCoreListPods.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const unlink = vi.spyOn(fsPromises, "unlink");

      const pending = execute(envSecretCtx());
      await vi.advanceTimersByTimeAsync(90_000);
      await pending;
      expect(unlink).toHaveBeenCalledWith(expect.stringContaining(".pod.ndjson"));
      unlink.mockRestore();
      answer({ items: [{ metadata: { name: "next-attempts-pod" } }] });
      await vi.advanceTimersByTimeAsync(90_000);

      expect(mockCoreDeletePod).not.toHaveBeenCalled();
      expect(mockBatchDeleteJob).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["the Job delete fails", () => mockBatchDeleteJob.mockRejectedValue(new Error("forbidden"))],
    ["the Job delete never answers", () => mockBatchDeleteJob.mockReturnValue(new Promise(() => {}))],
  ])("keeps the Secrets of a landed Job when %s", async (_case, arm) => {
    vi.useFakeTimers();
    try {
      mockBatchCreateJob.mockRejectedValue(new ApiException(503, "Failed", "Service Unavailable", {}));
      mockBatchReadJob.mockImplementation(ownJob);
      arm();
      const ctx = envSecretCtx();

      const pending = execute(ctx);
      await vi.advanceTimersByTimeAsync(90_000);
      await pending;

      expect(mockBatchDeleteJob).toHaveBeenCalled();
      expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
      expect(ctx.onLog).toHaveBeenCalledWith(
        "stderr",
        expect.stringContaining("could not be torn down; keeping the run Secrets"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("never tears down the Job a 409 create reports", async () => {
    mockBatchCreateJob.mockRejectedValue(new ApiException(409, "Conflict", {}, {}));
    mockBatchReadJob.mockImplementation(ownJob);

    await execute(envSecretCtx());

    expect(mockBatchDeleteJob).not.toHaveBeenCalled();
    expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
  });

  it.each([400, 413, 422])("treats a Job create rejected with %i as absent without reading it", async (status) => {
    mockBatchCreateJob.mockRejectedValue(new ApiException(status, "Rejected", "invalid Job", {}));
    mockBatchReadJob.mockImplementation(jobRead(500));

    const result = await execute(envSecretCtx());

    expect(result.errorMessage).toContain("invalid Job");
    expect(mockBatchReadJob).not.toHaveBeenCalled();
    expect(mockCoreDeleteSecret).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["prompt", largePromptCtx, 413],
    ["env", envSecretCtx, 422],
  ])("keeps the generic code when the API rejects the %s Secret as invalid", async (_name, ctx, status) => {
    mockCoreCreateSecret.mockRejectedValue(
      new ApiException(status, "Rejected", { kind: "Status", code: status }, {}),
    );

    expect((await execute(ctx())).errorCode).toBe("k8s_job_create_failed");
    expect(mockBatchCreateJob).not.toHaveBeenCalled();
  });

  it("keeps the per-Secret code when the API rejects the adoption write as invalid", async () => {
    mockCoreCreateSecret.mockRejectedValue(alreadyExists409());
    mockCoreReadSecret.mockResolvedValue({ metadata: { resourceVersion: "1" } });
    mockCorePatchSecret.mockRejectedValue(
      new ApiException(422, "Rejected", { kind: "Status", code: 422 }, {}),
    );

    expect((await execute(largePromptCtx())).errorCode).toBe("k8s_prompt_secret_create_failed");
  });

  it.each([
    ["RuntimePromptStagingError", "Failed to prepare the runtime prompt download: why"],
    ["Error", "Failed to prepare the runtime prompt download"],
  ])("echoes a staging failure named %s only if the host vouches for it", async (name, errorMessage) => {
    const stageRuntimePrompt = vi.fn().mockRejectedValue(Object.assign(new Error("why"), { name }));

    const result = await execute({ ...makeCtx(), stageRuntimePrompt } as AdapterExecutionContext);

    expect(result.errorMessage).toBe(errorMessage);
    expect(mockBatchCreateJob).not.toHaveBeenCalled();
  });

  it("applies that rule to all five Secret arms", async () => {
    // The mcp, shared-docs and prompt-bundle Secrets are not staged by this suite's fixtures.
    const src = await readFile(new URL("./execute.ts", import.meta.url), "utf8");
    expect(src.match(/errorCode: secretCreateErrorCode\(err, "k8s_\w+_secret_create_failed"\)/g)).toHaveLength(5);
    expect(src).not.toMatch(/errorCode: "k8s_\w+_secret_create_failed"/);
  });

  it("adopts a same-run leftover Secret and still creates the Job", async () => {
    mockCoreCreateSecret.mockRejectedValueOnce(alreadyExists409());
    mockCoreReadSecret.mockResolvedValue({
      metadata: {
        resourceVersion: "42",
        labels: { "app.kubernetes.io/managed-by": "paperclip", "paperclip.io/run-id": "run-test-001" },
      },
    });
    mockCorePatchSecret.mockResolvedValue({});

    const result = await execute(largePromptCtx());

    expect(result.errorCode).not.toBe("k8s_prompt_secret_create_failed");
    expect(adoptPatchCalls()).toHaveLength(1);
    expect(mockBatchCreateJob).toHaveBeenCalled();
  });

  it("keeps the run Secrets when the Job create fails with a non-409 error on a reattach", async () => {
    mockCoreCreateSecret.mockResolvedValue({});
    mockCorePatchSecret.mockResolvedValue({});
    mockBatchCreateJob.mockRejectedValue(new Error("request timed out"));
    // The launched Job is readable and carries this run's label, and still is not torn down.
    mockBatchReadJob.mockImplementation(ownJob);

    const result = await execute({
      ...largePromptCtx(),
      externalRuntime: { reservationId: "reservation-1", slotId: 0, jobName: "live-job", jobUid: "live-uid" },
    } as AdapterExecutionContext);

    expect(result.errorCode).toBe("k8s_job_create_failed");
    expect(mockBatchDeleteJob).not.toHaveBeenCalled();
    expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
    expect(ownerRefPatchCalls().map(([arg]) => (arg.body[0] as { value: { uid: string }[] }).value[0].uid))
      .toEqual(mockCoreCreateSecret.mock.calls.map(() => "live-uid"));
  });

  it("states the JSON Patch Content-Type explicitly on every ownerReference attach", async () => {
    // Ally review suggestion on #1873. Adoption sets its Content-Type
    // explicitly; these three attaches used to inherit the client's default.
    // That default is load-bearing and invisible: the generated client picks
    // the FIRST entry of its accepted-media-type list via
    // `ObjectSerializer.getPreferredMediaType`, which is currently
    // `application/json-patch+json` — so a client-version bump that reorders
    // that list would send these array bodies as a merge patch, and the API
    // would reject them, with no diff anywhere in this repo.
    //
    // `adoptPatchCalls()` discriminates on body shape, so it cannot see this
    // regression; only reading the header can. Drop the explicit argument and
    // `options` is undefined here, so this fails.
    // The launch outcome is deliberately not asserted: the attaches happen
    // immediately after the Job create, and this fixture goes on to fail pod
    // scheduling. What matters is the header on the writes that did happen.
    await execute(largePromptCtx());

    const calls = ownerRefPatchCalls();
    expect(calls.length).toBeGreaterThan(0);

    for (const [, options] of calls) {
      const headers: Record<string, string> = {};
      for (const mw of options.middleware) {
        mw.pre({ setHeaderParam: (k: string, v: string) => void (headers[k] = v) } as never);
      }
      expect(headers["Content-Type"]).toBe("application/json-patch+json");
    }
  });

  it("carries an explicit JSON Patch Content-Type on every ownerReference attach", async () => {
    // The runtime test above reaches only two of the three Secrets.
    // `mcpConfigSecret` is unreachable in this suite by construction: line 14
    // pins PAPERCLIP_SHARED_MCP_BASELINE_PATH to "" so buildJobManifest() never
    // stages an mcp Secret here. Mutation-testing confirmed it — reverting the
    // prompt or env attach reddens the test above, reverting the mcp attach
    // does not. So that one needs a static pin, in the style BLO-33894 used
    // for the 2>&1-free tee pipeline.
    //
    // BLO-35486 collapsed the three near-identical attaches into one loop over
    // all three Secrets, so the count is no longer 3 — and pinning any number
    // would just re-break on the next refactor. The invariant that actually
    // matters is the ratio: every attach states its Content-Type explicitly.
    // `patchNamespacedSecret({` is the single-argument-object call shape the
    // attaches use; the adoption write opens its argument list on the next line
    // and so is deliberately not counted.
    const src = await readFile(new URL("./execute.ts", import.meta.url), "utf8");
    const attaches = src.match(/patchNamespacedSecret\(\{/g) ?? [];
    const explicit = src.match(/PatchStrategy\.JsonPatch/g) ?? [];
    expect(attaches.length).toBeGreaterThan(0);
    expect(explicit).toHaveLength(attaches.length);
  });

  it("re-creates when the leftover Secret is deleted between create and read", async () => {
    mockCoreCreateSecret.mockRejectedValueOnce(alreadyExists409()).mockResolvedValue({});
    mockCoreReadSecret.mockRejectedValue(
      new ApiException(404, "Not Found", { kind: "Status", reason: "NotFound", code: 404 }, {}),
    );

    const result = await execute(largePromptCtx());

    expect(result.errorCode).not.toBe("k8s_prompt_secret_create_failed");
    expect(adoptPatchCalls()).toHaveLength(0);
    expect(mockBatchCreateJob).toHaveBeenCalled();
  });

  it("still fails the run when the colliding Secret belongs to another run", async () => {
    // Fail-closed half: adopting must never mean overwriting someone else's
    // credentials just because a name collided.
    mockCoreCreateSecret.mockRejectedValueOnce(alreadyExists409());
    mockCoreReadSecret.mockResolvedValue({
      metadata: { resourceVersion: "42", labels: { "paperclip.io/run-id": "some-other-run" } },
    });

    const result = await execute(largePromptCtx());

    expect(result.errorCode).toBe("k8s_prompt_secret_create_failed");
    expect(result.errorMessage).toContain("belongs to run some-other-run");
    expect(adoptPatchCalls()).toHaveLength(0);
    expect(mockBatchCreateJob).not.toHaveBeenCalled();
  });

  it("adopts a same-run leftover on the ENV Secret, the path that actually broke", async () => {
    // The other three e2e cases drive the prompt Secret. The reported incident
    // was k8s_env_secret_create_failed, so prove that exact path end to end
    // rather than inferring it from the shared helper.
    mockCoreCreateSecret.mockRejectedValueOnce(alreadyExists409());
    mockCoreReadSecret.mockResolvedValue({
      metadata: {
        resourceVersion: "42",
        labels: { "app.kubernetes.io/managed-by": "paperclip", "paperclip.io/run-id": envSecretRunId },
      },
    });
    mockCorePatchSecret.mockResolvedValue({});

    const result = await execute(envSecretCtx());

    expect(result.errorCode).not.toBe("k8s_env_secret_create_failed");
    // The Secret that 409'd must be the env one, or this test is silently
    // re-testing the prompt path with different scaffolding.
    expect(mockCoreCreateSecret.mock.calls[0][0].body.metadata.name).toMatch(/-env$/);
    expect(adoptPatchCalls()).toHaveLength(1);
    expect(adoptPatchCalls()[0].name).toMatch(/-env$/);
    expect(mockBatchCreateJob).toHaveBeenCalled();
  });

  it.each([
    ["deletes", "a first launch", undefined, 1],
    ["keeps", "a reattach", { reservationId: "r", slotId: 0, jobName: "live-job", jobUid: "live-uid" }, 0],
  ])("%s the prompt Secret when the env Secret fails on %s", async (_verb, _case, externalRuntime, deletes) => {
    mockCoreCreateSecret.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("etcd timeout"));

    const result = await execute({
      ...envSecretCtx(),
      context: largePromptCtx().context,
      externalRuntime,
    } as unknown as AdapterExecutionContext);

    expect(result.errorCode).toBe("k8s_env_secret_create_failed");
    expect(mockCoreDeleteSecret).toHaveBeenCalledTimes(deletes);
    // A kept Secret is owned by the live Job, so GC collects it if that Job is gone.
    expect(mockCorePatchSecret.mock.calls.map(([arg]) => arg.body[0].value[0].uid))
      .toEqual(externalRuntime ? ["live-uid"] : []);
  });

  // ── BLO-27155: a worker restart must reattach, not recreate ──────────────
  //
  // `resumeRunningExternalRuntimeRuns()` re-executes an in-flight run from its
  // persisted reservation after the worker process restarts.  The Job name is
  // deterministic per (agentId, runId), so that re-execution's create always
  // collides with the run's OWN still-live Job — the concurrency guard above
  // deliberately `continue`s past it ("Ignoring current lifecycle Job … during
  // concurrency admission"), so admission proceeds *while that Job is live*.
  //
  // The 409 used to be fatal, and worse, its catch block deleted all three run
  // Secrets — which are mounted into the live pod.  So a restart did not merely
  // fail the run, it dismantled a still-running Job's inputs.  These cases drive
  // the real execute() path rather than the `jobAdoptionVerdict` helper, which
  // is unit-tested separately in job-adopt.test.ts.

  // Re-applies this block's beforeEach defaults — and is also what the
  // beforeEach itself calls, so the two cannot drift.  Needed because these
  // cases call execute() twice — once to learn the deterministic Job name, then
  // again to drive the collision — and the first call must not leak call
  // history or a spent one-shot rejection into the second.
  function armJobCreationDefaults() {
    vi.resetAllMocks();
    // As the real API answers a read of a Job that was never created.
    mockBatchReadJob.mockRejectedValue(new ApiException(404, "Not Found", {}, {}));
    mockReadSkillEntries.mockResolvedValue([]);
    mockGetSelfPodInfo.mockResolvedValue(makeSelfPodResult());
    mockCoreListPods.mockResolvedValue(unschedulablePodList("job-uid-1"));
    // Model the real API: a successful pod delete makes the pods go away, so
    // the BLO-35486 teardown poll observes an empty list. Tests that want the
    // "pod outlived teardown" branch override this. Not a substitute for the
    // list default above — the teardown poll lists before it deletes.
    mockCoreDeletePod.mockImplementation(async () => {
      mockCoreListPods.mockResolvedValue({ items: [] });
      return {};
    });
    mockBatchListJobs.mockResolvedValue({ items: [] }); // no concurrent jobs
    mockPrepareBundle.mockResolvedValue(makeBundle());
    mockBatchCreateJob.mockResolvedValue({ metadata: { uid: "job-uid-1" } });
    mockBatchDeleteJob.mockResolvedValue({});
    // The real client always returns a Promise, and the secret-cleanup paths
    // chain .catch() onto it. Left unstubbed these return undefined, so the
    // cleanup throws a TypeError instead of doing what it says (BLO-21858).
    mockCoreCreateSecret.mockResolvedValue({});
    mockCoreDeleteSecret.mockResolvedValue({});
    // Same reasoning as the two above, for the 409 adopt path (BLO-31665).
    // Left unstubbed, a future test that trips a 409 gets `existing ===
    // undefined` from the read and a TypeError masked into a secret-create
    // failure — the exact trap the comment above was written about.
    mockCoreReadSecret.mockResolvedValue({ metadata: { resourceVersion: "1" } });
    mockCorePatchSecret.mockResolvedValue({});
  }

  /**
   * The Job name is deterministic per (agentId, runId) but is built inside
   * `buildJobManifest`, which does not export it.  Rather than reproduce the
   * `ac-<agentSlug>-<runSlug>-<shortHash>` formula here — where it would
   * silently drift from job-manifest.ts and make these tests pass against a
   * name the adapter no longer builds — read it back from the adapter's own
   * create call, then re-arm for the real assertion.
   */
  async function deterministicJobName(ctx: AdapterExecutionContext = makeCtx()): Promise<string> {
    await execute(ctx);
    const name = mockBatchCreateJob.mock.calls[0]?.[0]?.body?.metadata?.name as string | undefined;
    expect(name, "probe execute() should have reached createNamespacedJob").toBeTruthy();
    armJobCreationDefaults();
    return name as string;
  }

  /** A prompt over the 256 KiB threshold, so all three Secrets are staged. */
  const restartCtx = (over: Record<string, unknown>) =>
    makeCtx({
      context: { paperclipTaskMarkdown: "x".repeat(300 * 1024) },
      ...over,
    } as unknown as Partial<AdapterExecutionContext>);

  it("adopts this run's own live Job on 409 and reattaches to the SAME uid", async () => {
    const jobName = await deterministicJobName();
    // Deliberately not "job-uid-1": the assertion below is that the run keeps
    // the uid it was launched with, rather than acquiring a freshly created one.
    const liveUid = "live-uid-from-before-the-restart";
    mockBatchCreateJob.mockRejectedValueOnce(alreadyExists409());
    mockBatchReadJob.mockResolvedValue(
      makeJob({ name: jobName, uid: liveUid, runId: "run-test-001", agentId: "agent-abc" }),
    );
    // The reattached Job's own pod. The default is owned by "job-uid-1", and
    // selectJobOwnedPod scopes to the owning Job, so without this the run finds
    // no pod of its own and waits out the entire scheduling budget.
    mockCoreListPods.mockResolvedValue(unschedulablePodList(liveUid));
    const onExternalRuntimeLaunched = vi.fn().mockResolvedValue(undefined);

    const result = await execute(
      restartCtx({
        externalRuntime: { reservationId: "reservation-1", slotId: 0, jobName, jobUid: liveUid },
        onExternalRuntimeLaunched,
      }),
    );

    expect(result.errorCode).not.toBe("k8s_job_create_failed");
    // Reattach means the same object: no second create, no duplicate Job.
    expect(mockBatchCreateJob).toHaveBeenCalledTimes(1);
    expect(onExternalRuntimeLaunched).toHaveBeenCalledWith({ jobName, jobUid: liveUid });
    // Deliberately NOT asserting that no Secret is ever deleted in this case.
    // Once the run reattaches it owns that Job's lifecycle again — it waits for
    // it, streams its logs, and the terminal `finally` then deletes the Job and
    // its Secrets exactly as it would for a Job this execution had created.
    // Gating that terminal cleanup on adoption would leak a Job and three
    // Secrets on every successful reattach. What must never delete an adopted
    // object is the two *abort* paths, which the next case isolates.
  });

  it("still fails closed when the colliding Job is not the one this run launched", async () => {
    // BLO-17291 AC-3: a same-name object that is not this exact object is never
    // adopted. Adopting here would attach the run to work it does not own.
    const jobName = await deterministicJobName();
    mockBatchCreateJob.mockRejectedValueOnce(alreadyExists409());
    mockBatchReadJob.mockResolvedValue(
      makeJob({ name: jobName, uid: "a-different-objects-uid", runId: "run-test-001", agentId: "agent-abc" }),
    );

    const result = await execute(
      restartCtx({
        externalRuntime: { reservationId: "reservation-1", slotId: 0, jobName, jobUid: "the-uid-we-launched" },
      }),
    );

    expect(result.errorCode).toBe("k8s_job_create_failed");
  });

  it("does NOT tear down an ADOPTED Job's Secrets when the launch ack throws", async () => {
    // The dangerous edge. Those Secrets are mounted into a running pod, so
    // deleting them converts a recoverable stall into lost work. Leaking a Job
    // is recoverable by the existing reapers; deleting a live one is not.
    const jobName = await deterministicJobName();
    const liveUid = "live-uid-from-before-the-restart";
    mockBatchCreateJob.mockRejectedValueOnce(alreadyExists409());
    mockBatchReadJob.mockResolvedValue(
      makeJob({ name: jobName, uid: liveUid, runId: "run-test-001", agentId: "agent-abc" }),
    );

    await execute(
      restartCtx({
        externalRuntime: { reservationId: "reservation-1", slotId: 0, jobName, jobUid: liveUid },
        onExternalRuntimeLaunched: vi.fn().mockRejectedValue(new Error("reservation ack failed")),
      }),
    );

    expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
    expect(mockBatchDeleteJob).not.toHaveBeenCalled();
  });

  it("DOES tear down a Job it created itself when the launch ack throws", async () => {
    // Negative control for the case above: without it, that assertion passes
    // just as well if cleanup had been deleted outright rather than made
    // conditional on adoption.
    await execute(
      restartCtx({
        onExternalRuntimeLaunched: vi.fn().mockRejectedValue(new Error("reservation ack failed")),
      }),
    );

    expect(mockBatchDeleteJob).toHaveBeenCalled();
    expect(mockCoreDeleteSecret).toHaveBeenCalled();
  });

  it("acknowledges the created Job identity before continuing", async () => {
    const onExternalRuntimeLaunched = vi.fn().mockResolvedValue(undefined);

    await execute(makeCtx({ onExternalRuntimeLaunched } as Partial<AdapterExecutionContext>));

    expect(onExternalRuntimeLaunched).toHaveBeenCalledWith({
      jobName: expect.any(String),
      jobUid: "job-uid-1",
    });
  });

  it("reports an isolated start after the Job identity is acknowledged", async () => {
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    vi.stubGlobal("fetch", fetchMock);
    mockCoreListPods.mockResolvedValue({ items: [] });
    const onExternalRuntimeLaunched = vi.fn().mockResolvedValue(undefined);

    try {
      await execute(makeCtx({
        authToken: "run-token",
        config: { podScheduleTimeoutSec: 0 },
        context: { taskId: "task-current" },
        runtime: {
          ...makeIsolatedRuntime("current-key"),
          sessionId: "session-current",
        },
        onExternalRuntimeLaunched,
      } as Partial<AdapterExecutionContext>));

      expect(onExternalRuntimeLaunched).toHaveBeenCalledBefore(fetchMock);
      const reportCall = fetchMock.mock.calls.find(([url, init]) =>
        String(url).endsWith("/api/metrics/claude-k8s/isolated-run-started")
        && (init as RequestInit | undefined)?.method === "POST"
      );
      expect(reportCall).toBeDefined();
      expect(JSON.parse((reportCall![1] as RequestInit).body as string)).toEqual({
        agentId: "agent-abc",
        companyId: "co1",
        isolationMode: "workspace",
        isolationKey: "current-key",
        taskKey: "task-current",
        sessionId: "session-current",
      });
      expectScopedDirsPreCreatedThroughMock();
    } finally {
      vi.unstubAllGlobals();
      delete process.env.PAPERCLIP_API_URL;
    }
  });

  it("does not fail an isolated run when telemetry logging and reporting fail", async () => {
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("metrics route unavailable")));
    mockCoreListPods.mockResolvedValue({ items: [] });
    const onExternalRuntimeLaunched = vi.fn().mockResolvedValue(undefined);
    const onLog = vi.fn().mockImplementation(async (_stream: string, message: string) => {
      if (message.includes("k8s_isolated_run_started")) throw new Error("log transport unavailable");
    });

    try {
      const result = await execute(makeCtx({
        authToken: "run-token",
        config: { podScheduleTimeoutSec: 0 },
        runtime: makeIsolatedRuntime("current-key"),
        onExternalRuntimeLaunched,
        onLog,
      } as Partial<AdapterExecutionContext>));

      expect(onExternalRuntimeLaunched).toHaveBeenCalledOnce();
      expect(result.errorCode).toBe("k8s_pod_schedule_failed");
      expect(result.errorMessage).not.toContain("metrics route unavailable");
      expect(result.errorMessage).not.toContain("log transport unavailable");
      expectScopedDirsPreCreatedThroughMock();
    } finally {
      vi.unstubAllGlobals();
      delete process.env.PAPERCLIP_API_URL;
    }
  });

  it("deletes the Job when launch identity cannot be acknowledged", async () => {
    const result = await execute(makeCtx({
      onExternalRuntimeLaunched: vi.fn().mockRejectedValue(new Error("reservation released")),
    } as Partial<AdapterExecutionContext>));

    expect(result.errorCode).toBe("k8s_job_identity_unacknowledged");
    expect(mockBatchDeleteJob).toHaveBeenCalled();
  });

  it("stages large prompts through the host runtime API before creating a Job", async () => {
    const stageRuntimePrompt = vi.fn().mockResolvedValue("/api/heartbeat-runs/run-test-001/runtime-prompt");
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    mockBatchCreateJob.mockResolvedValue({ metadata: { uid: "uid-stage" } });
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-stage", ownerReferences: [jobOwnerRef("uid-stage")] },
        status: {
          phase: "Pending",
          conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "no nodes available" }],
          containerStatuses: [],
          initContainerStatuses: [],
        },
      }],
    });
    try {
      const result = await execute(makeCtx({
        authToken: "signed-run-token",
        config: { podScheduleTimeoutSec: 0 },
        stageRuntimePrompt,
      } as Partial<AdapterExecutionContext>));
      expect(stageRuntimePrompt).toHaveBeenCalledWith(expect.any(String));
      expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    } finally {
      delete process.env.PAPERCLIP_API_URL;
    }
  });

  it("returns a create failure when host prompt staging is unavailable", async () => {
    const stageRuntimePrompt = vi.fn().mockRejectedValue(new Error("host unavailable"));
    const result = await execute(makeCtx({ stageRuntimePrompt } as Partial<AdapterExecutionContext>));
    expect(result.errorCode).toBe("k8s_job_create_failed");
    expect(result.errorMessage).toBe("Failed to prepare the runtime prompt download");
    expect(mockBatchCreateJob).not.toHaveBeenCalled();

  });

  it("returns k8s_pod_schedule_failed when pod scheduling times out", async () => {
    mockBatchCreateJob.mockResolvedValue({ metadata: { uid: "uid-1" } });
    mockBatchDeleteJob.mockResolvedValue({});
    // Pod never appears → waitForPod eventually times out.
    // Provide a config with very short timeout to avoid a real 2-minute wait.
    // Instead, make listNamespacedPod return an unschedulable condition immediately.
    mockCoreListPods.mockResolvedValue({
      items: [
        {
          metadata: { name: "pod-xyz", ownerReferences: [jobOwnerRef("uid-1")] },
          status: {
            phase: "Pending",
            conditions: [
              { type: "PodScheduled", status: "False", reason: "Unschedulable", message: "no nodes available" },
            ],
            containerStatuses: [],
            initContainerStatuses: [],
          },
        },
      ],
    });

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("unschedulable");
  });
});

// ─── execute: waitForPod edge cases ──────────────────────────────────────────

describe("execute: waitForPod edge cases", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockReadSkillEntries.mockResolvedValue([]);
    mockGetSelfPodInfo.mockResolvedValue(makeSelfPodResult());
    // Model the real API: a successful pod delete makes the pods go
    // away, so the BLO-35486 teardown poll observes an empty list. Tests that
    // want the "pod outlived teardown" branch override this.
    mockCoreDeletePod.mockImplementation(async () => {
      mockCoreListPods.mockResolvedValue({ items: [] });
      return {};
    });
    mockBatchListJobs.mockResolvedValue({ items: [] });
    mockPrepareBundle.mockResolvedValue(makeBundle());
    mockBatchCreateJob.mockResolvedValue({ metadata: { uid: "uid-1" } });
    mockBatchDeleteJob.mockResolvedValue({});
  });

  it("throws k8s_pod_schedule_failed when pod reaches phase=Failed immediately", async () => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-fail", ownerReferences: [jobOwnerRef("uid-1")] },
        status: {
          phase: "Failed",
          containerStatuses: [{ name: "claude", state: { terminated: { exitCode: 137, reason: "OOMKilled" } } }],
          initContainerStatuses: [],
        },
      }],
    });

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("OOMKilled");
  });

  it("uses the startup timeout after the pod is already scheduled", async () => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-starting", ownerReferences: [jobOwnerRef("uid-1")] },
        spec: { nodeName: "k8s-paperclip-1" },
        status: {
          phase: "Pending",
          conditions: [{ type: "PodScheduled", status: "True" }],
          initContainerStatuses: [{
            name: "write-prompt",
            state: { terminated: { exitCode: 0, reason: "Completed" } },
          }],
          containerStatuses: [{
            name: "claude",
            state: { waiting: { reason: "PodInitializing" } },
          }],
        },
      }],
    });

    const ctx = makeCtx({ config: { podStartTimeoutSec: 0 } } as Partial<AdapterExecutionContext>);
    const result = await execute(ctx);

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("Pod startup failed");
    expect(result.errorMessage).toContain("containers to start");
    expect(result.errorMessage).not.toContain("Timed out waiting for pod to be scheduled");
    expect(ctx.onLog).toHaveBeenCalledWith(
      "stdout",
      expect.stringContaining("scheduled; waiting for containers to start"),
    );
  });

  it("throws k8s_pod_schedule_failed when init container exits non-zero", async () => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-x", ownerReferences: [jobOwnerRef("uid-1")] },
        status: {
          phase: "Pending",
          initContainerStatuses: [{
            name: "write-prompt",
            state: { terminated: { exitCode: 1, reason: "Error" } },
          }],
          containerStatuses: [],
        },
      }],
    });

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("write-prompt");
    // BLO-33503: the pod was placed and a container ran, so the label must not
    // send the reader to cluster capacity. Fails against the old two-branch
    // ternary, which emitted "Pod scheduling failed" here.
    expect(result.errorMessage).toContain("Init container failed");
    expect(result.errorMessage).not.toContain("Pod scheduling failed");
    expect(result.errorMessage).not.toContain("Pod startup failed");
    expect(result.errorMessage).toContain("exit code 1");
  });

  // BLO-33503: the shape the incident actually produces. restartPolicy is
  // Never, so a failed init container takes the pod to phase=Failed — the
  // init_container kind is unreachable unless the init check precedes the
  // phase=Failed branch. Fails if that ordering regresses: the generic
  // terminated branch has no "claude" status to read, so it emits the bare
  // "reached phase=Failed" with neither the container name nor the exit code.
  it("labels an init-container failure that took the pod to phase=Failed", async () => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-x", ownerReferences: [jobOwnerRef("uid-1")] },
        spec: { nodeName: "k8s-paperclip-1" },
        status: {
          phase: "Failed",
          conditions: [{ type: "PodScheduled", status: "True" }],
          initContainerStatuses: [{
            name: "write-prompt",
            state: { terminated: { exitCode: 255, reason: "Error" } },
          }],
          containerStatuses: [],
        },
      }],
    });

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("Init container failed");
    expect(result.errorMessage).toContain("write-prompt");
    expect(result.errorMessage).toContain("exit code 255");
    expect(result.errorMessage).not.toContain("Pod scheduling failed");
    expect(result.errorMessage).not.toContain("Pod terminated before log streaming");
  });

  // A phase=Failed pod whose MAIN container died is unaffected by that
  // ordering — it must still report the terminated label, so the move above
  // cannot be satisfied by relabelling every Failed pod as an init failure.
  it("still reports the terminated label when the main container died", async () => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-x", ownerReferences: [jobOwnerRef("uid-1")] },
        status: {
          phase: "Failed",
          initContainerStatuses: [{
            name: "write-prompt",
            state: { terminated: { exitCode: 0, reason: "Completed" } },
          }],
          containerStatuses: [{
            name: "claude",
            state: { terminated: { exitCode: 137, reason: "OOMKilled" } },
          }],
        },
      }],
    });

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("Pod terminated before log streaming");
    expect(result.errorMessage).toContain("OOMKilled");
    expect(result.errorMessage).not.toContain("Init container failed");
  });

  // BLO-33503 review follow-up: the docker-enabled shape. `dind` is an
  // initContainer with restartPolicy: "Always" (a native sidecar) and is torn
  // down when the main container exits, so its non-zero exit is collateral to
  // the claude failure rather than its cause. Without the sidecar skip the init
  // loop throws first and reports `Init container "dind" failed with exit code
  // 137`, discarding the real OOMKill — the same mislabel class this PR removes.
  it("does not blame the DinD sidecar when the main container died", async () => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-x", ownerReferences: [jobOwnerRef("uid-1")] },
        spec: {
          initContainers: [
            { name: "write-prompt" },
            { name: "dind", restartPolicy: "Always" },
          ],
        },
        status: {
          phase: "Failed",
          initContainerStatuses: [
            { name: "write-prompt", state: { terminated: { exitCode: 0, reason: "Completed" } } },
            { name: "dind", state: { terminated: { exitCode: 137, reason: "Error" } } },
          ],
          containerStatuses: [{
            name: "claude",
            state: { terminated: { exitCode: 137, reason: "OOMKilled" } },
          }],
        },
      }],
    });

    const result = await execute(makeCtx());

    expect(result.errorMessage).toContain("Pod terminated before log streaming");
    expect(result.errorMessage).toContain("OOMKilled");
    expect(result.errorMessage).not.toContain("dind");
    expect(result.errorMessage).not.toContain("Init container failed");
  });

  // Sidecars are skipped only for *terminated* state. One stuck waiting still
  // blocks startup and must still be named — the guard above must not widen
  // into "ignore the sidecar entirely".
  it("still reports a DinD sidecar that cannot start", async () => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-x", ownerReferences: [jobOwnerRef("uid-1")] },
        spec: {
          initContainers: [
            { name: "write-prompt" },
            { name: "dind", restartPolicy: "Always" },
          ],
        },
        status: {
          phase: "Pending",
          initContainerStatuses: [
            { name: "write-prompt", state: { terminated: { exitCode: 0, reason: "Completed" } } },
            { name: "dind", state: { waiting: { reason: "ImagePullBackOff", message: "back-off pulling image docker:dind" } } },
          ],
          containerStatuses: [],
        },
      }],
    });

    const result = await execute(makeCtx());

    expect(result.errorMessage).toContain("Init container failed");
    expect(result.errorMessage).toContain("dind");
  });

  // BLO-33503 true-positive control: a genuine scheduling failure must still
  // report "Pod scheduling failed", so the fix cannot be satisfied by
  // relabelling everything away from the scheduling category. This one passes
  // both before and after the fix — that is the point of a true-positive
  // control, and the reason it is not part of the negative control set.
  it("still reports Pod scheduling failed when the pod is unschedulable", async () => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-x", ownerReferences: [jobOwnerRef("uid-1")] },
        status: {
          phase: "Pending",
          conditions: [{
            type: "PodScheduled",
            status: "False",
            reason: "Unschedulable",
            message: "0/3 nodes are available: Insufficient cpu.",
          }],
          initContainerStatuses: [],
          containerStatuses: [],
        },
      }],
    });

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("Pod scheduling failed");
    expect(result.errorMessage).toContain("Insufficient cpu");
  });

  // BLO-33503: a failure the author never anticipated must not silently inherit
  // the scheduling label. A k8s API error is not a PodWaitError, so it carries
  // no recorded kind and gets the neutral one. Fails against the old ternary,
  // whose else-branch was "Pod scheduling failed".
  it("reports an unclassified label for a failure with no recorded kind", async () => {
    // Fake timers: the list rejection is persistent, so BLO-35486's teardown
    // pod-gone confirmation retries it to its 60s real-time deadline before
    // failing closed. That wait is the point of the other suite, not this one.
    vi.useFakeTimers();
    try {
      mockCoreListPods.mockRejectedValue(new Error("connect ETIMEDOUT 10.0.0.1:443"));

      const promise = execute(makeCtx());
      await vi.advanceTimersByTimeAsync(90_000);
      const result = await promise;

      expect(result.errorCode).toBe("k8s_pod_schedule_failed");
      expect(result.errorMessage).not.toContain("Pod scheduling failed");
      expect(result.errorMessage).toContain("unclassified");
      expect(result.errorMessage).toContain("ETIMEDOUT");
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws k8s_pod_schedule_failed when init container has ImagePullBackOff", async () => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-x", ownerReferences: [jobOwnerRef("uid-1")] },
        status: {
          phase: "Pending",
          initContainerStatuses: [{
            name: "write-prompt",
            state: { waiting: { reason: "ImagePullBackOff", message: "pull failed" } },
          }],
          containerStatuses: [],
        },
      }],
    });

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("image pull");
  });

  it("throws k8s_pod_schedule_failed when main container has CrashLoopBackOff", async () => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-x", ownerReferences: [jobOwnerRef("uid-1")] },
        status: {
          phase: "Pending",
          initContainerStatuses: [],
          containerStatuses: [{
            name: "claude",
            state: { waiting: { reason: "CrashLoopBackOff" } },
          }],
        },
      }],
    });

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("crash loop");
  });

  // ── BLO-35486: CreateContainerConfigError must not ride the start deadline ──
  //
  // `secret "ac-…-env" not found` puts the pod in CreateContainerConfigError:
  // phase stays Pending, PodScheduled stays True, so neither the phase=Failed
  // throw nor the Unschedulable throw fires. Before this, the only exit was the
  // start deadline — which this PR raised 600s → 1800s, so a residual instance
  // of this very bug would take 30 minutes to surface, as "Timed out waiting
  // for pod containers to start" rather than as the missing Secret.
  it("throws immediately when the main container is in CreateContainerConfigError", async () => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-x", ownerReferences: [jobOwnerRef("uid-1")] },
        status: {
          phase: "Pending",
          conditions: [{ type: "PodScheduled", status: "True" }],
          initContainerStatuses: [],
          containerStatuses: [{
            name: "claude",
            state: {
              waiting: {
                reason: "CreateContainerConfigError",
                message: 'secret "ac-e0a5011d-run-env" not found',
              },
            },
          }],
        },
      }],
    });

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("CreateContainerConfigError");
    expect(result.errorMessage).toContain('secret "ac-e0a5011d-run-env" not found');
    // The point of the test: the real cause, not the 1800s backstop.
    expect(result.errorMessage).not.toContain("pod containers to start");
  });

  it("throws immediately when an init container is in CreateContainerConfigError", async () => {
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "pod-x", ownerReferences: [jobOwnerRef("uid-1")] },
        status: {
          phase: "Pending",
          conditions: [{ type: "PodScheduled", status: "True" }],
          initContainerStatuses: [{
            name: "write-prompt",
            state: {
              waiting: {
                reason: "CreateContainerConfigError",
                message: 'secret "ac-e0a5011d-run-prompt" not found',
              },
            },
          }],
          containerStatuses: [],
        },
      }],
    });

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("CreateContainerConfigError");
    expect(result.errorMessage).not.toContain("pod containers to start");
  });

  // Ally I1 on #2336 at 861428d0: the other two members of the early-throw
  // group had no test, and one of them did not belong there.
  const waitingPod = (reason: string, message: string) => ({
    items: [{
      metadata: { name: "pod-x", ownerReferences: [jobOwnerRef("uid-1")] },
      status: {
        phase: "Pending",
        conditions: [{ type: "PodScheduled", status: "True" }],
        initContainerStatuses: [],
        containerStatuses: [{ name: "claude", state: { waiting: { reason, message } } }],
      },
    }],
  });

  it("throws immediately when the main container is in InvalidImageName", async () => {
    mockCoreListPods.mockResolvedValue(
      waitingPod("InvalidImageName", 'couldn\'t parse image reference "registry/agent:"'),
    );

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("InvalidImageName");
    expect(result.errorMessage).not.toContain("pod containers to start");
  });

  // `CreateContainerError` is transient-capable (`name is reserved`, a CRI
  // deadline), so one observation must not end the run.  The pod reports it on
  // the first poll and a permanent reason on the next; the run must fail on the
  // second, not the first.  Throwing on the first reports "(CreateContainerError)".
  it("does not fail the run on a single CreateContainerError observation", async () => {
    vi.useFakeTimers();
    try {
      let polls = 0;
      mockCoreListPods.mockImplementation(async () =>
        ++polls === 1
          ? waitingPod("CreateContainerError", 'failed to reserve container name "claude": name is reserved')
          : waitingPod("CreateContainerConfigError", 'secret "ac-e0a5011d-run-env" not found'),
      );

      const promise = execute(makeCtx());
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await promise;

      // Guard against a vacuous pass: the transient reason must have been seen.
      expect(polls).toBeGreaterThanOrEqual(2);
      expect(result.errorMessage).toContain("CreateContainerConfigError");
      expect(result.errorMessage).not.toContain("(CreateContainerError)");
    } finally {
      vi.useRealTimers();
    }
  });

  // ── BLO-34577: a same-name pod from an EARLIER attempt is not this attempt ──
  //
  // The Job name is deterministic per (agentId, runId) and the server's in-run
  // ccrotate throttle loop re-invokes execute() for the same runId, so the
  // replacement Job shares its name with the attempt that just returned. That
  // attempt's Job was deleted with propagationPolicy=Background, which leaves
  // its Failed pod (claude exit 1 from the 429) matching `job-name=` for a
  // while. Reading items[0] surfaced that stale terminal state as THIS
  // attempt's k8s_pod_schedule_failed ~100 ms after create — a code the server
  // treats as non-retryable — and the PR review was dropped (7 runs on
  // 2026-09-18). These drive the real execute() path.
  const stale429Pod = () => ({
    metadata: {
      name: "ac-job-prev-attempt",
      ownerReferences: [jobOwnerRef("uid-from-the-previous-throttled-attempt")],
      labels: { "job-name": "ac-job", "controller-uid": "uid-from-the-previous-throttled-attempt" },
    },
    status: {
      phase: "Failed",
      containerStatuses: [{ name: "claude", state: { terminated: { exitCode: 1, reason: "Error" } } }],
      initContainerStatuses: [],
    },
  });

  it("does not read a stale same-name pod from the previous attempt as this attempt's terminal state", async () => {
    // Poll 1: only the stale pod exists (the controller has not created ours
    // yet). Poll 2+: ours exists too, and is unschedulable — a deterministic,
    // short way out of waitForPod that is unmistakably about the NEW pod.
    mockCoreListPods
      .mockResolvedValueOnce({ items: [stale429Pod()] })
      .mockResolvedValue({
        items: [
          stale429Pod(),
          {
            metadata: { name: "ac-job-this-attempt", ownerReferences: [jobOwnerRef("uid-1")] },
            status: {
              phase: "Pending",
              conditions: [
                { type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/3 nodes are available" },
              ],
              containerStatuses: [],
              initContainerStatuses: [],
            },
          },
        ],
      });
    const ctx = makeCtx();

    const result = await execute(ctx);

    // The verdict is about OUR pod, never the stale one's `claude exited 1`.
    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("unschedulable");
    expect(result.errorMessage).not.toContain("claude exited 1");
    expect(result.errorMessage).not.toContain("ac-job-prev-attempt");
    expect(mockCoreListPods.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(ctx.onLog).toHaveBeenCalledWith(
      "stdout",
      expect.stringContaining("Ignoring 1 pod(s) named for Job"),
    );
    expect(ctx.onLog).toHaveBeenCalledWith(
      "stdout",
      expect.stringContaining("uid-from-the-previous-throttled-attempt"),
    );
  });

  it("treats a listing that holds ONLY stale pods as 'no pod yet', not as a Failed pod", async () => {
    // With podScheduleTimeoutSec=0 the schedule deadline is already past on the
    // first poll, so the only way out is the no-pod timeout branch. Under the
    // old items[0] read this returned "reached phase=Failed: claude exited 1".
    mockCoreListPods.mockResolvedValue({ items: [stale429Pod()] });

    const result = await execute(makeCtx({ config: { podScheduleTimeoutSec: 0 } } as Partial<AdapterExecutionContext>));

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("Timed out waiting for pod to be scheduled");
    expect(result.errorMessage).not.toContain("claude exited 1");
  });

  it("still reads THIS attempt's own Failed pod as a failure (negative control)", async () => {
    // Same terminal state as the stale fixture, but owned by the Job we
    // created: this MUST still surface, or the fix would have hidden every
    // genuine fast crash behind "no pod yet".
    mockCoreListPods.mockResolvedValue({
      items: [{
        metadata: { name: "ac-job-this-attempt", ownerReferences: [jobOwnerRef("uid-1")] },
        status: {
          phase: "Failed",
          containerStatuses: [{ name: "claude", state: { terminated: { exitCode: 1, reason: "Error" } } }],
          initContainerStatuses: [],
        },
      }],
    });

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("ac-job-this-attempt reached phase=Failed: claude exited 1");
  });

  it("scopes ownership to the ADOPTED Job's uid on the worker-restart reattach path", async () => {
    // BLO-27155 reattach: the create 409s and the run adopts its own live Job.
    // The pod lookup must then key on the adopted uid, not on a create result.
    const jobName = "ac-adopted";
    const liveUid = "live-uid-from-before-the-restart";
    mockBatchCreateJob.mockRejectedValueOnce(
      new ApiException(409, "Conflict", { kind: "Status", status: "Failure", reason: "AlreadyExists", code: 409 }, {}) as unknown as Error,
    );
    mockBatchReadJob.mockResolvedValue(makeJob({ name: jobName, uid: liveUid, runId: "run-test-001", agentId: "agent-abc" }));
    mockCoreListPods.mockResolvedValue({
      items: [
        stale429Pod(),
        {
          metadata: { name: "ac-adopted-pod", ownerReferences: [jobOwnerRef(liveUid, jobName)] },
          status: {
            phase: "Pending",
            conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "no nodes" }],
            containerStatuses: [],
            initContainerStatuses: [],
          },
        },
      ],
    });
    // The adapter builds its own deterministic name; the reservation must
    // agree with it for adoption. Read it back from the create call by probing
    // with a rejected create, exactly as the BLO-27155 suite does.
    const probe = await execute(makeCtx({
      externalRuntime: { reservationId: "r", slotId: 0, jobName, jobUid: liveUid },
    } as unknown as Partial<AdapterExecutionContext>));
    const builtName = mockBatchCreateJob.mock.calls[0]?.[0]?.body?.metadata?.name as string;
    expect(builtName).toBeTruthy();
    expect(probe.errorCode).toBe("k8s_job_create_failed"); // name mismatch => refused, as designed
    mockBatchCreateJob.mockRejectedValueOnce(
      new ApiException(409, "Conflict", { kind: "Status", status: "Failure", reason: "AlreadyExists", code: 409 }, {}) as unknown as Error,
    );
    mockBatchReadJob.mockResolvedValue(makeJob({ name: builtName, uid: liveUid, runId: "run-test-001", agentId: "agent-abc" }));

    const result = await execute(makeCtx({
      externalRuntime: { reservationId: "r", slotId: 0, jobName: builtName, jobUid: liveUid },
    } as unknown as Partial<AdapterExecutionContext>));

    expect(result.errorCode).toBe("k8s_pod_schedule_failed");
    expect(result.errorMessage).toContain("unschedulable");
    expect(result.errorMessage).not.toContain("claude exited 1");
  });
});

// ─── selectJobOwnedPod (BLO-34577) ───────────────────────────────────────────

describe("selectJobOwnedPod", () => {
  const owned = (uid: string, name: string, extra: Record<string, unknown> = {}) =>
    ({ metadata: { name, ...extra, ownerReferences: [jobOwnerRef(uid)] }, status: { phase: "Running" } }) as k8s.V1Pod;

  it("returns null and no stale pods for an empty listing", () => {
    expect(selectJobOwnedPod([], "uid-1")).toEqual({ owned: null, stale: [] });
  });

  it("selects the pod whose ownerReferences name this Job uid", () => {
    const mine = owned("uid-1", "mine");
    const { owned: got, stale } = selectJobOwnedPod([owned("uid-0", "theirs"), mine], "uid-1");
    expect(got).toBe(mine);
    expect(stale.map((p) => p.metadata?.name)).toEqual(["theirs"]);
  });

  it.each(["controller-uid", "batch.kubernetes.io/controller-uid"])(
    "falls back to the %s label when ownerReferences are absent",
    (label) => {
      const mine = { metadata: { name: "mine", labels: { [label]: "uid-1" } }, status: {} } as k8s.V1Pod;
      expect(selectJobOwnedPod([mine], "uid-1").owned).toBe(mine);
    },
  );

  it("does not select a pod with neither an owner reference nor a controller-uid label (fail closed)", () => {
    const anonymous = { metadata: { name: "anon", labels: { "job-name": "ac-job" } }, status: {} } as k8s.V1Pod;
    const { owned: got, stale } = selectJobOwnedPod([anonymous], "uid-1");
    expect(got).toBeNull();
    expect(stale).toEqual([anonymous]);
  });

  it("ignores a non-Job owner that happens to carry the same uid", () => {
    const pod = {
      metadata: { name: "rs-pod", ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: "rs", uid: "uid-1" }] },
      status: {},
    } as k8s.V1Pod;
    expect(selectJobOwnedPod([pod], "uid-1").owned).toBeNull();
  });

  it("keeps the first owned pod when the listing carries more than one for this uid", () => {
    const first = owned("uid-1", "first");
    const second = owned("uid-1", "second");
    expect(selectJobOwnedPod([first, second], "uid-1")).toEqual({ owned: first, stale: [] });
  });
});

// ─── execute: Secret teardown ordering (BLO-35486) ───────────────────────────

describe("execute: run Secrets outlive the pod that mounts them (BLO-35486)", () => {
  // A pod stuck on a cold image pull blows the pod-start budget while the
  // kubelet is still pulling. Cleanup used to delete the Job with Background
  // propagation (returns before the GC removes the pod) and then delete the
  // per-run Secrets immediately, so the kubelet finished pulling and started
  // the container into `Error: secret "ac-…-env" not found`.
  const startingPod = {
    items: [{
      metadata: { name: "pod-pulling", ownerReferences: [jobOwnerRef("uid-1")] },
      spec: { nodeName: "k8s-paperclip-3" },
      status: {
        phase: "Pending",
        conditions: [{ type: "PodScheduled", status: "True" }],
        initContainerStatuses: [{
          name: "write-prompt",
          state: { terminated: { exitCode: 0, reason: "Completed" } },
        }],
        containerStatuses: [{ name: "claude", state: { waiting: { reason: "PodInitializing" } } }],
      },
    }],
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mockReadSkillEntries.mockResolvedValue([]);
    mockGetSelfPodInfo.mockResolvedValue(makeSelfPodResult());
    mockBatchListJobs.mockResolvedValue({ items: [] });
    mockPrepareBundle.mockResolvedValue(makeBundle());
    mockBatchCreateJob.mockResolvedValue({ metadata: { uid: "uid-1" } });
    mockBatchDeleteJob.mockResolvedValue({});
    mockCoreCreateSecret.mockResolvedValue({});
    mockCorePatchSecret.mockResolvedValue({});
    mockCoreDeleteSecret.mockResolvedValue({});
    mockCoreListPods.mockResolvedValue(startingPod);
  });

  it("deletes the pods, and confirms them gone, before deleting the run Secrets", async () => {
    const order: string[] = [];
    mockCoreDeletePod.mockImplementation(async () => {
      order.push("deletePods");
      mockCoreListPods.mockResolvedValue({ items: [] });
      return {};
    });
    mockCoreDeleteSecret.mockImplementation(async () => { order.push("deleteSecret"); return {}; });

    // podStartTimeoutSec: 0 reproduces the timeout without waiting for one.
    // A sensitive-named env var is what mints the `<job>-env` Secret the
    // incident report names (BLO-17980 routes it through secretKeyRef).
    const result = await execute(
      makeCtx({
        config: { podStartTimeoutSec: 0, env: { MY_API_KEY: "s3cret" } },
      } as Partial<AdapterExecutionContext>),
    );

    expect(result.errorMessage).toContain("Pod startup failed");
    expect(mockCoreDeletePod).toHaveBeenCalledWith(
      expect.objectContaining({ name: expect.any(String), namespace: expect.any(String) }),
    );
    // Reverting the fix drops "deletePods" entirely, so this ordering assertion
    // fails rather than merely weakening.
    expect(order[0]).toBe("deletePods");
    expect(order).toContain("deleteSecret");
  });

  // BLO-42185 (Ally, raised on #2336 at e93b1b1c / 861428d0 / 30e17ae7). The
  // reaper read `podList?.items ?? []`, so a response it could not parse
  // produced an empty array, `lastObserved === 0`, and `gone` — which is the
  // licence to delete the run's mounted Secrets. An unparseable read is not
  // evidence of absence, and here it authorised reaping the credential Secret
  // under a pod that may still be running.
  it("does not read an unparseable pod list as zero pods", async () => {
    vi.useFakeTimers();
    try {
      // A body with no `items` at all: the shape `?? []` silently laundered.
      // Applied from the first poll, so nothing is ever observed and the
      // verdict is `unobserved` rather than `alive` — the strongest form of
      // AC 1, where the malformed read is the only read.
      mockCoreListPods.mockResolvedValue({ metadata: { resourceVersion: "42" } });
      mockCoreDeletePod.mockResolvedValue({});

      const promise = execute(
        makeCtx({
          config: { podStartTimeoutSec: 0, env: { MY_API_KEY: "s3cret" } },
        } as Partial<AdapterExecutionContext>),
      );
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      // Non-vacuous guard: teardown must actually have been reached with a
      // Secret in existence to delete. Without this the test passes on any
      // change that never gets as far as creating one.
      expect(mockCoreCreateSecret).toHaveBeenCalled();
      expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
      expect(mockBatchDeleteJob).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // The AC 2 control for the test above. Failing closed on an unparseable list
  // is only correct if a list that genuinely succeeded with zero pods still
  // reaps — otherwise the fix strands every run Secret forever, which is the
  // leak this subsystem exists to prevent. Reverting the guard leaves this
  // green and only the test above red, which is what makes the pair a measure
  // of the distinction rather than of retention.
  it("still reaps the run Secrets when the list genuinely sees zero pods", async () => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod.mockImplementation(async () => {
        mockCoreListPods.mockResolvedValue({ items: [] });
        return {};
      });

      const promise = execute(
        makeCtx({
          config: { podStartTimeoutSec: 0, env: { MY_API_KEY: "s3cret" } },
        } as Partial<AdapterExecutionContext>),
      );
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      expect(mockCoreCreateSecret).toHaveBeenCalled();
      expect(mockCoreDeleteSecret).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a cold image pull 1800s by default, not 600s", async () => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod.mockImplementation(async () => {
        mockCoreListPods.mockResolvedValue({ items: [] });
        return {};
      });
      // No podStartTimeoutSec in config — this asserts the default.
      const promise = execute(makeCtx({ config: {} } as Partial<AdapterExecutionContext>));

      // The measured worst case was 12m36s. At 601s the old default had
      // already failed the run; the pod is still legitimately pulling.
      await vi.advanceTimersByTimeAsync(601_000);
      let settled = false;
      void promise.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1_300_000);
      const result = await promise;
      expect(result.errorMessage).toContain("(1800s)");
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains the run Secrets when a pod outlives teardown", async () => {
    vi.useFakeTimers();
    try {
      // the pod delete succeeds but the pod never goes away — the kubelet is
      // still wedged on the pull. Fail closed: the Secret must survive.
      mockCoreDeletePod.mockResolvedValue({});

      const promise = execute(
        makeCtx({
          config: { podStartTimeoutSec: 0, env: { MY_API_KEY: "s3cret" } },
        } as Partial<AdapterExecutionContext>),
      );
      await vi.advanceTimersByTimeAsync(90_000);
      const result = await promise;

      expect(result.errorMessage).toContain("Pod startup failed");
      // Guard against a vacuous pass: there must be a Secret to retain.
      expect(mockCoreCreateSecret).toHaveBeenCalled();
      expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
      // The Job is left behind too — deleting it would let ownerReference GC
      // reap the Secrets, which is the same hazard by another route.
      expect(mockBatchDeleteJob).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Ally on #2336 at e93b1b1c: the retain paths keep a pod alive on purpose, so
  // its Secrets must stay mounted.  Both paths (retainJobs, and the
  // state-mismatch skipCleanup) share one branch in the teardown `finally`;
  // only retainJobs is reachable here, and it pins that branch for both.
  it("retains the run Secrets, and never touches the pods, when retainJobs is set", async () => {
    mockCoreDeletePod.mockImplementation(async () => {
      mockCoreListPods.mockResolvedValue({ items: [] });
      return {};
    });

    const result = await execute(
      makeCtx({
        config: { podStartTimeoutSec: 0, retainJobs: true, env: { MY_API_KEY: "s3cret" } },
      } as Partial<AdapterExecutionContext>),
    );

    expect(result.errorMessage).toContain("Pod startup failed");
    // Guard against a vacuous pass: there must be a Secret to retain.
    expect(mockCoreCreateSecret).toHaveBeenCalled();
    expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
    expect(mockCoreDeletePod).not.toHaveBeenCalled();
    expect(mockBatchDeleteJob).not.toHaveBeenCalled();
  });

  // Ally on #2336 at e93b1b1c: both unowned-Secret warnings run where a throw
  // discards the run's result, so they go through `logQuietly`.  A sink that
  // returns no promise is the case `.catch(() => undefined)` gets wrong: it
  // TypeErrors on `undefined.catch`.  Reverting either call site reddens this.
  it("survives a log sink that returns no promise while warning about unowned Secrets", async () => {
    mockCorePatchSecret.mockRejectedValue(new Error("secrets is forbidden"));
    const onLog = vi.fn();

    const result = await execute(
      makeCtx({
        onLog,
        config: { podStartTimeoutSec: 0, retainJobs: true, env: { MY_API_KEY: "s3cret" } },
      } as Partial<AdapterExecutionContext>),
    );

    expect(result.errorMessage).toContain("Pod startup failed");
    const stderr = onLog.mock.calls.filter(([s]) => s === "stderr").map(([, m]) => m).join("");
    expect(stderr).toContain("failed to set ownerReference");
    expect(stderr).toContain("with no ownerReference, so no GC will ever collect them");
  });

  // Ally C1 on #2099 at 0dc2e567: `deleteCollectionNamespacedPod` needs the
  // `deletecollection` verb, which Role/paperclip-k8s-adapters does not grant
  // (SSAR from `paperclip:paperclip`, 2026-10-06: `deletecollection` false,
  // `delete` true, fake-subresource control false). Every teardown therefore
  // returned `undeleted`: Secrets were never deleted and cancel never deleted
  // the Job. Deleting per pod over the list result needs only `delete`.
  it("deletes each listed pod by name rather than issuing a collection delete", async () => {
    vi.useFakeTimers();
    try {
      // Same pod shape as `startingPod` — the pod-start wait reads status —
      // but two of them, which is what a collection delete hides.
      const named = (name: string) => ({
        ...startingPod.items[0],
        metadata: { ...startingPod.items[0].metadata, name },
      });
      mockCoreListPods.mockResolvedValue({ items: [named("pod-a"), named("pod-b")] });
      mockCoreDeletePod.mockImplementation(async () => {
        mockCoreListPods.mockResolvedValue({ items: [] });
        return {};
      });

      const promise = execute(
        makeCtx({ config: { podStartTimeoutSec: 0 } } as Partial<AdapterExecutionContext>),
      );
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      // Reverting to a collection delete leaves `deleteNamespacedPod` unused,
      // so both of these fail rather than merely weakening.
      expect(mockCoreDeletePod).toHaveBeenCalledWith({ name: "pod-a", namespace: "paperclip" });
      expect(mockCoreDeletePod).toHaveBeenCalledWith({ name: "pod-b", namespace: "paperclip" });
    } finally {
      vi.useRealTimers();
    }
  });

  // Ally I2 on #2099 at 0dc2e567: the old code read a 404 from the collection
  // delete as "accepted" for the whole Job and latched it, so one 404 stopped
  // every later retry and turned a persistently refused delete into `alive` —
  // which the cancel path treats as licence to delete the Job. Per pod, a 404
  // means only that one pod is gone and must not launder another's refusal.
  it("does not let a 404 on one pod's delete launder a refusal on another", async () => {
    vi.useFakeTimers();
    try {
      // `statusCode`, not `code`: isK8s404 reads response.statusCode /
      // statusCode / the HTTP-Code message, so a `code` field is not a 404 to
      // it and the whole test would pass vacuously (caught by mutation).
      const notFound = () => Object.assign(new Error("Not Found"), { statusCode: 404 });
      const forbidden = () => Object.assign(new Error("pods is forbidden"), { code: 403 });
      mockCoreListPods.mockResolvedValue({
        items: [{ metadata: { name: "pod-gone" } }, { metadata: { name: "pod-wedged" } }],
      });
      mockCoreDeletePod.mockImplementation(async ({ name }: { name: string }) => {
        throw name === "pod-gone" ? notFound() : forbidden();
      });
      const onLog = vi.fn().mockResolvedValue(undefined);

      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      // `undeleted`, not `alive`: the refusal survives the sibling 404, so the
      // cancel path fails closed and leaves the Job (and so its Secrets).
      expect(mockBatchDeleteJob).not.toHaveBeenCalled();
      // Guard against a vacuous pass: both pods must actually have been tried.
      expect(mockCoreDeletePod).toHaveBeenCalledWith({ name: "pod-gone", namespace: "paperclip" });
      expect(mockCoreDeletePod).toHaveBeenCalledWith({ name: "pod-wedged", namespace: "paperclip" });
    } finally {
      vi.useRealTimers();
    }
  });

  // Ally I2 on #2099 at 0dc2e567, other half: a 404 must never be evidence the
  // pods are gone. Only a list observing zero pods may return `gone`.
  it("retries a 404-ing pod delete instead of latching it as accepted", async () => {
    vi.useFakeTimers();
    try {
      // `statusCode`, not `code` — see the sibling 404 test above.
      const notFound = () => Object.assign(new Error("Not Found"), { statusCode: 404 });
      mockCoreListPods.mockResolvedValue({
        items: [{
          ...startingPod.items[0],
          metadata: { ...startingPod.items[0].metadata, name: "pod-ghost" },
        }],
      });
      mockCoreDeletePod.mockRejectedValue(notFound());

      const promise = execute(
        makeCtx({
          config: { podStartTimeoutSec: 0, env: { MY_API_KEY: "s3cret" } },
        } as Partial<AdapterExecutionContext>),
      );
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      // The list never showed zero, so the run Secrets are retained however
      // the delete answered. Latching the 404 as accepted reaped them.
      expect(mockCoreCreateSecret).toHaveBeenCalled();
      expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
      expect(mockBatchDeleteJob).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Ally I3 on #2099 at 0dc2e567: the ownerReference patch failures were logged
  // and dropped. A Secret whose patch did not land has no owner, so the Job GC
  // that eventually collects its siblings never reaches it and the adapter has
  // no Secret reaper — it leaks silently. Deleting it here is the exact hazard
  // this change exists to stop, so it is named instead.
  it("names a Secret whose ownerReference patch failed when a pod outlives teardown", async () => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod.mockResolvedValue({});
      mockCorePatchSecret.mockRejectedValue(
        Object.assign(new Error("secrets is forbidden"), { code: 403 }),
      );
      const onLog = vi.fn().mockResolvedValue(undefined);

      const promise = execute(
        makeCtx({
          onLog,
          config: { podStartTimeoutSec: 0, env: { MY_API_KEY: "s3cret" } },
        } as Partial<AdapterExecutionContext>),
      );
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      const log = onLog.mock.calls.map(([, m]: [string, string]) => m).join("");
      expect(log).toContain("with no ownerReference, so no GC will ever collect them");
      // Guard against a vacuous pass: a Secret must exist, and the escalation
      // must name it rather than just counting.
      expect(mockCoreCreateSecret).toHaveBeenCalled();
      const created = mockCoreCreateSecret.mock.calls
        .map(([arg]: [{ body?: { metadata?: { name?: string } } }]) => arg?.body?.metadata?.name)
        .filter(Boolean) as string[];
      expect(created.length).toBeGreaterThan(0);
      for (const name of created) expect(log).toContain(name);
      // Still fails closed: naming them is not licence to reap them.
      expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Ally I1 on #2099 at 2123e158: both early aborts `return` from inside the
  // create-phase try, whose `finally` only releases the mutex, so the teardown
  // `finally` that names unowned Secrets never ran on them. Each can carry one:
  // a created Job with no UID leaves every Secret unpatched, and a throwing
  // launch ack can follow a refused ownerReference patch.
  it.each([
    [
      "the created Job returns no UID",
      () => {
        mockBatchCreateJob.mockResolvedValue({ metadata: {} });
        return {};
      },
    ],
    [
      "the launch ack throws after a refused ownerReference patch",
      () => {
        mockCorePatchSecret.mockRejectedValue(
          Object.assign(new Error("secrets is forbidden"), { code: 403 }),
        );
        return { onExternalRuntimeLaunched: vi.fn().mockRejectedValue(new Error("reservation ack failed")) };
      },
    ],
  ])("names the unowned Secrets when %s and a pod outlives the abort teardown", async (_path, arrange) => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod.mockResolvedValue({});
      const onLog = vi.fn().mockResolvedValue(undefined);

      const promise = execute(
        makeCtx({
          ...arrange(),
          onLog,
          config: { env: { MY_API_KEY: "s3cret" } },
        } as Partial<AdapterExecutionContext>),
      );
      await vi.advanceTimersByTimeAsync(90_000);
      const result = await promise;

      // Guard against a vacuous pass: this must be an early abort, not the
      // main teardown whose `finally` already names them.
      expect(result.errorCode).toBe("k8s_job_identity_unacknowledged");
      const log = onLog.mock.calls.map(([, m]: [string, string]) => m).join("");
      expect(log).toContain("with no ownerReference, so no GC will ever collect them");
      const created = mockCoreCreateSecret.mock.calls
        .map(([arg]: [{ body?: { metadata?: { name?: string } } }]) => arg?.body?.metadata?.name)
        .filter(Boolean) as string[];
      expect(created.length).toBeGreaterThan(0);
      for (const name of created) expect(log).toContain(name);
      // Still fails closed: naming them is not licence to reap them.
      expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Ally I1 on #2099 at 746dd977: the warning sat inside `if
  // (!adoptedExistingJob)` at both aborts, so an ADOPTED Job that aborts
  // retained unowned Secrets with no log line — the same silent leak one
  // branch deeper. Adoption assigns createdJobUid from the verdict, so this
  // path reaches the ownerReference patch loop and a refusal there fills
  // unownedSecrets exactly as on the created path.
  it("names the unowned Secrets when an ADOPTED Job aborts on the launch ack", async () => {
    // Probe for the deterministic Job name this ctx builds: adoption only
    // fires when the persisted identity names the very Job the run rebuilds.
    mockCoreDeletePod.mockImplementation(async () => {
      mockCoreListPods.mockResolvedValue({ items: [] });
      return {};
    });
    await execute(makeCtx({ config: { podStartTimeoutSec: 0 } } as Partial<AdapterExecutionContext>));
    const jobName = mockBatchCreateJob.mock.calls[0]?.[0]?.body?.metadata?.name as string | undefined;
    expect(jobName, "probe execute() should have reached createNamespacedJob").toBeTruthy();

    vi.clearAllMocks();
    vi.useFakeTimers();
    try {
      const liveUid = "live-uid-from-before-the-restart";
      mockCoreListPods.mockResolvedValue(startingPod);
      mockCoreDeletePod.mockResolvedValue({});
      // A 409 corroborated by a readable Job that IS this run's own launched
      // object: the one shape that adopts rather than failing closed.
      mockBatchCreateJob.mockRejectedValue(
        new ApiException(
          409,
          "Conflict",
          { kind: "Status", status: "Failure", reason: "AlreadyExists", code: 409 },
          {},
        ) as unknown as Error,
      );
      mockBatchReadJob.mockResolvedValue(
        makeJob({ name: jobName, uid: liveUid, runId: "run-test-001", agentId: "agent-abc" }),
      );
      // ...and the ownerReference patch is refused, so the Secrets end up
      // unowned on a path that never created the Job.
      mockCorePatchSecret.mockRejectedValue(
        Object.assign(new Error("secrets is forbidden"), { code: 403 }),
      );
      const onLog = vi.fn().mockResolvedValue(undefined);

      const promise = execute(
        makeCtx({
          externalRuntime: { reservationId: "reservation-1", slotId: 0, jobName, jobUid: liveUid },
          onExternalRuntimeLaunched: vi.fn().mockRejectedValue(new Error("reservation ack failed")),
          onLog,
          config: { env: { MY_API_KEY: "s3cret" } },
        } as unknown as Partial<AdapterExecutionContext>),
      );
      await vi.advanceTimersByTimeAsync(90_000);
      const result = await promise;

      // Guard against a vacuous pass: this must be the abort on an *adopted*
      // Job, not the created-Job abort the case above already covers.
      expect(result.errorCode).toBe("k8s_job_identity_unacknowledged");
      expect(mockBatchCreateJob).toHaveBeenCalledTimes(1);
      const log = onLog.mock.calls.map(([, m]: [string, string]) => m).join("");
      expect(log).toContain("Reattached to existing Job");
      expect(log).toContain("with no ownerReference, so no GC will ever collect them");
      const created = mockCoreCreateSecret.mock.calls
        .map(([arg]: [{ body?: { metadata?: { name?: string } } }]) => arg?.body?.metadata?.name)
        .filter(Boolean) as string[];
      expect(created.length).toBeGreaterThan(0);
      for (const name of created) expect(log).toContain(name);
      // An adopted Job is live work. Naming its Secrets is not licence to reap
      // them, and the teardown must not run against it at all.
      expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
      expect(mockBatchDeleteJob).not.toHaveBeenCalled();
      expect(mockCoreDeletePod).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // `await onLog` on the normal teardown path without a `.catch`. Its
  // `cleanupJob` call sites are all supervised, but one of them is the
  // `finally` block — and a rejecting onLog there replaces the run's actual
  // result with a teardown-logging rejection, losing the diagnosis entirely.
  it("still returns the run result when onLog rejects while logging the retention warning", async () => {
    vi.useFakeTimers();
    try {
      // Same shape as the retention test above: the pod outlives teardown, so
      // the warning fires.
      mockCoreDeletePod.mockResolvedValue({});

      let retentionLogged = false;
      const promise = execute(
        makeCtx({
          config: { podStartTimeoutSec: 0, env: { MY_API_KEY: "s3cret" } },
          onLog: vi.fn(async (_stream: string, message: string) => {
            if (message.includes("leaving Job and run Secrets")) {
              retentionLogged = true;
              throw new Error("log transport closed");
            }
          }),
        } as Partial<AdapterExecutionContext>),
      );
      await vi.advanceTimersByTimeAsync(90_000);
      const result = await promise;

      // Guard against a vacuous pass: the rejecting log must have been reached.
      expect(retentionLogged).toBe(true);
      expect(result.errorMessage).toContain("Pod startup failed");
      expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Ally Suggestion on #2099: `cleanupJob`'s retention warning reads as
  // deferred cleanup ("leaving Job and run Secrets for K8s GC"), which is true
  // for `alive`/`unobserved` but not for `undeleted` — there nothing is pending
  // deletion at all, because the pod was never marked. `teardownCancelledJob`'s
  // doc records that pod-side cost; the normal teardown path did not.
  it("names the pod-side retain cost when the pod delete was refused", async () => {
    vi.useFakeTimers();
    try {
      // The delete is refused for the whole budget while the list keeps seeing
      // the pod (the beforeEach default): `undeleted`. Nothing is Terminating,
      // so there is no GC to defer to.
      mockCoreDeletePod.mockRejectedValue(
        Object.assign(new Error("pods is forbidden"), { code: 403 }),
      );

      const ctx = makeCtx({
        config: { podStartTimeoutSec: 0, env: { MY_API_KEY: "s3cret" } },
      } as Partial<AdapterExecutionContext>);
      const promise = execute(ctx);
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      const warning = (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls
        .map(([, message]: [string, string]) => message)
        .filter((message) => message.includes("leaving Job and run Secrets"))
        .join("");
      // Guard against a vacuous pass: the refused-delete branch must be the one
      // that fired, not the plain still-present one.
      expect(warning).toContain("the pod delete was refused");
      expect(warning).toContain("keeps running until a later run's");
      expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // The negative control: on `alive` the pod IS Terminating, so the clause
  // would be false there. Asserting its absence is what stops the branch being
  // collapsed back into one unconditional string.
  it("omits the retain-cost clause when the pod delete was accepted", async () => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod.mockResolvedValue({});

      const ctx = makeCtx({
        config: { podStartTimeoutSec: 0, env: { MY_API_KEY: "s3cret" } },
      } as Partial<AdapterExecutionContext>);
      const promise = execute(ctx);
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      const warning = (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls
        .map(([, message]: [string, string]) => message)
        .filter((message) => message.includes("leaving Job and run Secrets"))
        .join("");
      expect(warning).toContain("still present after 60s");
      expect(warning).not.toContain("keeps running until a later run's");
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs once when it cannot list pods to confirm teardown", async () => {
    vi.useFakeTimers();
    try {
      // the pod delete succeeds, then the list API starts refusing. The
      // teardown poll can no longer prove the pods are gone, so it retries to
      // the deadline and fails closed — on exactly the same path as a genuinely
      // wedged pod. The log line is the only thing that tells them apart.
      mockCoreDeletePod.mockImplementation(async () => {
        mockCoreListPods.mockRejectedValue(
          Object.assign(new Error("pods is forbidden"), { code: 403 }),
        );
        return {};
      });

      const ctx = makeCtx({
        config: { podStartTimeoutSec: 0, env: { MY_API_KEY: "s3cret" } },
      } as Partial<AdapterExecutionContext>);
      const promise = execute(ctx);
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      const warnings = (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([, message]: [string, string]) => message.includes("cannot list pods for job"),
      );
      // Exactly once, not once per 2s poll: asserting the count guards the
      // one-shot flag, not just the log's existence.
      expect(warnings).toHaveLength(1);
      expect(warnings[0][1]).toContain("pods is forbidden");
      // Guard against a vacuous pass: there must be a Secret that was retained
      // because the poll never confirmed teardown.
      expect(mockCoreCreateSecret).toHaveBeenCalled();
      expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // The two launch-ack abort paths run before the Job is acknowledged. When a
  // pod outlives teardown there, cleanupJob() keeps the Secrets and says K8s
  // GC will collect them, which is only true if the ownerReference to the Job
  // is already on each Secret. Without it, the credential-bearing `<job>-env`
  // Secret is orphaned for good: the adapter has no Secret reaper.
  it.each([
    ["the launch ack throws", () => vi.fn().mockRejectedValue(new Error("reservation ack failed"))],
    ["no launch ack is wired", () => undefined],
  ])("leaves retained Secrets owned by the Job when %s and a pod outlives teardown", async (_label, ack) => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod.mockResolvedValue({});

      const promise = execute(
        makeCtx({
          config: { env: { MY_API_KEY: "s3cret" } },
          onExternalRuntimeLaunched: ack(),
        } as Partial<AdapterExecutionContext>),
      );
      await vi.advanceTimersByTimeAsync(90_000);
      const result = await promise;

      expect(result.errorCode).toBe("k8s_job_identity_unacknowledged");
      expect(mockCoreDeleteSecret).not.toHaveBeenCalled();
      const created = mockCoreCreateSecret.mock.calls.map(([req]) => req.body.metadata.name as string);
      // Guard against a vacuous pass: the env Secret must exist to be retained.
      expect(created.some((name) => name.endsWith("-env"))).toBe(true);
      for (const name of created) {
        // Two args, not one: the attach now states its Content-Type explicitly
        // (`setHeaderOptions(..., PatchStrategy.JsonPatch)`), and a
        // single-argument toHaveBeenCalledWith does not match a two-argument
        // call. The header itself is pinned by its own test above.
        expect(mockCorePatchSecret).toHaveBeenCalledWith(expect.objectContaining({
          name,
          body: [expect.objectContaining({
            path: "/metadata/ownerReferences",
            value: [expect.objectContaining({ kind: "Job", uid: "uid-1" })],
          })],
        }), expect.anything());
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("teardownCancelledJob: external-cancel path (BLO-35486)", () => {
  // The keepalive cancel-poll used to call deleteNamespacedJob directly,
  // bypassing cleanupJob entirely.  Deleting the Job reaps the run's Secrets
  // through their ownerReference, so a pod still mid-image-pull would start
  // its container into `secret "ac-…-env" not found`.
  beforeEach(() => {
    vi.resetAllMocks();
    mockBatchDeleteJob.mockResolvedValue({});
  });

  it("deletes the pods, and confirms them gone, before deleting the Job", async () => {
    const order: string[] = [];
    mockCoreListPods.mockResolvedValue({ items: [{ metadata: { name: "pod-pulling" } }] });
    mockCoreDeletePod.mockImplementation(async () => {
      order.push("deletePods");
      mockCoreListPods.mockResolvedValue({ items: [] });
      return {};
    });
    mockBatchDeleteJob.mockImplementation(async () => { order.push("deleteJob"); return {}; });

    await teardownCancelledJob("paperclip", "ac-job", vi.fn().mockResolvedValue(undefined));

    expect(mockCoreDeletePod).toHaveBeenCalledWith(
      expect.objectContaining({ name: "pod-pulling", namespace: "paperclip" }),
    );
    // Reverting to a bare deleteNamespacedJob drops "deletePods" entirely, so
    // this fails rather than merely weakening.
    expect(order).toEqual(["deletePods", "deleteJob"]);
  });

  it("still deletes the Job when a pod outlives teardown, so the run can settle", async () => {
    vi.useFakeTimers();
    try {
      // The pod never goes away — deleting the Job anyway is deliberate here
      // (unlike cleanupJob): waitForJobCompletion only settles on a Job 404,
      // and completionTimeoutMs may be 0, so failing closed would hang forever.
      // BLO-38096: this is the `alive` branch specifically. The delete landed
      // and the list API answers, so the pod is Terminating; that is what makes
      // the fail-open sound. Keep it green — over-correcting the `unobserved`
      // fix into a blanket fail-closed reintroduces the hang.
      mockCoreListPods.mockResolvedValue({ items: [{ metadata: { name: "pod-wedged" } }] });
      mockCoreDeletePod.mockResolvedValue({});
      const onLog = vi.fn().mockResolvedValue(undefined);

      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      expect(mockCoreDeletePod).toHaveBeenCalled();
      expect(mockBatchDeleteJob).toHaveBeenCalled();
      const warning = onLog.mock.calls.map(([, m]: [string, string]) => m).join("");
      expect(warning).toContain("still present after 60s");
      expect(warning).toContain("deleting the Job anyway");
    } finally {
      vi.useRealTimers();
    }
  });

  // BLO-38096: deleteJobPodsAndWait used to return a bare boolean, so "pods are
  // still there" and "I could not look" arrived as the same `false`. The
  // fail-open above then applied to both — but in the could-not-observe branch
  // the pod delete may never have been issued at all (a non-404
  // pod-delete failure is swallowed and falls through to the poll), so
  // deleting the Job reaps the run Secrets via ownerReference GC under a pod
  // that can still start. That is BLO-35486's defect on the cancel path.
  it("retains the Job when it cannot observe the pods and the pod delete never landed", async () => {
    vi.useFakeTimers();
    try {
      // One apiserver fault denying both verbs: RBAC on pods, or a 5xx.
      const forbidden = () => Object.assign(new Error("pods is forbidden"), { code: 403 });
      mockCoreDeletePod.mockRejectedValue(forbidden());
      mockCoreListPods.mockRejectedValue(forbidden());
      const onLog = vi.fn().mockResolvedValue(undefined);

      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      // Guard against a vacuous pass: the teardown must actually have tried.
      // The guard is on the *list*, not the delete: the delete is per pod, so
      // a list that never succeeds yields no pod names to delete and the
      // delete is correctly never reached. That is `unobserved`, which fails
      // closed on the same path.
      expect(mockCoreListPods).toHaveBeenCalled();
      expect(mockCoreDeletePod).not.toHaveBeenCalled();
      expect(mockBatchDeleteJob).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Ally review on #2116: a successful list is not evidence the delete landed.
  // `list` and `delete` are separate verbs; a Role granting pods
  // `list` but not `delete` (or a 5xx on the delete alone) sees a pod
  // that was never marked Terminating. Failing open there reaps the run
  // Secrets under a pod that can still start, the same defect as above.
  it("retains the Job when the pod delete is refused even though the list sees the pod", async () => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod.mockRejectedValue(
        Object.assign(new Error("pods is forbidden"), { code: 403 }),
      );
      mockCoreListPods.mockResolvedValue({ items: [{ metadata: { name: "pod-live" } }] });
      const onLog = vi.fn().mockResolvedValue(undefined);

      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      // Guard against a vacuous pass: the list must actually have seen the pod.
      expect(mockCoreListPods).toHaveBeenCalled();
      expect(mockBatchDeleteJob).not.toHaveBeenCalled();
      const warning = onLog.mock.calls.map(([, m]: [string, string]) => m).join("");
      expect(warning).toContain("the pod delete was refused");
      expect(warning).toContain("leaving the Job");
      // The delete is retried every poll but reported once, not once per 2s.
      expect(mockCoreDeletePod.mock.calls.length).toBeGreaterThan(1);
      expect(warning.split("failed to delete pods for job").length - 1).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // Ally review on #2116 at 5b596d19: the delete used to be issued once, outside
  // the poll, so a single transient fault latched `undeleted` for the whole
  // teardown and retained the Job over a pod that was never deleted and kept
  // running. Retrying it each poll lets the transient case heal into `alive`.
  it("retries a refused pod delete, so one transient fault still fails open", async () => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod
        .mockRejectedValueOnce(Object.assign(new Error("service unavailable"), { code: 503 }))
        .mockResolvedValue({});
      mockCoreListPods.mockResolvedValue({ items: [{ metadata: { name: "pod-wedged" } }] });
      const onLog = vi.fn().mockResolvedValue(undefined);

      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      // Retried once, then left alone once accepted.
      expect(mockCoreDeletePod).toHaveBeenCalledTimes(2);
      expect(mockBatchDeleteJob).toHaveBeenCalled();
      const warning = onLog.mock.calls.map(([, m]: [string, string]) => m).join("");
      expect(warning).toContain("deleting the Job anyway");
      expect(warning).not.toContain("the pod delete was refused");
    } finally {
      vi.useRealTimers();
    }
  });

  // The `unobserved` verdict means *no* list ever succeeded — not "the last one
  // failed". Deciding it per-poll instead would let a single blip at the
  // deadline, after minutes of clean reads showing a Terminating pod, flip a
  // sound fail-open into the hang the fail-open exists to prevent.
  it("treats a late list failure after a good read as observed-alive, not could-not-observe", async () => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod.mockResolvedValue({});
      let listCalls = 0;
      mockCoreListPods.mockImplementation(async () => {
        if (++listCalls > 3) throw Object.assign(new Error("pods is forbidden"), { code: 403 });
        return { items: [{ metadata: { name: "pod-wedged" } }] };
      });
      const onLog = vi.fn().mockResolvedValue(undefined);

      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      // Guard against a vacuous pass: the blip must actually have happened.
      expect(listCalls).toBeGreaterThan(3);
      expect(mockBatchDeleteJob).toHaveBeenCalled();
      expect(onLog.mock.calls.map(([, m]: [string, string]) => m).join("")).toContain(
        "still present after 60s",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // AC 2: the retention warning must not claim pods were seen when the poll
  // never managed to look. Asserting the two texts *differ* is the guard —
  // sourcing both from one collapsed boolean makes them identical again.
  it("words the retention warning differently for observed-alive and could-not-observe", async () => {
    vi.useFakeTimers();
    const warningsFor = async (setup: () => void): Promise<string> => {
      vi.resetAllMocks();
      mockBatchDeleteJob.mockResolvedValue({});
      setup();
      const onLog = vi.fn().mockResolvedValue(undefined);
      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;
      return onLog.mock.calls
        .map(([, m]: [string, string]) => m)
        .filter((m) => m.includes("cancelled job"))
        .join("");
    };
    try {
      const alive = await warningsFor(() => {
        mockCoreDeletePod.mockResolvedValue({});
        mockCoreListPods.mockResolvedValue({ items: [{ metadata: { name: "pod-wedged" } }] });
      });
      const unobserved = await warningsFor(() => {
        mockCoreDeletePod.mockResolvedValue({});
        mockCoreListPods.mockRejectedValue(
          Object.assign(new Error("pods is forbidden"), { code: 403 }),
        );
      });

      expect(alive).toContain("still present after 60s");
      expect(unobserved).toContain("could not confirm pods");
      expect(unobserved).not.toContain("still present");
      expect(alive).not.toBe(unobserved);
    } finally {
      vi.useRealTimers();
    }
  });

  // Ally review on #2099 at a6ddd2b2: the two logs inside deleteJobPodsAndWait
  // were the last unguarded `await onLog` on the cancel path, and that path has
  // no supervision above it — the keepalive fires the teardown from a `void
  // (async () => {…})()` with no `.catch`. A rejecting onLog therefore unwound
  // past teardownCancelledJob before it could delete the Job, waitForJobCompletion
  // never saw the 404, and the run hung. The log of the fault became the fault,
  // with no warning line emitted because the rejection *is* the log attempt.
  it("still deletes the cancelled Job when onLog rejects while logging a delete failure", async () => {
    vi.useFakeTimers();
    try {
      // One transient refusal, then accepted → `alive` → the Job is deleted.
      mockCoreDeletePod
        .mockRejectedValueOnce(Object.assign(new Error("service unavailable"), { code: 503 }))
        .mockResolvedValue({});
      mockCoreListPods.mockResolvedValue({ items: [{ metadata: { name: "pod-wedged" } }] });
      const onLog = vi.fn().mockRejectedValue(new Error("log transport closed"));

      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await expect(promise).resolves.toBeUndefined();

      // Guard against a vacuous pass: the rejecting log must have been reached.
      expect(onLog).toHaveBeenCalled();
      expect(mockBatchDeleteJob).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Ally Suggestion on #2099 at 09154619: `deleteJobOnly`'s own failure warning
  // was the last unguarded `await onLog` reachable from the unsupervised cancel
  // path (teardownCancelledJob → deleteJobOnly). It only fires when the Job
  // delete already failed, so the Job is retained either way — the guard turns
  // an unhandled rejection into a silent return.
  it("still returns when onLog rejects while logging a Job-delete failure", async () => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod.mockResolvedValue({});
      mockCoreListPods.mockResolvedValue({ items: [{ metadata: { name: "pod-wedged" } }] });
      mockBatchDeleteJob.mockRejectedValue(
        Object.assign(new Error("jobs is forbidden"), { code: 403 }),
      );
      const onLog = vi.fn().mockRejectedValue(new Error("log transport closed"));

      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await expect(promise).resolves.toBeUndefined();

      // Guard against a vacuous pass: the Job delete must have been attempted
      // and refused, or the warning is never reached.
      expect(mockBatchDeleteJob).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still deletes the cancelled Job when onLog rejects while logging a list failure", async () => {
    vi.useFakeTimers();
    try {
      // Good reads, then the list starts refusing: `lastObserved` survives, so
      // the outcome is `alive` and the Job must still be deleted.
      mockCoreDeletePod.mockResolvedValue({});
      let listCalls = 0;
      mockCoreListPods.mockImplementation(async () => {
        if (++listCalls > 3) throw Object.assign(new Error("pods is forbidden"), { code: 403 });
        return { items: [{ metadata: { name: "pod-wedged" } }] };
      });
      const onLog = vi.fn().mockRejectedValue(new Error("log transport closed"));

      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await expect(promise).resolves.toBeUndefined();

      // Guard against a vacuous pass: the list must actually have started failing.
      expect(listCalls).toBeGreaterThan(3);
      expect(mockBatchDeleteJob).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Ally Suggestion on #2099: logging only the *first* delete failure was sound
  // when the delete was issued once. Now that it is retried each poll, a 503 on
  // poll 1 that degrades into a persistent 403 reported the 503 while the
  // `undeleted` verdict was caused by the 403 — the logged cause and the cause
  // of the outcome disagreed.
  it("logs the final delete error at the deadline when the cause changed", async () => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod
        .mockRejectedValueOnce(Object.assign(new Error("service unavailable"), { code: 503 }))
        .mockRejectedValue(Object.assign(new Error("pods is forbidden"), { code: 403 }));
      mockCoreListPods.mockResolvedValue({ items: [{ metadata: { name: "pod-wedged" } }] });
      const onLog = vi.fn().mockResolvedValue(undefined);

      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      const log = onLog.mock.calls.map(([, m]: [string, string]) => m).join("");
      // Guard against a vacuous pass: the degradation must actually have happened.
      expect(mockCoreDeletePod.mock.calls.length).toBeGreaterThan(1);
      expect(log).toContain("service unavailable");
      expect(log).toContain("still refused at the teardown deadline: pods is forbidden");
      // The deadline line is emitted once, not once per 2s poll.
      expect(log.split("still refused at the teardown deadline").length - 1).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // The deadline line added above runs on the same unsupervised cancel path as
  // the two logs before it, so it needs the same guard — and a guard with no
  // failing mutation is a comment, not a test.
  it("still returns when onLog rejects while logging the deadline delete error", async () => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod
        .mockRejectedValueOnce(Object.assign(new Error("service unavailable"), { code: 503 }))
        .mockRejectedValue(Object.assign(new Error("pods is forbidden"), { code: 403 }));
      mockCoreListPods.mockResolvedValue({ items: [{ metadata: { name: "pod-wedged" } }] });
      const onLog = vi.fn().mockRejectedValue(new Error("log transport closed"));

      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await expect(promise).resolves.toBeUndefined();

      // Guard against a vacuous pass: the cause must actually have changed, or
      // the deadline line is never reached and the test proves nothing.
      expect(mockCoreDeletePod.mock.calls.length).toBeGreaterThan(1);
      // `undeleted` fails closed: the Job stays.
      expect(mockBatchDeleteJob).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // The negative control for the test above: a cause that never changes must
  // not produce a second line. Without it, "log the final error" degenerates
  // into the per-poll noise the one-shot flag exists to prevent.
  it("does not re-log an unchanged delete error at the deadline", async () => {
    vi.useFakeTimers();
    try {
      mockCoreDeletePod.mockRejectedValue(
        Object.assign(new Error("pods is forbidden"), { code: 403 }),
      );
      mockCoreListPods.mockResolvedValue({ items: [{ metadata: { name: "pod-wedged" } }] });
      const onLog = vi.fn().mockResolvedValue(undefined);

      const promise = teardownCancelledJob("paperclip", "ac-job", onLog);
      await vi.advanceTimersByTimeAsync(90_000);
      await promise;

      const log = onLog.mock.calls.map(([, m]: [string, string]) => m).join("");
      expect(mockCoreDeletePod.mock.calls.length).toBeGreaterThan(1);
      expect(log).toContain("failed to delete pods for job");
      expect(log).not.toContain("still refused at the teardown deadline");
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── execute: grace-period fallback (FAR-23) ─────────────────────────────────

// ─── execute: concurrency guard — multiple orphan sorting ────────────────────

describe("execute: concurrency guard — multiple orphans", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    process.env.PAPERCLIP_API_URL = "https://paperclip.test";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: "prior-run", status: "running", startedAt: new Date().toISOString() }),
    }));
    mockGetSelfPodInfo.mockResolvedValue(makeSelfPodResult());
    // Model the real API: a successful pod delete makes the pods go
    // away, so the BLO-35486 teardown poll observes an empty list. Tests that
    // want the "pod outlived teardown" branch override this.
    mockCoreDeletePod.mockImplementation(async () => {
      mockCoreListPods.mockResolvedValue({ items: [] });
      return {};
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.PAPERCLIP_API_URL;
  });

  it("blocks when any run-table-active orphan remains after stale jobs are filtered", async () => {
    const orphanOld = makeJob({ runId: "prior-1", agentId: "agent-abc", taskId: "task-match" });
    orphanOld.metadata!.creationTimestamp = new Date("2024-01-01T00:00:00Z") as unknown as Date;
    const orphanNew = makeJob({ runId: "prior-2", agentId: "agent-abc", taskId: "task-other" });
    orphanNew.metadata!.creationTimestamp = new Date("2024-01-02T00:00:00Z") as unknown as Date;

    mockBatchListJobs.mockResolvedValue({ items: [orphanOld, orphanNew] });
    const result = await execute(
      makeCtx({ context: { taskId: "task-match" } } as Partial<AdapterExecutionContext>),
    );

    expect(result.errorCode).toBe("k8s_concurrent_run_blocked");
    expect(result.errorMessage).toContain("active run");
  });
});

// ─── shouldAbortForCancellation ──────────────────────────────────────────────

describe("shouldAbortForCancellation", () => {
  it("returns false for undefined", () => {
    expect(shouldAbortForCancellation(undefined)).toBe(false);
  });

  it("returns false for empty string", () => {
    expect(shouldAbortForCancellation("")).toBe(false);
  });

  it("returns false when status is 'running'", () => {
    expect(shouldAbortForCancellation("running")).toBe(false);
  });

  it("returns true when status is 'cancelled'", () => {
    expect(shouldAbortForCancellation("cancelled")).toBe(true);
  });

  it("returns true when status is 'cancelling'", () => {
    expect(shouldAbortForCancellation("cancelling")).toBe(true);
  });

  // FAR-107: terminal-but-not-cancelled statuses MUST NOT trigger Job deletion.
  // The previous "anything but running" guard caused k8s_job_deleted_externally
  // false positives for in-flight runs whenever the API briefly reported a
  // transient/stale status.
  it("returns false for non-cancellation terminal statuses (FAR-107)", () => {
    expect(shouldAbortForCancellation("succeeded")).toBe(false);
    expect(shouldAbortForCancellation("failed")).toBe(false);
    expect(shouldAbortForCancellation("completed")).toBe(false);
  });

  it("returns false for unknown statuses (FAR-107)", () => {
    expect(shouldAbortForCancellation("unknown")).toBe(false);
    expect(shouldAbortForCancellation("queued")).toBe(false);
    expect(shouldAbortForCancellation("pending")).toBe(false);
  });
});


// ─── execute: per-agent creation mutex (FAR-29 TOCTOU fix) ───────────────────
//
// Verifies that two concurrent execute() calls for the same agent cannot both
// enter the listNamespacedJob → createNamespacedJob sequence simultaneously.
// Without the per-agent mutex, both would pass the concurrency guard before
// either job appears in the other's list query.

describe("execute: per-agent creation mutex prevents TOCTOU race", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockReadSkillEntries.mockResolvedValue([]);
    mockGetSelfPodInfo.mockResolvedValue(makeSelfPodResult());
    // Model the real API: a successful pod delete makes the pods go
    // away, so the BLO-35486 teardown poll observes an empty list. Tests that
    // want the "pod outlived teardown" branch override this.
    mockCoreDeletePod.mockImplementation(async () => {
      mockCoreListPods.mockResolvedValue({ items: [] });
      return {};
    });
    mockPrepareBundle.mockResolvedValue(makeBundle());
    // Make job creation fail so the guard+create phase exits quickly and
    // releases the mutex without needing to mock the full streaming path.
    mockBatchCreateJob.mockRejectedValue(new Error("mock: create not configured"));
    mockBatchDeleteJob.mockResolvedValue({});
    mockCoreDeleteSecret.mockResolvedValue({});
  });

  it("serializes guard phases for the same agent: call-2 waits until call-1 exits guard+create", async () => {
    const listCalls: string[] = [];
    let resolveFirstList!: (v: { items: [] }) => void;

    mockBatchListJobs
      .mockImplementationOnce(() => {
        listCalls.push("call-1");
        return new Promise<{ items: [] }>((resolve) => { resolveFirstList = resolve; });
      })
      .mockImplementation(() => {
        listCalls.push("call-2");
        return Promise.resolve({ items: [] });
      });

    const p1 = execute(makeCtx({ runId: "run-1" }));
    const p2 = execute(makeCtx({ runId: "run-2" }));

    // Drain microtasks: call-1 should be suspended in listNamespacedJob while
    // call-2 waits behind the per-agent mutex, not yet calling list.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(listCalls).toEqual(["call-1"]);

    // Let call-1's guard resolve (no running jobs). It will proceed to job
    // creation, fail (mock rejects), and release the mutex in finally.
    resolveFirstList({ items: [] });
    await Promise.allSettled([p1, p2]);

    // call-2 must have listed, and only AFTER call-1's guard resolved.
    // The exact order: call-1 listed → call-1 list resolved → call-2 listed.
    expect(listCalls).toEqual(["call-1", "call-2"]);
  });

  it("does not serialize guard phases for different agents", async () => {
    const listCalls: string[] = [];
    let resolveAgentAList!: (v: { items: [] }) => void;

    // Agent A's list is artificially slow. Agent B (different id) should
    // proceed immediately without waiting — the mutex is keyed by agent id.
    mockBatchListJobs
      .mockImplementationOnce(() => {
        listCalls.push("A");
        return new Promise<{ items: [] }>((resolve) => { resolveAgentAList = resolve; });
      })
      .mockImplementation(() => {
        listCalls.push("B");
        return Promise.resolve({ items: [] });
      });

    const ctxA = makeCtx({ runId: "run-A" });
    const ctxB = makeCtx({
      runId: "run-B",
      agent: { id: "agent-other", companyId: "co1", name: "Other Agent", adapterType: "claude_k8s", adapterConfig: {} },
    } as Partial<AdapterExecutionContext>);

    const pA = execute(ctxA);
    const pB = execute(ctxB);

    // Drain microtasks — B should have called list even though A is still
    // suspended, because they use separate mutex slots.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(listCalls).toContain("B");

    // Let A complete so the promises settle cleanly.
    resolveAgentAList({ items: [] });
    await Promise.allSettled([pA, pB]);
  });
});
// ─── execute: orphan-secret sweep wire-up (BLO-21857) ────────────────────────

// The sweep itself is unit-tested in secret-sweep.test.ts. What these two cover
// is the wire-up: that execute() actually reaches it, with the namespace and the
// real CoreV1Api, and that a sweep failure cannot fail the run. Both re-import
// execute.js under vi.resetModules() because the interval gate is module-level
// state — without a fresh module the first execute() anywhere in this file has
// already consumed the interval slot.
describe("execute: orphan-secret sweep wire-up (BLO-21857)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadSkillEntries.mockResolvedValue([]);
    mockGetSelfPodInfo.mockResolvedValue(makeSelfPodResult());
    mockBatchListJobs.mockResolvedValue({ items: [] });
    // Default for this block: the API server confirms the derived Job is gone,
    // which is what lets the sweep act. Individual tests override.
    mockBatchReadJob.mockRejectedValue(
      Object.assign(new Error("jobs.batch not found"), { code: 404 }),
    );
    mockCoreDeleteSecret.mockResolvedValue({});
  });

  it("collects an ownerless run Secret on the execute() path", async () => {
    vi.resetModules();
    mockCoreListSecrets.mockResolvedValue({
      items: [
        {
          metadata: {
            name: "ac-agent-run-orphan-prompt",
            labels: {
              "app.kubernetes.io/managed-by": "paperclip",
              "paperclip.io/adapter-type": "claude_k8s",
              "paperclip.io/run-id": "run-orphan",
            },
            creationTimestamp: new Date(Date.now() - 3_600_000),
            resourceVersion: "4242",
          },
        },
      ],
    });

    const { execute: freshExecute } = await import("./execute.js");
    // The run itself is irrelevant here — the sweep fires before the job guard.
    await freshExecute(makeCtx()).catch(() => {});

    expect(mockCoreListSecrets).toHaveBeenCalledWith({
      namespace: "paperclip",
      labelSelector:
        "app.kubernetes.io/managed-by=paperclip,paperclip.io/adapter-type=claude_k8s,paperclip.io/run-id",
    });
    // The pre-delete point read is what authorises the delete: the list snapshot
    // alone is never enough (PR #1459 review).
    expect(mockBatchReadJob).toHaveBeenCalledWith({
      name: "ac-agent-run-orphan",
      namespace: "paperclip",
    });
    // Conditional on the version the sweep judged (PR #2370 review I1).
    expect(mockCoreDeleteSecret).toHaveBeenCalledWith({
      name: "ac-agent-run-orphan-prompt",
      namespace: "paperclip",
      body: { preconditions: { resourceVersion: "4242" } },
    });
  });

  it("does not collect an ownerless run Secret whose Job the API server still reports", async () => {
    // Same Secret, but the point read finds the Job — a launch that created it
    // after the sweep's list snapshot. Deleting here would strip a live run's
    // credentials.
    vi.resetModules();
    mockCoreListSecrets.mockResolvedValue({
      items: [
        {
          metadata: {
            name: "ac-agent-run-orphan-prompt",
            labels: {
              "app.kubernetes.io/managed-by": "paperclip",
              "paperclip.io/adapter-type": "claude_k8s",
              "paperclip.io/run-id": "run-orphan",
            },
            creationTimestamp: new Date(Date.now() - 3_600_000),
            resourceVersion: "4242",
          },
        },
      ],
    });
    mockBatchReadJob.mockResolvedValue({ metadata: { name: "ac-agent-run-orphan" } });

    const { execute: freshExecute } = await import("./execute.js");
    await freshExecute(makeCtx()).catch(() => {});

    // Keyed on the name alone: an exact-shape negative would pass vacuously
    // once the delete carries a body.
    expect(mockCoreDeleteSecret).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "ac-agent-run-orphan-prompt" }),
    );
    // And it was the point read that saved it, not an earlier retain.
    expect(mockBatchReadJob).toHaveBeenCalledWith({
      name: "ac-agent-run-orphan",
      namespace: "paperclip",
    });
  });

  it("does not fail the run when the sweep itself throws", async () => {
    vi.resetModules();
    mockCoreListSecrets.mockRejectedValue(new Error("secrets forbidden"));

    const { execute: freshExecute } = await import("./execute.js");
    const result = await freshExecute(makeCtx());

    expect(mockCoreListSecrets).toHaveBeenCalled();
    // Whatever this run's outcome is, it must not be attributed to cleanup.
    expect(result.errorCode ?? "").not.toContain("secret");
    expect(result.errorMessage ?? "").not.toContain("secrets forbidden");
  });

  // PR #1459 review: the sweep is awaited inside the per-agent creation mutex,
  // which is released only by the `finally` at the bottom of execute(). A
  // rejection is caught by the gate, but a *hang* is not a rejection — so before
  // the timeout, a wedged listNamespacedSecret stalled the run that triggered it
  // AND held that agent's mutex slot for the lifetime of the process, blocking
  // every later execute() for the same agent. Both calls below hang forever
  // without the bound, so asserting that they settle at all is the regression.
  it("survives a listNamespacedSecret that never settles, and frees the agent mutex", async () => {
    vi.resetModules();
    mockCoreListSecrets.mockImplementation(() => new Promise(() => {}));

    const { execute: freshExecute } = await import("./execute.js");
    // Same agent id => same creation-mutex key => the second call queues behind
    // the first. A short sweep bound keeps the test fast; 15s is the default.
    const config = { orphanSecretSweepTimeoutMs: 100 };
    const first = freshExecute(makeCtx({ config, runId: "run-hang-1" })).catch(() => "settled");
    const second = freshExecute(makeCtx({ config, runId: "run-hang-2" })).catch(() => "settled");

    const outcome = await Promise.race([
      Promise.all([first, second]).then(() => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("stuck"), 10_000)),
    ]);

    expect(outcome).toBe("settled");
    expect(mockCoreListSecrets).toHaveBeenCalled();
  }, 20_000);
});

// BLO-39114: the integration test that exercises this guard feeds it
// `…/not-a-pod-log.yaml`, which is already absolute and `..`-free — so it
// pins only the suffix clause and the other two survive being deleted.  One
// assertion per clause, so reverting any one of the three reddens exactly one
// line here.
describe("isReapablePodLogPath", () => {
  it("rejects a relative path", () => {
    expect(isReapablePodLogPath("relative/r.pod.ndjson")).toBe(false);
  });

  it("rejects a path that traverses upward", () => {
    expect(isReapablePodLogPath("/a/../../etc/r.pod.ndjson")).toBe(false);
  });

  it("rejects anything that is not a pod log", () => {
    expect(isReapablePodLogPath("/etc/kubernetes/admin.conf")).toBe(false);
  });

  // The guard's only positive control, so it calls `buildPodLogPath` rather
  // than restating what it emits.  A literal here would keep passing if the
  // producer ever changed its root or suffix, while the guard started
  // rejecting every real annotation and the foreign reap silently stopped
  // unlinking — the exact producer/consumer drift this ticket is about.
  it("accepts what buildPodLogPath actually produces", () => {
    expect(isReapablePodLogPath(buildPodLogPath("c", "a", "r"))).toBe(true);
    expect(isReapablePodLogPath(buildPodLogPath("c", "a", "r", "iso"))).toBe(true);
  });
});

// BLO-32734: the pod log's lifetime must not be gated on the Job delete
// succeeding.  Before the fix the unlink was sequenced *after*
// deleteNamespacedJob inside one try, so every already-deleted Job (TTL
// reaped, deleted externally, or reaped by a prior reattach — all normal)
// threw past the unlink and leaked the log onto the shared PVC.  >=20,480
// orphaned .pod.ndjson files had accumulated over ~1 month, unreported,
// because the swallowing catch names the Job and never the file.
describe("cleanupJob pod-log reaping", () => {
  const tmpRoot = path.join(os.tmpdir(), "blo-32734-cleanup");

  beforeEach(() => {
    vi.resetAllMocks();
    // A list that ran and saw no pods.  Left unset, the reset mock resolves
    // `undefined`, which `podList?.items ?? []` also reads as gone — so the
    // `true` assertions below would pass on an unparseable response too.
    mockCoreListPods.mockResolvedValue({ items: [] });
  });

  async function makePodLog(name: string): Promise<string> {
    await mkdir(tmpRoot, { recursive: true });
    const p = path.join(tmpRoot, name);
    await writeFile(p, '{"type":"system"}\n', "utf-8");
    return p;
  }

  const exists = async (p: string): Promise<boolean> =>
    await stat(p).then(() => true, () => false);

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("removes the pod log when the Job delete succeeds", async () => {
    const podLogPath = await makePodLog("ok.pod.ndjson");
    mockBatchDeleteJob.mockResolvedValueOnce({});

    await cleanupJob("ns", "job-ok", vi.fn(), undefined, podLogPath);

    expect(await exists(podLogPath)).toBe(false);
  });

  it("still removes the pod log when the Job delete 404s (the regression)", async () => {
    const podLogPath = await makePodLog("gone.pod.ndjson");
    mockBatchDeleteJob.mockRejectedValueOnce(
      new ApiException(404, "jobs.batch \"job-gone\" not found", {}, {}),
    );
    const onLog = vi.fn();

    await expect(cleanupJob("ns", "job-gone", onLog, undefined, podLogPath)).resolves.toBe(true);

    expect(await exists(podLogPath)).toBe(false);
    // The Job-delete failure is still reported — the fix decouples the two
    // steps, it does not silence the first one.
    expect(onLog).toHaveBeenCalledWith(
      "stderr",
      expect.stringContaining("failed to cleanup job job-gone"),
    );
  });

  // #2099 rebuild review: when pods are not confirmed gone, cleanupJob retains
  // the Job and Secrets, but it must still reap the log.  Nothing else will.
  // The stale-Job guard only reaps non-terminal Jobs, and the retained Job is
  // normally terminal, so ttlSecondsAfterFinished deletes it and leaks the log
  // (BLO-32734's leak, reached through the retain path).
  it("still removes the pod log when pods outlive teardown and the Job is retained", async () => {
    const podLogPath = await makePodLog("retained.pod.ndjson");
    // A Terminating pod that never goes away: the delete is accepted, so the
    // verdict at the deadline is `alive`.
    mockCoreListPods.mockResolvedValue({
      items: [{ metadata: { name: "job-retain-pod", deletionTimestamp: new Date() } }],
    });
    vi.useFakeTimers();
    try {
      const promise = cleanupJob("ns", "job-retain", vi.fn(), undefined, podLogPath);
      await vi.advanceTimersByTimeAsync(90_000);
      await expect(promise).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(mockBatchDeleteJob).not.toHaveBeenCalled();
    expect(await exists(podLogPath)).toBe(false);
  });

  it("still removes the pod log when the Job delete fails for any other reason", async () => {
    const podLogPath = await makePodLog("boom.pod.ndjson");
    mockBatchDeleteJob.mockRejectedValueOnce(new Error("connection refused"));

    await cleanupJob("ns", "job-boom", vi.fn(), undefined, podLogPath);

    expect(await exists(podLogPath)).toBe(false);
  });

  it("is silent when there is no pod log to remove", async () => {
    mockBatchDeleteJob.mockResolvedValueOnce({});
    const onLog = vi.fn();

    await cleanupJob("ns", "job-none", onLog, undefined, path.join(tmpRoot, "absent.pod.ndjson"));

    // ENOENT is the normal case (the pod may never have written one) and must
    // not produce a warning, or every clean run would emit noise.
    expect(onLog).not.toHaveBeenCalledWith("stderr", expect.stringContaining("pod log"));
    // ...and must not produce a *note* either.  This is the assertion that
    // kills `reportMissing = false` -> `true`: the flipped default reports the
    // ENOENT miss on stdout, which the stderr assertion above sails past.
    expect(onLog).not.toHaveBeenCalledWith("stdout", expect.stringContaining("was already gone"));
  });

  it("does nothing when podLogPath is undefined", async () => {
    mockBatchDeleteJob.mockResolvedValueOnce({});
    const onLog = vi.fn();
    await expect(cleanupJob("ns", "job-undef", onLog, undefined, undefined)).resolves.toBe(true);
    // The other half of the default: a flipped `reportMissing` warns on stderr
    // here, so this pins the no-annotation branch to opt-in as well.
    expect(onLog).not.toHaveBeenCalled();
  });

  // BLO-39114: on the foreign-run reap the caller asked for a specific file by
  // reading the Job's annotation, so a miss is information rather than the
  // routine no-op it is for the owning run.  Two different misses, two
  // different meanings, deliberately on two different streams — so neither
  // branch can be reverted without exactly one of these reddening.
  it("warns when asked to reap authoritatively and the Job carries no pod-log annotation", async () => {
    mockBatchDeleteJob.mockResolvedValueOnce({});
    const onLog = vi.fn();

    await cleanupJob("ns", "job-noann", onLog, undefined, undefined, true);

    // We knowingly left a file on the shared PVC — that is the leak, and it
    // must not be silent.
    expect(onLog).toHaveBeenCalledWith(
      "stderr",
      expect.stringContaining("carries no paperclip.io/pod-log-path annotation"),
    );
  });

  it("notes, without warning, an authoritative reap whose pod log is already gone", async () => {
    mockBatchDeleteJob.mockResolvedValueOnce({});
    const onLog = vi.fn();
    const absent = path.join(tmpRoot, "never-written.pod.ndjson");

    await cleanupJob("ns", "job-absent", onLog, undefined, absent, true);

    // Reported, not swallowed...
    expect(onLog).toHaveBeenCalledWith("stdout", expect.stringContaining("was already gone"));
    // ...but not a warning: an orphan whose pod died before it ever wrote a
    // log is the common case, and nothing leaked.
    expect(onLog).not.toHaveBeenCalledWith("stderr", expect.stringContaining("pod log"));
  });

  // cleanupJob's docstring promises "failures are logged but not thrown", and
  // the dominant call site is inside a `finally` where a throw would mask the
  // block's original outcome.  Both warning paths therefore have to survive an
  // onLog that rejects.  One test per path, each isolated so that reverting
  // either guard reddens exactly one of them.
  it.each([
    ["the pod list", () => mockCoreListPods, { items: [] }, 0],
    ["the Job delete", () => mockBatchDeleteJob, {}, 1],
  ])("leaves the pod log alone when aborted while %s is stalled", async (_call, mock, reply, jobDeletes) => {
    const podLogPath = await makePodLog("aborted.pod.ndjson");
    mockCoreListPods.mockResolvedValue({ items: [] });
    let answer!: (value: unknown) => void;
    mock().mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const abort = new AbortController();

    const pending = cleanupJob("ns", "job-aborted", vi.fn(), undefined, podLogPath, false, { signal: abort.signal });
    await vi.waitFor(() => expect(mock()).toHaveBeenCalled());
    abort.abort();
    answer(reply);
    await pending;

    expect(mockBatchDeleteJob).toHaveBeenCalledTimes(jobDeletes);
    expect(await exists(podLogPath)).toBe(true);
  });

  it("leaves the pod log alone when aborted while the retention warning is stalled", async () => {
    const podLogPath = await makePodLog("aborted-warning.pod.ndjson");
    mockCoreListPods.mockResolvedValue({ items: [{ metadata: { name: "p", deletionTimestamp: new Date() } }] });
    let answer!: () => void;
    const onLog = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
    const abort = new AbortController();
    vi.useFakeTimers();
    try {
      const pending = cleanupJob("ns", "job-warned", onLog, undefined, podLogPath, false, { signal: abort.signal });
      await vi.advanceTimersByTimeAsync(90_000);
      expect(onLog).toHaveBeenCalled();
      abort.abort();
      answer();
      await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(await exists(podLogPath)).toBe(true);
  });

  it("does not throw when onLog rejects while reporting a Job-delete failure", async () => {
    const podLogPath = await makePodLog("logsink-job.pod.ndjson");
    mockBatchDeleteJob.mockRejectedValueOnce(new Error("connection refused"));
    const onLog = vi.fn().mockRejectedValue(new Error("log sink closed"));

    await expect(
      cleanupJob("ns", "job-logsink", onLog, undefined, podLogPath),
    ).resolves.toBe(false);
    // The unlink still ran: a rejecting log sink must not cost us the file.
    expect(await exists(podLogPath)).toBe(false);
  });

  it("does not throw when onLog rejects while reporting a pod-log unlink failure", async () => {
    // A directory makes unlink(2) fail with a real non-ENOENT errno (EISDIR /
    // EPERM), so this exercises the warning path without mocking node:fs.
    const podLogDir = path.join(tmpRoot, "logsink-unlink.pod.ndjson");
    await mkdir(podLogDir, { recursive: true });
    mockBatchDeleteJob.mockResolvedValueOnce({});
    const onLog = vi.fn().mockRejectedValue(new Error("log sink closed"));

    await expect(
      cleanupJob("ns", "job-unlink-logsink", onLog, undefined, podLogDir),
    ).resolves.toBe(true);
    expect(onLog).toHaveBeenCalledWith(
      "stderr",
      expect.stringContaining("failed to remove pod log"),
    );
  });
});


// PEN-4023 / PEN-4016. Every agent Job in production carries
// `spec.activeDeadlineSeconds: 7200` written by something outside this
// adapter, while `config.timeoutSec` is 0 — so the adapter logs
// `(deadline: none)`, Kubernetes kills the Job at two hours, and the run used
// to be reported as `Timed out after 0s`. Eleven runs across two agents were
// lost that way, eight of them in a 105-second window at 7248–7305 s, and the
// signature was unreadable because the number that fired was written nowhere.
describe("waitForJobCompletion: reports the bound that fired (PEN-4023)", () => {
  const DEADLINE_EXCEEDED_JOB = {
    spec: { activeDeadlineSeconds: 7200 },
    status: {
      conditions: [{
        type: "Failed",
        status: "True",
        reason: "DeadlineExceeded",
        // The real kubelet message. Note it carries no number — which is why
        // the bound has to come off `spec`, not off the condition text.
        message: "Job was active longer than specified deadline",
      }],
    },
  };

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("reads the Job's own activeDeadlineSeconds, not any configured value", async () => {
    mockBatchReadJob.mockResolvedValue(DEADLINE_EXCEEDED_JOB);

    // timeoutMs 0 is the production shape: `timeoutSec: 0` makes the adapter's
    // own poll loop unbounded, so the only bound in play is the Job's.
    const result = await waitForJobCompletion("paperclip", "ac-job", 0);

    expect(result).toEqual({
      succeeded: false,
      timedOut: true,
      timeoutBound: { source: "job_deadline", seconds: 7200 },
    });
  });

  it("reports an unreadable deadline as unknown rather than as zero", async () => {
    // A Job killed for exceeding a deadline whose value we cannot read. Null
    // must stay distinguishable from 0 — collapsing them is the defect.
    mockBatchReadJob.mockResolvedValue({
      spec: {},
      status: { conditions: [{ type: "Failed", status: "True", reason: "DeadlineExceeded" }] },
    });

    const result = await waitForJobCompletion("paperclip", "ac-job", 0);

    expect(result.timedOut).toBe(true);
    expect(result.timeoutBound).toEqual({ source: "job_deadline", seconds: null });
  });

  it("does not claim a timeout for a Job that failed for any other reason", async () => {
    mockBatchReadJob.mockResolvedValue({
      spec: { activeDeadlineSeconds: 7200 },
      status: {
        conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded" }],
      },
    });

    const result = await waitForJobCompletion("paperclip", "ac-job", 0);

    // A deadline on the spec is not evidence it fired.
    expect(result).toEqual({ succeeded: false, timedOut: false });
  });

  it("names its own wait budget when the poll loop runs out instead", async () => {
    // Distinct from the Job deadline and from `timeoutSec`: this bound is
    // `(timeoutSec + graceSec)`, and mislabelling it `config` is the same
    // class of error as reporting the configured value for a Job kill.
    mockBatchReadJob.mockResolvedValue({ spec: {}, status: { conditions: [] } });

    const result = await waitForJobCompletion("paperclip", "ac-job", 1);

    expect(result.timedOut).toBe(true);
    expect(result.timeoutBound).toEqual({ source: "adapter_completion_wait", seconds: 0 });
  });

  it("distinguishes the bounded state re-check from the ordinary completion wait", async () => {
    mockBatchReadJob.mockResolvedValue({ spec: {}, status: { conditions: [] } });

    const result = await waitForJobCompletion(
      "paperclip", "ac-job", 1, undefined, undefined, "adapter_state_recheck",
    );

    expect(result.timeoutBound).toEqual({ source: "adapter_state_recheck", seconds: 0 });
  });

  it("reports no bound at all on a clean completion", async () => {
    mockBatchReadJob.mockResolvedValue({
      spec: { activeDeadlineSeconds: 7200 },
      status: { conditions: [{ type: "Complete", status: "True" }] },
    });

    const result = await waitForJobCompletion("paperclip", "ac-job", 0);

    expect(result).toEqual({ succeeded: true, timedOut: false });
  });

  // The two halves composed. Each is individually plausible in isolation —
  // the wait returns a correct bound, and the formatter renders whatever it is
  // handed — so pin them together, end to end, on the exact production shape.
  it("renders the observed deadline, never the configured zero", async () => {
    mockBatchReadJob.mockResolvedValue(DEADLINE_EXCEEDED_JOB);

    const { timeoutBound } = await waitForJobCompletion("paperclip", "ac-job", 0);
    const fired = describeFiredTimeoutBound(timeoutBound ?? null, /* configuredTimeoutSec */ 0);

    expect(fired.message).toBe("Timed out after 7200s (Job activeDeadlineSeconds; adapter timeoutSec=0)");
    expect(fired.seconds).toBe(7200);
    expect(fired.source).toBe("job_deadline");
  });
});

describe("describeFiredTimeoutBound (PEN-4023)", () => {
  it("names the disagreement when the Job's bound is not the configured one", () => {
    // Saying both is the point: `Timed out after 7200s` alone would read as
    // "something configured 7200", and the finding is that nothing did.
    expect(describeFiredTimeoutBound({ source: "job_deadline", seconds: 7200 }, 0).message).toBe(
      "Timed out after 7200s (Job activeDeadlineSeconds; adapter timeoutSec=0)",
    );
  });

  it("omits the comparison when the Job's bound is the configured one", () => {
    expect(describeFiredTimeoutBound({ source: "job_deadline", seconds: 900 }, 900).message).toBe(
      "Timed out after 900s (Job activeDeadlineSeconds)",
    );
  });

  it("falls back to the configured bound only when nothing was observed", () => {
    expect(describeFiredTimeoutBound(null, 45)).toEqual({
      message: "Timed out after 45s (adapter timeoutSec)",
      seconds: 45,
      source: "config",
    });
  });

  it("says it does not know, rather than saying zero", () => {
    expect(describeFiredTimeoutBound(null, 0)).toEqual({
      message:
        "Timed out, but no bound could be identified: the adapter configured none " +
        "(timeoutSec=0) and no Job deadline was observed",
      seconds: null,
      source: "unknown",
    });

    expect(describeFiredTimeoutBound({ source: "job_deadline", seconds: null }, 0)).toEqual({
      message:
        "Timed out: Job activeDeadlineSeconds fired but did not report a usable bound " +
        "(adapter timeoutSec=0)",
      seconds: null,
      source: "job_deadline",
    });

    // Zero is not a bound either: nothing fires after zero seconds, so a
    // literal 0 is declined rather than rendered as `Timed out after 0s`.
    expect(describeFiredTimeoutBound({ source: "adapter_completion_wait", seconds: 0 }, 0).seconds).toBeNull();
  });

  // THE REGRESSION PIN for the adapter half. `Timed out after 0s` is the exact
  // string that made a 2-hour fleet-wide kill look like a rendering glitch;
  // assert it is unproducible across every input, rather than asserting the
  // happy path alone.
  it("can never produce \"Timed out after 0s\"", () => {
    const bounds = [
      null,
      { source: "job_deadline" as const, seconds: null },
      { source: "job_deadline" as const, seconds: 0 },
      { source: "job_deadline" as const, seconds: 7200 },
      { source: "adapter_completion_wait" as const, seconds: null },
      { source: "adapter_completion_wait" as const, seconds: 0 },
      { source: "adapter_completion_wait" as const, seconds: 615 },
      { source: "adapter_state_recheck" as const, seconds: 60 },
    ];

    for (const bound of bounds) {
      for (const configuredTimeoutSec of [0, 45, 900, 7200]) {
        const { message, seconds, source } = describeFiredTimeoutBound(bound, configuredTimeoutSec);
        const context = JSON.stringify({ bound, configuredTimeoutSec });

        // The bare string, in the shape the incident produced it.
        expect(message, context).not.toContain("Timed out after 0s");

        // A `0` may legitimately appear as `timeoutSec=0`, which is the
        // diagnostic. What must never happen is reporting the configured
        // value as the bound that fired while an observed one exists.
        if (bound?.seconds != null && bound.seconds > 0) {
          expect(message, context).toContain(`Timed out after ${bound.seconds}s`);
          expect(seconds, context).toBe(bound.seconds);
          expect(source, context).toBe(bound.source);
        }

        // Every outcome either names a positive number or says plainly that
        // it cannot. There is no third state that renders an unusable value.
        if (seconds == null) {
          expect(message.toLowerCase(), context).toMatch(
            /did not report a usable bound|no bound could be identified/,
          );
        } else {
          expect(seconds, context).toBeGreaterThan(0);
        }
      }
    }
  });
});

describe("execute: timeout result construction (PEN-4023)", () => {
  it("builds the whole result from the observed bound, config untouched", () => {
    // The production shape: configured 0, Job deadline 7200.
    expect(buildTimeoutExecutionResult(null, { source: "job_deadline", seconds: 7200 }, 0)).toEqual({
      exitCode: null,
      signal: null,
      timedOut: true,
      errorCode: "timeout",
      errorMessage: "Timed out after 7200s (Job activeDeadlineSeconds; adapter timeoutSec=0)",
      resultJson: {
        observedTimeoutSec: 7200,
        observedTimeoutSource: "job_deadline",
        // Kept beside the observed value rather than instead of it: the
        // disagreement is the diagnostic, so the record carries both.
        configuredTimeoutSec: 0,
      },
    });
  });

  it("still records a greppable provenance when no bound could be named", () => {
    expect(buildTimeoutExecutionResult(137, null, 0).resultJson).toEqual({
      observedTimeoutSec: null,
      observedTimeoutSource: "unknown",
      configuredTimeoutSec: 0,
    });
  });

  // STATIC PIN for the single statement no behavioural test in this suite can
  // reach: `execute()` cannot be driven to its timeout return without a
  // running-pod and log-tail fixture that does not exist here. Without this,
  // reverting that one line restores `Timed out after 0s` with a fully green
  // suite — measured, not assumed. Same idiom as the stdout-accumulator pin
  // above.
  it("routes execute()'s timeout return through the builder", async () => {
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");

    expect(source).toMatch(
      /if \(jobTimedOut\) \{\s*\n\s*return buildTimeoutExecutionResult\(exitCode, jobTimeoutBound, timeoutSec\);\s*\n\s*\}/,
    );

    // And the defective formatting is gone from the file entirely, not merely
    // bypassed at this one call site.
    expect(source).not.toMatch(/Timed out after \$\{timeoutSec\}s/);
  });
});

describe("promptBundleSizingKey (PEN-4932 stage 4b)", () => {
  // This key is the whole correctness argument for reporting a CACHED sizing as this
  // run's own measurement. `bundleKey` covers the instructions and every skill's
  // content, but NOT the three inputs `skillSourceNeedsProjection` reads — so if any
  // of them stopped changing the key, two runs that project different entry sets would
  // share a cache slot and one would be reported with the other's bytes.
  const base = {
    bundleKey: "bundle-key-aaa",
    serverDataMountPath: "/paperclip",
    skills: [
      { key: "alpha", runtimeName: "alpha", source: "/paperclip/skills/co/alpha" },
      { key: "beta", runtimeName: "beta", source: "/app/skills/beta" },
    ],
    catalogBackedSkillKeys: new Set(["alpha"]),
  };

  it("is stable for identical inputs", () => {
    expect(promptBundleSizingKey(base)).toBe(promptBundleSizingKey({ ...base }));
  });

  it("is stable across skill input order", () => {
    // The cache must hit when only the caller's array order differs, or it degrades to
    // no cache at all on a set the server legitimately reorders.
    expect(promptBundleSizingKey({ ...base, skills: [...base.skills].reverse() })).toBe(
      promptBundleSizingKey(base),
    );
  });

  it("changes when the bundle key changes", () => {
    expect(promptBundleSizingKey({ ...base, bundleKey: "bundle-key-bbb" })).not.toBe(
      promptBundleSizingKey(base),
    );
  });

  it("changes when a skill source path moves", () => {
    const moved = [{ ...base.skills[0]!, source: "/srv/elsewhere/alpha" }, base.skills[1]!];
    expect(promptBundleSizingKey({ ...base, skills: moved })).not.toBe(promptBundleSizingKey(base));
  });

  it("changes when the server data mount changes", () => {
    expect(promptBundleSizingKey({ ...base, serverDataMountPath: "/mnt/data" })).not.toBe(
      promptBundleSizingKey(base),
    );
  });

  it("changes when the catalog-backed set changes", () => {
    // The input that decides whether an off-mount entry is projected or treated as an
    // image path, so a sizing computed under one set must not be served under another.
    expect(promptBundleSizingKey({ ...base, catalogBackedSkillKeys: new Set(["alpha", "beta"]) })).not.toBe(
      promptBundleSizingKey(base),
    );
  });

  it("changes when a skill's runtimeName changes", () => {
    const renamed = [{ ...base.skills[0]!, runtimeName: "alpha-v2" }, base.skills[1]!];
    expect(promptBundleSizingKey({ ...base, skills: renamed })).not.toBe(promptBundleSizingKey(base));
  });

  it("does not collide when a delimiter-looking string appears inside a field", () => {
    // Fields are NUL-separated precisely so a source containing the separator text
    // cannot forge a different entry's encoding.
    const sneaky = [{ key: "alpha", runtimeName: "alpha", source: "/paperclip/skills/co/alpha\u0000x" }, base.skills[1]!];
    expect(promptBundleSizingKey({ ...base, skills: sneaky })).not.toBe(promptBundleSizingKey(base));
  });
});

describe("describeProjectionRefusal (PEN-4932 stage 4b)", () => {
  // A refusal is cached and replayed on later runs, so anything it carries that names
  // the run which FIRST hit it would appear beside a different `runId` on every
  // subsequent emit — and a reader joining on that id lands on the wrong run. The
  // fields kept here must therefore be run-independent, which is a property worth a
  // test rather than a comment.
  it("keeps no company or run identity from the refusing run", async () => {
    const { PromptBundleOverBudgetError } = await import("./prompt-bundle-projection.js");
    const err = new PromptBundleOverBudgetError({
      companyId: "co-FIRST",
      runLabel: "run-FIRST",
      totalValueBytes: 99,
      maxBytes: 10,
      fileCount: 3,
      bytesBySkillKey: { fat: 99 },
    });
    // Positive control: the message the previous implementation cached DID carry it,
    // so this test would have been vacuous against a message that never named a run.
    expect(err.message).toContain("run-FIRST");

    const refusal = describeProjectionRefusal(err);
    const serialized = JSON.stringify(refusal);
    expect(serialized).not.toContain("co-FIRST");
    expect(serialized).not.toContain("run-FIRST");
    expect(refusal.detail).toEqual({
      kind: "over_budget",
      totalValueBytes: 99,
      maxBytes: 10,
      fileCount: 3,
      bytesBySkillKey: { fat: 99 },
    });
  });

  it("carries the too-many-files refusal structurally", async () => {
    const { PromptBundleTooManyFilesError } = await import("./prompt-bundle-projection.js");
    const refusal = describeProjectionRefusal(new PromptBundleTooManyFilesError("many", 5));
    expect(refusal.errorName).toBe("PromptBundleTooManyFilesError");
    expect(refusal.detail).toEqual({ kind: "too_many_files", skillKey: "many", limit: 5 });
  });

  // The two symlink refusals route through the same `name`-keyed branch chain. Getting
  // one wrong does not throw — it reports the wrong `kind` with undefined fields — so
  // each gets its own assertion rather than relying on the chain's shape.
  it("carries the escaping-symlink refusal structurally", async () => {
    const { PromptBundleSymlinkEscapesTreeError } = await import("./prompt-bundle-projection.js");
    const refusal = describeProjectionRefusal(
      new PromptBundleSymlinkEscapesTreeError({
        skillKey: "linky",
        linkPath: "docs/alias.md",
        resolvedTarget: "/elsewhere/secret.md",
        treeRoot: "/skills/linky",
      }),
    );
    expect(refusal.errorName).toBe("PromptBundleSymlinkEscapesTreeError");
    expect(refusal.detail).toEqual({
      kind: "symlink_escapes_tree",
      skillKey: "linky",
      linkPath: "docs/alias.md",
      resolvedTarget: "/elsewhere/secret.md",
      treeRoot: "/skills/linky",
    });
  });

  // The guard that implements the prior Important finding's fix. Without these, the
  // `if` could be deleted or a name moved back into the cached set and the suite would
  // stay green — a guard with no failing mutation, which is how the false caching claim
  // survived in the first place.
  it("does NOT remember a refusal whose verdict the sizing key cannot reproduce", async () => {
    const { PromptBundleSymlinkEscapesTreeError, PromptBundleSymlinkCycleError, PromptBundleTooManyDirsError } =
      await import("./prompt-bundle-projection.js");
    const cases = [
      new PromptBundleSymlinkEscapesTreeError({
        skillKey: "linky",
        linkPath: "a.md",
        resolvedTarget: "/elsewhere/a.md",
        treeRoot: "/skills/linky",
      }),
      new PromptBundleSymlinkCycleError({ skillKey: "loopy", linkPath: "self", resolvedTarget: "/skills/loopy" }),
      new PromptBundleTooManyDirsError("expando", 2000),
    ];
    for (const err of cases) {
      const key = `uncacheable-${err.name}`;
      rememberProjectionSizingUnlessUncacheable(key, describeProjectionRefusal(err));
      expect(peekProjectionSizing(key), `${err.name} must not be cached`).toBeUndefined();
    }
  });

  it("DOES remember the two refusals the sizing key can reproduce", async () => {
    // Positive control: without this, a guard that cached nothing at all would also
    // pass the test above, and the over-budget bundles this measurement exists to find
    // would silently go back to re-walking the skill farm on every run.
    const { PromptBundleOverBudgetError, PromptBundleTooManyFilesError } = await import(
      "./prompt-bundle-projection.js"
    );
    const overBudget = describeProjectionRefusal(
      new PromptBundleOverBudgetError({
        companyId: "co",
        runLabel: "run",
        totalValueBytes: 99,
        maxBytes: 10,
        fileCount: 1,
        bytesBySkillKey: { fat: 99 },
      }),
    );
    rememberProjectionSizingUnlessUncacheable("cacheable-over-budget", overBudget);
    expect(peekProjectionSizing("cacheable-over-budget")).toEqual(overBudget);

    const tooMany = describeProjectionRefusal(new PromptBundleTooManyFilesError("many", 5));
    rememberProjectionSizingUnlessUncacheable("cacheable-too-many-files", tooMany);
    expect(peekProjectionSizing("cacheable-too-many-files")).toEqual(tooMany);
  });

  it("remembers an ordinary sized outcome", async () => {
    const sized = { outcome: "sized" as const, totalValueBytes: 10, fileCount: 1, binaryFileCount: 0,
      resolvedSymlinkCount: 0, danglingSymlinkCount: 0, skippedNonRegularCount: 0, bytesBySkillKey: {},
      escalationThresholdCrossed: false };
    rememberProjectionSizingUnlessUncacheable("cacheable-sized", sized);
    expect(peekProjectionSizing("cacheable-sized")).toEqual(sized);
  });

  it("carries the too-many-dirs refusal structurally", async () => {
    const { PromptBundleTooManyDirsError } = await import("./prompt-bundle-projection.js");
    const refusal = describeProjectionRefusal(new PromptBundleTooManyDirsError("expando", 2000));
    expect(refusal.errorName).toBe("PromptBundleTooManyDirsError");
    expect(refusal.detail).toEqual({ kind: "too_many_dirs", skillKey: "expando", limit: 2000 });
  });

  it("carries the symlink-cycle refusal structurally", async () => {
    const { PromptBundleSymlinkCycleError } = await import("./prompt-bundle-projection.js");
    const refusal = describeProjectionRefusal(
      new PromptBundleSymlinkCycleError({
        skillKey: "loopy",
        linkPath: "self",
        resolvedTarget: "/skills/loopy",
      }),
    );
    expect(refusal.errorName).toBe("PromptBundleSymlinkCycleError");
    expect(refusal.detail).toEqual({
      kind: "symlink_cycle",
      skillKey: "loopy",
      linkPath: "self",
      resolvedTarget: "/skills/loopy",
    });
  });
});

describe("execute: instructions path directive (PEN-5183, invariant 6)", () => {
  // Source-level, in the same idiom and for the same reason as the PEN-5120 block
  // above: the directive is built inside `execute()`, before the Claude CLI is
  // spawned, and driving that by behaviour needs a live-pod harness. The property
  // that matters IS reachable by structure.

  it("NEGATIVE CONTROL: the shared-claim directive is unchanged, byte for byte", async () => {
    // Done-when #2. Today's fleet is entirely on the shared claim, so this string is
    // what every live run receives and it must not move.
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(
      /`\\nThe above agent instructions were loaded from \$\{instructionsFilePath\}\. ` \+\s*\n\s*`Resolve any relative file references from \$\{instructionsFileDir\}\. ` \+\s*\n\s*`This base directory is authoritative for sibling instruction files such as ` \+\s*\n\s*`\.\/HEARTBEAT\.md, \.\/SOUL\.md, and \.\/TOOLS\.md; do not resolve those from the parent agent directory\.`/,
    );
  });

  it("branches the directive on the claim, not on anything else", async () => {
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(/const pathDirective = serverHoldsDataClaim\s*\n?\s*\?/);
  });

  it("stops pointing at the server directory on a foreign claim", async () => {
    // The defect: the delivered bytes actively instructed the run to resolve siblings
    // from a path that is an empty mount in the pod. Worse than absent, because every
    // read ENOENTs while the Job still exits 0.
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(/That directory is NOT mounted in this pod/);
    expect(source).toMatch(/PROMPT_BUNDLE_INSTRUCTIONS_DIR\}\/" directory beside this file/);
  });

  it("evaluates the claim predicate once and reuses it", async () => {
    // A second derivation could disagree with the one that shaped delivery, and the
    // permissive direction of that disagreement is a directive naming an unreachable
    // directory on a run whose bundle went by Secret — i.e. the original defect.
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(/const serverHoldsDataClaim = serverHoldsJobDataClaim\(\{/);
    expect(source).toMatch(/promptBundleNeedsSecretDelivery = promptBundle !== null && !serverHoldsDataClaim;/);
    // Exactly one call site for the resolver in this file.
    expect(source.match(/serverHoldsJobDataClaim\(\{/g)?.length ?? 0).toBe(1);
  });

  it("hands the instructions root to the delivery projection only", async () => {
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(/instructionsRootPath,\s*\n\s*instructionsFilePath,/);
    // Falls back to the entry file's own directory, because `instructionsRootPath`
    // arrives from instance scope and an agent's own `adapterConfig` may be `{}`.
    expect(source).toMatch(/asString\(config\.instructionsRootPath, ""\)\.trim\(\) \|\|/);
  });
});

describe("execute: durable memory directive (PEN-2585)", () => {
  // The defect it closes is not a wrong path, it is a CONFIDENT one. The harness
  // system prompt calls `<sessionRoot>/.claude/projects/<cwd-slug>/memory/` a
  // "persistent file-based memory"; under `run` isolation that root is an emptyDir
  // and dies at teardown. Every check available inside the run passes anyway — the
  // write succeeds, the read confirms, the links resolve — so the only instrument
  // that sees the loss is a read in the NEXT run, which nothing asks for.
  //
  // These render the directive rather than regexing the source. The first revision
  // did the latter and shipped asserting ephemerality in every isolation mode: a
  // regex can see that a sentence exists, never that the run receiving it is the
  // run it is true of.

  const EPHEMERAL = { harnessSessionIsEphemeral: true };
  const PERSISTENT = { harnessSessionIsEphemeral: false };
  const HOME = "/paperclip/.paperclip/instances/default/companies/Penstock/agents/cto";

  it("names the durable root and asks for the cross-run check", () => {
    const text = buildMemoryDirective({ memoryHome: HOME, serverHoldsDataClaim: true, ...EPHEMERAL });
    expect(text).toContain(`${HOME}/memory/`);
    expect(text).toContain("survives this run");
    // The only instrument that can see this failure. Nothing inside a run can
    // distinguish "persisted" from "persisted until teardown."
    expect(text).toContain("confirm next run that what you wrote is still there");
  });

  it("refuses to name a durable root when the pod mounts none", () => {
    // The case that would reintroduce the bug by a new route: with no bundle on the
    // volume, AGENT_HOME falls back to the server-made workspace dir, which is ENOENT
    // in the pod. A directive that printed it would be the filed defect, re-filed.
    const text = buildMemoryDirective({ memoryHome: "", serverHoldsDataClaim: true, ...EPHEMERAL });
    expect(text).toContain("mounts no durable agent root");
    expect(text).toContain("do not record anything you need next run");
    expect(text).not.toContain("survives this run");
    expect(text).not.toMatch(/durable memory root in this pod is/);
  });

  it("tells a foreign-claim run its memory root is readable, unwritable and empty", () => {
    // `resolveScopedWritableMounts` emits the agent root READ-ONLY on a foreign claim
    // rather than dropping it, so the root exists and a write EROFSes — and it is a
    // fresh subvolume, so it is also empty. Both halves have to be said: "durable"
    // would be true of the directory and false of the write, and an unannounced empty
    // tree reads as "I have never recorded anything."
    const text = buildMemoryDirective({ memoryHome: HOME, serverHoldsDataClaim: false, ...EPHEMERAL });
    expect(text).toContain("READ-ONLY");
    expect(text).toContain("fails with EROFS");
    expect(text).toContain("EMPTY: nothing there does not mean you never recorded anything");
    // It must DENY durability, not merely omit the promise. An arm that only described
    // the mount would leave the run to infer the consequence, and the available
    // inference is "mounted, therefore durable" — which is the error.
    expect(text).toContain("There is no durable memory destination for this run");
    expect(text).not.toContain("survives this run");
  });

  it("contradicts the harness claim on every branch", () => {
    // Naming the durable root is only half the remedy. A run that is told two roots
    // and not told which claim is false has no way to choose, and the harness states
    // its own with more authority. So the rebuttal is on every arm, not prose a later
    // edit could drop from one of them.
    for (const serverHoldsDataClaim of [true, false]) {
      for (const memoryHome of [HOME, ""]) {
        for (const session of [EPHEMERAL, PERSISTENT]) {
          const text = buildMemoryDirective({ memoryHome, serverHoldsDataClaim, ...session });
          expect(text).toContain("The harness system prompt names a memory directory under");
        }
      }
    }
  });

  // The Ally review of #3537 caught this and it is the reason the suite above renders
  // instead of greps. `storage.session` is `"ephemeral"` only in `run` isolation; in
  // `shared` (whose own comment calls it "the common case"), config-isolated and
  // disabled modes `sessionRoot` is on the PVC. Asserting scratch there is this
  // issue's failure with the sign FLIPPED — and the flipped sign is the worse one,
  // because a run that obeys "do not record anything you need next run" and records
  // nothing is byte-identical to a run that had nothing to say. That arm leaves no
  // artifact, so nothing can ever audit it.
  describe("the scratch claim is gated on the session root actually being run-scoped", () => {
    it("asserts teardown only when the session storage is ephemeral", () => {
      const text = buildMemoryDirective({ memoryHome: HOME, serverHoldsDataClaim: true, ...EPHEMERAL });
      expect(text).toContain("pod-local scratch");
      expect(text).toContain("destroyed when this run ends");
      expect(text).toContain('distinguishes "persisted" from "persisted until teardown."');
    });

    it("never claims teardown on a persistent session root", () => {
      for (const serverHoldsDataClaim of [true, false]) {
        for (const memoryHome of [HOME, ""]) {
          const text = buildMemoryDirective({ memoryHome, serverHoldsDataClaim, ...PERSISTENT });
          expect(text).not.toContain("pod-local scratch");
          expect(text).not.toContain("destroyed when this run ends");
          expect(text).not.toContain("will not survive");
          expect(text).not.toContain("do not record anything you need next run");
          expect(text).toContain("NOT run-scoped in this pod");
        }
      }
    });

    it("still refuses to promise the harness tree on a persistent session root", () => {
      // The symmetric error, and the reason this arm says something rather than
      // nothing: a PVC-backed session root is not destroyed, but it is addressed by
      // session root and cwd, so the next run is not guaranteed to resolve it. The
      // run is owed that distinction, not a second confident claim in the other
      // direction.
      const text = buildMemoryDirective({ memoryHome: HOME, serverHoldsDataClaim: true, ...PERSISTENT });
      expect(text).toContain("not reliably readable next run");
      // ...and the canonical root is still the instruction.
      expect(text).toContain(`${HOME}/memory/`);
      expect(text).toContain("Write memory to the durable root above");
    });
  });

  it("is appended to the path directive, never instead of it", async () => {
    // The two answer different questions — where siblings resolve, and where memory
    // survives — and the second must not displace the first on either claim branch.
    // Structural by necessity: the composition happens inside `execute()`.
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(/instructionsContents = raw \+ pathDirective \+ memoryDirective;/);
    expect(source).not.toMatch(/instructionsContents = raw \+ memoryDirective/);
  });

  it("derives the root through the shared resolver, not a second spelling", async () => {
    // The invariant that makes the directive trustworthy: the path it names and the
    // path `buildEnvVars` exports as AGENT_HOME are the same function's output. Two
    // derivations could disagree, and both spellings look durable from inside the pod.
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(/memoryHome: resolveMountedAgentBundleHome\(config\),/);
    expect(source).toMatch(/^\s*resolveMountedAgentBundleHome,$/m);
    expect(source.match(/resolveMountedAgentBundleHome\(/g)?.length ?? 0).toBe(1);
  });

  it("reads the session storage off the resolved isolation, not off the path", async () => {
    // `sessionRoot` under `/runtime-cache/...` looks run-scoped and `.../k8s-isolation/...`
    // looks durable, but only `storage.session` is authoritative — `buildK8sRunIsolationDescriptor`
    // sets it from the isolation MODE, and `readDescriptorStorage` throws on anything
    // that is not one of the two literals, so there is no third value to default.
    const source = await readFile(new URL("./execute.ts", import.meta.url), "utf-8");
    expect(source).toMatch(/harnessSessionIsEphemeral: jobIsolation\.storage\.session === "ephemeral",/);
  });
});

describe("tailPodLogFile", () => {
  it("keeps a multibyte character that is split across two reads (BLO-66798)", async () => {
    const file = path.join(os.tmpdir(), `tail-split-${process.pid}-${Date.now()}.ndjson`);
    const euro = Buffer.from("€");
    await writeFile(file, Buffer.concat([Buffer.from("first\n"), euro.subarray(0, 1)]));
    const stopSignal = { stopped: false };
    const lines: string[] = [];
    try {
      const result = await tailPodLogFile(file, {
        stopSignal,
        onLog: async (_stream, chunk) => {
          lines.push(chunk);
          // The first read is done, holding only the first byte of the character.
          if (chunk === "first\n") {
            await fsPromises.appendFile(file, Buffer.concat([euro.subarray(1), Buffer.from("\n")]));
            stopSignal.stopped = true;
          }
        },
      });
      expect(lines).toEqual(["first\n", "€\n"]);
      expect(result).toBe("first\n€");
    } finally {
      await rm(file, { force: true });
    }
  });
});
