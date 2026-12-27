import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: vi.fn(),
}));

const { logActivity } = await import("../services/activity-log.js");
const { instanceSettingsService } = await import("../services/instance-settings.js");
const { logger } = await import("../middleware/logger.js");
const { runLifecycleHook } = await import("../services/lifecycle-hook.js");
const { runQuotaExhaustedHook, __resetQuotaExhaustedHookStateForTesting } = await import(
  "../services/quota-exhausted-hook.js"
);
const { executeProcessForTests, startRuntimeServicesForWorkspaceControl } = await import(
  "../services/workspace-runtime.js"
);

const input = {
  db: {} as unknown as Db,
  agentId: "a1",
  companyId: "c1",
  runId: "r1",
  adapterType: "test",
};

function configureHooks(command: string) {
  __resetQuotaExhaustedHookStateForTesting();
  vi.mocked(instanceSettingsService).mockReturnValue({
    getGeneral: vi.fn().mockResolvedValue({ preRunCmd: command, quotaExhaustedCmd: command }),
  } as any);
}

// "€" is e2 82 ac: write one byte, wait, then write the rest.
const splitEuro = "printf '\\342'; printf '\\342' >&2; sleep 0.2; printf '\\202\\254'; printf '\\202\\254' >&2";

// Shrinks only a hook's own timeout: 60s for the quota hook, 30s for preRun.
function shrinkHookTimeout(to: number, from = 60_000) {
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
    realSetTimeout(fn, ms === from ? to : ms)) as unknown as typeof setTimeout);
}

// Kills a process the test left behind on purpose; its pid is the hook's first output line.
function reap(stdout: string | undefined) {
  const pid = Number(stdout?.split("\n")[0]);
  if (pid > 0) process.kill(pid, "SIGKILL");
}

async function failedServiceStart(command: string, onLog?: (stream: string, chunk: string) => Promise<void>) {
  const cwd = os.tmpdir();
  const error = await startRuntimeServicesForWorkspaceControl({
    actor: { id: "a1", name: "Agent", companyId: "c1" },
    issue: null,
    workspace: {
      baseCwd: cwd,
      source: "project_primary",
      projectId: "p1",
      workspaceId: "w1",
      repoUrl: null,
      repoRef: "HEAD",
      strategy: "project_primary",
      cwd,
      branchName: null,
      worktreePath: null,
      warnings: [],
      created: false,
    },
    config: {
      workspaceRuntime: {
        services: [
          {
            name: "web",
            command,
            readiness: { type: "http", urlTemplate: "http://127.0.0.1:1", timeoutSec: 1, intervalMs: 100 },
          },
        ],
      },
    },
    adapterEnv: {},
    onLog,
  }).then(
    () => null,
    (err: Error) => err,
  );
  return error?.message ?? "";
}

describe.skipIf(process.platform === "win32")("service and hook output", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps a character split across chunks in command output", async () => {
    const result = await executeProcessForTests({ command: "sh", args: ["-c", splitEuro], cwd: os.tmpdir() });

    expect({ stdout: result.stdout, stderr: result.stderr }).toEqual({ stdout: "€", stderr: "€" });
  });

  it("keeps a character split across chunks in service logs and excerpts", async () => {
    const logs: string[] = [];
    const message = await failedServiceStart(splitEuro, async (stream, chunk) => {
      logs.push(`${stream}:${chunk}`);
    });

    expect(logs).toEqual(expect.arrayContaining(["stdout:[service:web] €", "stderr:[service:web] €"]));
    expect(message).toContain("| stderr: €");
  });

  it("does not start the service excerpt with half of a surrogate pair", async () => {
    // A 4-byte emoji then 4095 "a": the 4096 tail cap lands between the emoji's two UTF-16 halves.
    const message = await failedServiceStart("{ printf '\\360\\237\\230\\200'; head -c 4095 /dev/zero | tr '\\0' a; } >&2");

    expect(message.split("| stderr: ")[1]).toBe("a".repeat(4095));
  });

  it("does not start truncated command output inside a multibyte character", async () => {
    // "€abc" is 6 bytes: keeping the last 5 cuts into the "€".
    const result = await executeProcessForTests({
      command: "sh",
      args: ["-c", "printf '\\342\\202\\254abc'"],
      cwd: os.tmpdir(),
      maxStdoutBytes: 5,
    });

    expect(result.stdout).toBe("[output truncated to last 5 bytes; total 6 bytes]\nabc");
  });

  it("does not end an activity preview with half of a surrogate pair", async () => {
    // 1023 "a" then a 4-byte emoji: the 1024 cap lands between its two UTF-16 halves.
    const emit = "{ head -c 1023 /dev/zero | tr '\\0' a; printf '\\360\\237\\230\\200'; }";
    configureHooks(`${emit}; ${emit} >&2`);
    vi.mocked(logActivity).mockClear();

    await runLifecycleHook({ ...input, kind: "preRun" });
    await runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" });

    const details = vi.mocked(logActivity).mock.calls.map(([, entry]) => entry.details);
    expect(details).toHaveLength(2);
    for (const entry of details) {
      expect(entry?.stdoutPreview).toBe("a".repeat(1023));
      expect(entry?.stderrPreview).toBe("a".repeat(1023));
    }
  });

  it("kills the whole process group when the quota hook times out", async () => {
    shrinkHookTimeout(200);
    // The backgrounded sleep inherits the pipes, so `close` waits for it unless it is killed too.
    configureHooks("sleep 4 & wait");

    const { result } = await runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" });

    expect(result?.timedOut).toBe(true);
    expect(result?.durationMs).toBeLessThan(3000);
  });

  it("leaves a helper running when the hook shell has already exited at the timeout", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "quota-hook-"));
    const marker = path.join(dir, "helper-survived");
    const exitListeners = process.listeners("exit");
    shrinkHookTimeout(500);
    // The late write proves the helper kept its pipes.
    configureHooks(`{ sleep 2; echo late && : > '${marker}'; } &`);

    const { result } = await runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" });

    expect(result).toMatchObject({ ok: true, timedOut: false, exitCode: 0 });
    expect(result?.durationMs).toBeLessThan(1500);
    expect(process.listeners("exit")).toEqual(exitListeners);
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 4000 });
    await rm(dir, { recursive: true, force: true });
  });

  // `setsid` is Linux-only.
  it.skipIf(process.platform !== "linux")("settles a timed-out quota hook whose descendant left the group", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "quota-hook-"));
    const pipeClosed = path.join(dir, "pipe-closed");
    shrinkHookTimeout(200);
    // The write fails only if the server dropped its end of the pipe.
    configureHooks(`setsid sh -c 'trap "" PIPE; sleep 2; echo late || : > "${pipeClosed}"' & wait`);

    const { result } = await runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" });

    expect(result).toMatchObject({ ok: false, timedOut: true });
    expect(result?.durationMs).toBeLessThan(1500);
    await vi.waitFor(() => expect(existsSync(pipeClosed)).toBe(true), { timeout: 4000 });
    await rm(dir, { recursive: true, force: true });
  });

  it.each([
    ["quota", 60_000, () => runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" })],
    ["lifecycle", 30_000, () => runLifecycleHook({ ...input, kind: "preRun" })],
  ])("keeps %s hook output still unread when the timeout fires", async (_name, timeout, runHook) => {
    shrinkHookTimeout(200, timeout);
    configureHooks("echo before; sleep 4");

    const run = runHook();
    await new Promise((resolve) => setImmediate(resolve));
    // Stall the event loop across the deadline, so the timer runs before the pipe is read.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    const { result } = await run;

    expect(result).toMatchObject({ timedOut: true, stdout: "before\n" });
  });

  it.each([
    ["quota", 60_000, () => runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" })],
    ["lifecycle", 30_000, () => runLifecycleHook({ ...input, kind: "preRun" })],
  ])("does not time out a %s hook that exited while the event loop was stalled", async (_name, timeout, runHook) => {
    shrinkHookTimeout(200, timeout);
    configureHooks("echo done");

    const run = runHook();
    await new Promise((resolve) => setImmediate(resolve));
    // The shell exits during the stall, and the timer runs before Node sees the exit.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    const { result } = await run;

    expect(result).toMatchObject({ ok: true, timedOut: false, exitCode: 0, stdout: "done\n" });
  });

  it("leaves a helper running when the quota hook shell exited while the event loop was stalled", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "quota-hook-"));
    const marker = path.join(dir, "helper-survived");
    shrinkHookTimeout(200);
    configureHooks(`{ sleep 2; : > '${marker}'; } &`);

    const run = runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" });
    await new Promise((resolve) => setImmediate(resolve));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    const { result } = await run;

    expect(result).toMatchObject({ ok: true, timedOut: false, exitCode: 0 });
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 4000 });
    await rm(dir, { recursive: true, force: true });
  });

  it("does not time out a quota hook whose shell exits just before the kill", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const realSetImmediate = globalThis.setImmediate;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== 60_000) return realSetTimeout(fn, ms);
      return realSetTimeout(() => {
        // Stall between the poll phase and the kill check, so the shell exits unseen.
        const stalled = vi.spyOn(globalThis, "setImmediate").mockImplementationOnce(((check: () => void) =>
          realSetImmediate(() => {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
            check();
          })) as unknown as typeof setImmediate);
        fn();
        stalled.mockRestore();
      }, 200);
    }) as unknown as typeof setTimeout);
    configureHooks("sleep 0.5; echo done");

    const { result } = await runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" });

    expect(result).toMatchObject({ ok: true, timedOut: false, exitCode: 0, stdout: "done\n" });
  });

  // `setsid` is Linux-only.
  it.skipIf(process.platform !== "linux").each([
    ["quota", 60_000, () => runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" })],
    ["lifecycle", 30_000, () => runLifecycleHook({ ...input, kind: "preRun" })],
  ])("reads timed-out %s hook output still pending after the kill", async (_name, timeout, runHook) => {
    const realSetTimeout = globalThis.setTimeout;
    // Block across the escaped helper's write as the 500ms drain timer fires, so the pipe is not yet read.
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      realSetTimeout(() => {
        if (ms === 500) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
        fn();
      }, ms === timeout ? 200 : ms)) as unknown as typeof setTimeout);
    configureHooks("setsid sh -c 'sleep 1; echo late' & wait");

    const { result } = await runHook();

    expect(result).toMatchObject({ ok: false, timedOut: true, stdout: "late\n" });
  });

  it.each([
    ["quota", () => runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" })],
    ["lifecycle", () => runLifecycleHook({ ...input, kind: "preRun" })],
  ])("reads %s hook output still pending when the drain grace ends", async (_name, runHook) => {
    const realSetTimeout = globalThis.setTimeout;
    // Block across the helper's write as the 500ms drain timer fires, so the pipe is not yet read.
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, ms?: number) =>
      realSetTimeout(() => {
        if (ms === 500) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
        fn();
      }, ms)) as unknown as typeof setTimeout);
    configureHooks("{ sleep 1; echo late; } &");

    const { result } = await runHook();

    expect(result).toMatchObject({ ok: true, stdout: "late\n" });
  });

  it.each([
    ["quota", 60_000, () => runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" })],
    ["lifecycle", 30_000, () => runLifecycleHook({ ...input, kind: "preRun" })],
  ])("settles a %s hook when its shell exits, though a helper holds the pipes", async (_name, timeout, runHook) => {
    const exitListeners = process.listeners("exit");
    shrinkHookTimeout(3000, timeout);
    configureHooks("sleep 4 & echo $!");

    const { result } = await runHook();

    expect(result).toMatchObject({ ok: true, timedOut: false, exitCode: 0 });
    expect(result?.durationMs).toBeLessThan(2000);
    expect(process.listeners("exit")).toEqual(exitListeners);
    reap(result?.stdout);
  });

  // 200ms fires during the drain grace; 1000ms fires after the hook has settled.
  it.each([200, 1000])("reaps a lifecycle hook helper at a %dms timeout without failing the hook", async (to) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lifecycle-hook-"));
    const marker = path.join(dir, "helper-survived");
    shrinkHookTimeout(to, 30_000);
    configureHooks(`{ sleep 2; : > '${marker}'; } &`);
    const warn = vi.spyOn(logger, "warn");

    const { result } = await runLifecycleHook({ ...input, kind: "preRun" });
    await new Promise((resolve) => setTimeout(resolve, 2500));

    expect(result).toMatchObject({ ok: true, timedOut: false, exitCode: 0 });
    expect(existsSync(marker)).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "preRun", runId: "r1" }),
      "lifecycle hook background work killed at the timeout",
    );
    await rm(dir, { recursive: true, force: true });
  });

  it("settles a lifecycle hook whose shell the kill cannot end", async () => {
    // As in uninterruptible I/O: the signal is accepted and the shell lives on.
    const realKill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals) =>
      pid < 0 ? true : realKill(pid, signal)) as typeof process.kill);
    shrinkHookTimeout(200, 30_000);
    configureHooks("echo $$; exec sleep 4");

    const { result } = await runLifecycleHook({ ...input, kind: "preRun" });
    reap(result?.stdout);

    expect(result).toMatchObject({ ok: false, timedOut: true, exitCode: null });
    expect(result?.durationMs).toBeLessThan(2000);
  });

  it("kills a hung lifecycle hook when there is no process group to signal", async () => {
    // As on Windows: the group kill throws, and `child.kill` reaches only the shell.
    const realKill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals) => {
      if (pid < 0) throw new Error("kill ESRCH");
      return realKill(pid, signal);
    }) as typeof process.kill);
    shrinkHookTimeout(200, 30_000);
    configureHooks("sleep 4 & echo $!; wait");

    const { result } = await runLifecycleHook({ ...input, kind: "preRun" });
    reap(result?.stdout);

    // A null exit code means the shell was killed rather than left to finish.
    expect(result).toMatchObject({ ok: false, timedOut: true, exitCode: null });
    expect(result?.durationMs).toBeLessThan(3000);
  });

  it("sends SIGTERM to a running quota hook when the server process exits", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "quota-hook-"));
    const ready = path.join(dir, "ready");
    const cleanedUp = path.join(dir, "cleaned-up");
    const exitListeners = process.listeners("exit");
    // `exit 1`: `sleep` can die first, and a bare `wait` then returns 0.
    configureHooks(`trap ": > '${cleanedUp}'; exit 1" TERM; sleep 4 & : > '${ready}'; wait`);

    const run = runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" });
    // Call only the hook's listener: emitting `exit` would run the test runner's too.
    const onExit = await vi.waitFor(() => {
      const [added] = process.listeners("exit").filter((listener) => !exitListeners.includes(listener));
      expect(added).toBeDefined();
      expect(existsSync(ready)).toBe(true);
      return added!;
    });
    onExit(0);

    const { result } = await run;
    expect(result).toMatchObject({ ok: false, timedOut: false });
    expect(result?.durationMs).toBeLessThan(3000);
    expect(existsSync(cleanedUp)).toBe(true);
    expect(process.listeners("exit")).toEqual(exitListeners);
    await rm(dir, { recursive: true, force: true });
  });
});
