import { createServer } from "node:http";
import net from "node:net";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetToRemoteSpec,
  adapterExecutionTargetUsesPaperclipBridge,
  ensureAdapterExecutionTargetCommandResolvable,
  formatAdapterExecutionTimeoutErrorMessage,
  formatAdapterExecutionTimeoutStartLogLine,
  resolveAdapterExecutionTargetTimeout,
  resolveAdapterExecutionTargetTimeoutSec,
  runAdapterExecutionTargetProcess,
  runAdapterExecutionTargetShellCommand,
  startAdapterExecutionTargetProcessSessionBridge,
  startAdapterExecutionTargetPaperclipBridge,
  type AdapterSandboxExecutionTarget,
} from "./execution-target.js";
import { createSandboxRunLogTailFactory } from "./sandbox-run-log-stream.js";
import { runChildProcess } from "./server-utils.js";
import { shellQuote } from "./ssh.js";

const execFileAsync = promisify(execFile);

describe("sandbox adapter execution targets", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  function createLocalSandboxRunner() {
    let counter = 0;
    return {
      execute: async (input: {
        command: string;
        args?: string[];
        cwd?: string;
        env?: Record<string, string>;
        stdin?: string;
        timeoutMs?: number;
        onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
        onSpawn?: (meta: { pid: number; startedAt: string }) => Promise<void>;
      }) => {
        counter += 1;
        const command = input.command === "bash" ? "/bin/bash" : input.command;
        return runChildProcess(`sandbox-run-${counter}`, command, input.args ?? [], {
          cwd: input.cwd ?? process.cwd(),
          env: input.env ?? {},
          stdin: input.stdin,
          timeoutSec: Math.max(1, Math.ceil((input.timeoutMs ?? 30_000) / 1000)),
          graceSec: 5,
          onLog: input.onLog ?? (async () => {}),
          onSpawn: input.onSpawn
            ? async (meta) => input.onSpawn?.({ pid: meta.pid, startedAt: meta.startedAt })
            : undefined,
        });
      },
    };
  }

  function createStdinWriteReorderingSandboxRunner() {
    const runner = createLocalSandboxRunner();
    let resolveSecondFinalize!: () => void;
    const secondFinalizeCompleted = new Promise<void>((resolve) => {
      resolveSecondFinalize = resolve;
    });

    return {
      execute: async (input: Parameters<typeof runner.execute>[0]) => {
        const script = input.args?.join("\n") ?? "";
        const isFinalize = script.includes("base64 -d <");
        const isFirstStdinFinalize = isFinalize && script.includes("/stdin/000000000001.json");
        const isSecondStdinFinalize = isFinalize && script.includes("/stdin/000000000002.json");

        if (isFirstStdinFinalize) {
          // If writes are launched concurrently, make the second file visible
          // for several poll intervals before the first. A serialized writer
          // reaches the fallback and then creates both files in order.
          await Promise.race([
            secondFinalizeCompleted.then(() => new Promise((resolve) => setTimeout(resolve, 150))),
            new Promise((resolve) => setTimeout(resolve, 300)),
          ]);
        }

        const result = await runner.execute(input);
        if (isSecondStdinFinalize) resolveSecondFinalize();
        return result;
      },
    };
  }

  async function readRuntimeTextFiles(rootDir: string): Promise<string[]> {
    const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
    const contents: string[] = [];
    for (const entry of entries) {
      const entryPath = path.join(rootDir, entry.name);
      if (entry.isDirectory()) {
        contents.push(...await readRuntimeTextFiles(entryPath));
      } else if (entry.isFile()) {
        contents.push(await readFile(entryPath, "utf8").catch(() => ""));
      }
    }
    return contents;
  }

  function encodeTailTick(stdout: Buffer, stderr: Buffer): string {
    return [
      "__PAPERCLIP_RUN_LOG_STDOUT__",
      stdout.toString("base64"),
      "__PAPERCLIP_RUN_LOG_STDERR__",
      stderr.toString("base64"),
      "__PAPERCLIP_RUN_LOG_END__",
      "",
    ].join("\n");
  }

  async function waitForCondition(predicate: () => boolean, message: string, timeoutMs = 1000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(message);
  }

  async function runProxyWithInput(
    command: string,
    input: string,
    // A loaded runner can stall for 10s mid-delivery, so 5s is too tight.
    timeoutMs = 15_000,
  ): Promise<{ stdout: string; stderr: string; code: number | null }> {
    const child = spawn(command, [], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(input);
    const code = await new Promise<number | null>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        // Shows how far the proxy got; it cannot tell a late exit from a child that never exited.
        reject(new Error(`Timed out waiting for process session proxy. ${JSON.stringify({ stdout, stderr })}`));
      }, timeoutMs);
      child.on("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      // `exit` can fire before the stdout/stderr pipes flush on a contended
      // runner. `close` waits for both the process and its stdio handles.
      child.on("close", (exitCode) => {
        clearTimeout(timeout);
        resolve(exitCode);
      });
    });
    return { stdout, stderr, code };
  }

  function combinedStream(
    events: Array<{ stream: "stdout" | "stderr"; chunk: string }>,
    stream: "stdout" | "stderr",
  ): string {
    return events.filter((event) => event.stream === stream).map((event) => event.chunk).join("");
  }

  it("executes through the provider-neutral runner without a remote spec", async () => {
    const runner = {
      execute: vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "ok\n",
        stderr: "",
        pid: null,
        startedAt: new Date().toISOString(),
      })),
    };
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "acme-sandbox",
      environmentId: "env-1",
      leaseId: "lease-1",
      remoteCwd: "/workspace",
      timeoutMs: 30_000,
      runner,
    };

    expect(adapterExecutionTargetToRemoteSpec(target)).toBeNull();

    const result = await runAdapterExecutionTargetProcess("run-1", target, "agent-cli", ["--json"], {
      cwd: "/local/workspace",
      env: { TOKEN: "token" },
      stdin: "prompt",
      timeoutSec: 5,
      graceSec: 1,
      onLog: async () => {},
    });

    expect(result.stdout).toBe("ok\n");
    expect(runner.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: "agent-cli",
      args: ["--json"],
      cwd: "/workspace",
      env: { TOKEN: "token" },
      stdin: "prompt",
      timeoutMs: 5000,
    }));
    expect(adapterExecutionTargetSessionIdentity(target)).toEqual({
      transport: "sandbox",
      providerKey: "acme-sandbox",
      environmentId: "env-1",
      leaseId: "lease-1",
      remoteCwd: "/workspace",
    });
  });

  it("bridges bidirectional sandbox process sessions through a local ACPX-spawnable proxy", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-"));
    cleanupDirs.push(rootDir);
    const childPath = path.join(rootDir, "fake-acp-child.mjs");
    await writeFile(
      childPath,
      [
        "process.stdin.on('data', (chunk) => {",
        "  process.stdout.write('out:' + chunk.toString());",
        "  process.stderr.write('err:' + chunk.toString());",
        "});",
      ].join("\n"),
      "utf8",
    );
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "local-test",
      remoteCwd: rootDir,
      timeoutMs: 30_000,
      runner: createStdinWriteReorderingSandboxRunner(),
    };

    const bridge = await startAdapterExecutionTargetProcessSessionBridge({
      runId: "run-process-session",
      target,
      runtimeRootDir: path.posix.join(rootDir, ".paperclip-runtime", "acpx"),
      adapterKey: "acpx",
      command: process.execPath,
      args: [childPath],
      cwd: rootDir,
      env: {},
      timeoutSec: 15,
      onLog: async () => {},
    });
    expect(bridge).not.toBeNull();

    try {
      const result = await runProxyWithInput(bridge!.agentCommand, "hello\n");
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("out:hello\n");
      expect(result.stderr).toBe("err:hello\n");
    } finally {
      await bridge?.stop();
    }
  });

  it("buffers sandbox process session output until the local proxy connects", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-buffer-"));
    cleanupDirs.push(rootDir);
    const childPath = path.join(rootDir, "fast-acp-child.mjs");
    await writeFile(
      childPath,
      [
        "process.stdout.write('early-out\\n');",
        "process.stderr.write('early-err\\n');",
        "setTimeout(() => process.exit(0), 20);",
      ].join("\n"),
      "utf8",
    );
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "local-test",
      remoteCwd: rootDir,
      timeoutMs: 30_000,
      runner: createLocalSandboxRunner(),
    };

    const bridge = await startAdapterExecutionTargetProcessSessionBridge({
      runId: "run-process-session-buffer",
      target,
      runtimeRootDir: path.posix.join(rootDir, ".paperclip-runtime", "acpx"),
      adapterKey: "acpx",
      command: process.execPath,
      args: [childPath],
      cwd: rootDir,
      env: {},
      timeoutSec: 5,
      onLog: async () => {},
    });
    expect(bridge).not.toBeNull();

    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const result = await runProxyWithInput(bridge!.agentCommand, "");
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("early-out\n");
      expect(result.stderr).toBe("early-err\n");
    } finally {
      await bridge?.stop();
    }
  });

  it("delivers full output when the sandbox child exits immediately after writing", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-fast-exit-"));
    cleanupDirs.push(rootDir);
    const childPath = path.join(rootDir, "instant-exit-acp-child.mjs");
    await writeFile(
      childPath,
      [
        "process.stdout.write('final-out\\n');",
        "process.stderr.write('final-err\\n');",
      ].join("\n"),
      "utf8",
    );
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "local-test",
      remoteCwd: rootDir,
      timeoutMs: 30_000,
      runner: createLocalSandboxRunner(),
    };

    const bridge = await startAdapterExecutionTargetProcessSessionBridge({
      runId: "run-process-session-fast-exit",
      target,
      runtimeRootDir: path.posix.join(rootDir, ".paperclip-runtime", "acpx"),
      adapterKey: "acpx",
      command: process.execPath,
      args: [childPath],
      cwd: rootDir,
      env: {},
      timeoutSec: 5,
      onLog: async () => {},
    });
    expect(bridge).not.toBeNull();

    try {
      const result = await runProxyWithInput(bridge!.agentCommand, "");
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("final-out\n");
      expect(result.stderr).toBe("final-err\n");
    } finally {
      await bridge?.stop();
    }
  });

  it("stop() ends the sandbox process before it removes the session directory", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-stop-"));
    cleanupDirs.push(rootDir);
    const childPath = path.join(rootDir, "stubborn-acp-child.mjs");
    const pidPath = path.join(rootDir, "child.pid");
    await writeFile(
      childPath,
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "process.on('SIGTERM', () => {});",
        "const tool = spawn(process.execPath, ['-e', \"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"], { stdio: 'ignore' });",
        `writeFileSync(${JSON.stringify(pidPath)}, process.pid + " " + tool.pid);`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "local-test",
      remoteCwd: rootDir,
      timeoutMs: 30_000,
      runner: createLocalSandboxRunner(),
    };

    const bridge = await startAdapterExecutionTargetProcessSessionBridge({
      runId: "run-process-session-stop",
      target,
      runtimeRootDir: path.posix.join(rootDir, ".paperclip-runtime", "acpx"),
      adapterKey: "acpx",
      command: process.execPath,
      args: [childPath],
      cwd: rootDir,
      env: {},
      timeoutSec: 15,
      onLog: async () => {},
    });

    let pids: number[] = [];
    try {
      await vi.waitFor(async () => {
        pids = (await readFile(pidPath, "utf8")).split(" ").map(Number);
        expect(pids).toHaveLength(2);
      }, { timeout: 10_000 });
      await bridge!.stop();
      for (const pid of pids) {
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
      }
    } finally {
      for (const pid of pids) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  }, 30_000);

  async function startEofBridge(input: {
    rootDir: string;
    runner?: AdapterSandboxExecutionTarget["runner"];
    timeoutSec?: number;
    onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
    agentLines?: string[];
    command?: string;
  }) {
    const childPath = path.join(input.rootDir, "eof-acp-child.mjs");
    const savedPath = path.join(input.rootDir, "saved");
    await writeFile(
      childPath,
      (input.agentLines ?? [
        "import { writeFileSync } from 'node:fs';",
        `process.stdin.on('end', () => setTimeout(() => writeFileSync(${JSON.stringify(savedPath)}, 'ok'), 1500));`,
        "process.stdin.resume();",
      ]).join("\n"),
      "utf8",
    );
    const runtimeRootDir = path.posix.join(input.rootDir, ".paperclip-runtime", "acpx");
    const start = () => startAdapterExecutionTargetProcessSessionBridge({
      runId: "run-process-session-eof",
      target: {
        kind: "remote",
        transport: "sandbox",
        providerKey: "local-test",
        remoteCwd: input.rootDir,
        timeoutMs: 30_000,
        runner: input.runner ?? createLocalSandboxRunner(),
      },
      runtimeRootDir,
      adapterKey: "acpx",
      command: input.command ?? process.execPath,
      args: [childPath],
      cwd: input.rootDir,
      env: {},
      timeoutSec: input.timeoutSec ?? 15,
      // Printed so a failed session count in CI shows why the directory survived.
      onLog: input.onLog ?? (async (stream, chunk) => {
        if (stream === "stderr") console.warn(chunk);
      }),
    });
    const sessions = async () =>
      (await readdir(path.join(runtimeRootDir, "process-sessions"), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory());
    return { start, sessions, savedPath };
  }

  it("stop() lets the agent finish after stdin EOF before it removes the session", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-eof-"));
    cleanupDirs.push(rootDir);
    const { start, sessions, savedPath } = await startEofBridge({ rootDir });

    await (await start())!.stop();

    await expect(readFile(savedPath, "utf8")).resolves.toBe("ok");
    await expect(sessions()).resolves.toHaveLength(0);
  }, 30_000);

  it("stop() removes the session when the wrapper is reaped during its last liveness check", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-reap-"));
    cleanupDirs.push(rootDir);
    const local = createLocalSandboxRunner();
    // The exit check asks three times: two see a zombie, and the wrapper is
    // reaped during the third. The first also waits for the real wrapper to end.
    const reapDuringThirdCheck = [
      "grep() {",
      "  n=$((${n:-0} + 1))",
      "  [ \"$n\" = 1 ] && while command kill -0 \"$pid\" 2>/dev/null && ! command grep -qs \"$2\" \"$3\"; do sleep 0.05; done",
      "  [ \"$n\" -lt 3 ] && return 0",
      "  reaped=1; return 2",
      "}",
      "kill() { [ \"$reaped\" != 1 ]; }",
    ].join("\n");
    const { start, sessions } = await startEofBridge({
      rootDir,
      runner: {
        execute: (request) => local.execute({
          ...request,
          args: request.args?.map((arg) => arg.includes("kill -0") ? `${reapDuringThirdCheck}\n${arg}` : arg),
        }),
      },
    });

    await (await start())!.stop();

    await expect(sessions()).resolves.toHaveLength(0);
  }, 30_000);

  it("keeps the session directory and its stdinEnd when the exit check fails", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-nokill-"));
    cleanupDirs.push(rootDir);
    const local = createLocalSandboxRunner();
    let exitCheckTimeoutMs: number | undefined;
    const logs: string[] = [];
    const { start, sessions, savedPath } = await startEofBridge({
      rootDir,
      timeoutSec: 10,
      runner: {
        execute: (request) => {
          if (!request.args?.some((arg) => arg.includes("kill -0"))) return local.execute(request);
          exitCheckTimeoutMs = request.timeoutMs;
          return Promise.reject(new Error("exec unavailable"));
        },
      },
      // The "did not confirm exit" log failing must not fail stop().
      onLog: async (_stream, chunk) => {
        logs.push(chunk);
        if (chunk.includes("did not confirm exit")) throw new Error("run log unavailable");
      },
    });

    const bridge = await start();
    await bridge!.stop();

    expect(exitCheckTimeoutMs).toBe(15_000);
    expect(logs.join("")).toContain("did not confirm exit (exec unavailable)");
    await expect(readFile(bridge!.agentCommand, "utf8")).rejects.toThrow("ENOENT");
    await expect(sessions()).resolves.toHaveLength(1);
    await vi.waitFor(async () => expect(await readFile(savedPath, "utf8")).toBe("ok"), { timeout: 10_000 });
  }, 30_000);

  it.skipIf(process.platform !== "linux")("says what the exit check saw when it keeps the session directory", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-alive-"));
    cleanupDirs.push(rootDir);
    const local = createLocalSandboxRunner();
    const logs: string[] = [];
    const { start, sessions } = await startEofBridge({
      rootDir,
      agentLines: ["setInterval(() => {}, 1000);"],
      // kill succeeds without signalling, so the wrapper is still alive at the end of the check.
      runner: {
        execute: (request) => local.execute({
          ...request,
          args: request.args?.map((arg) => arg.includes("kill -0") ? `kill() { :; }; sleep() { :; }\n${arg}` : arg),
        }),
      },
      onLog: async (_stream, chunk) => void logs.push(chunk),
    });

    await (await start())!.stop();

    const [session] = await sessions();
    process.kill(Number(await readFile(path.join(session!.parentPath, session!.name, "pid"), "utf8")), "SIGTERM");
    expect(logs.join("")).toMatch(/did not confirm exit \(exit code 1: State:[\s\S]*SigCgt:[\s\S]*children: \d/);
  }, 30_000);

  it("stops the sandbox process when bridge startup fails after launching it", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-startfail-"));
    cleanupDirs.push(rootDir);
    const { start, sessions } = await startEofBridge({ rootDir });
    const listen = vi.spyOn(net.Server.prototype, "listen").mockImplementationOnce(() => {
      throw new Error("no port");
    });

    try {
      await expect(start()).rejects.toThrow("no port");
    } finally {
      listen.mockRestore();
    }
    // Removed only after the wrapper is confirmed gone.
    await expect(sessions()).resolves.toHaveLength(0);
  }, 30_000);

  async function expectProcessGone(pidPath: string) {
    let pid = 0;
    await vi.waitFor(async () => {
      pid = Number(await readFile(pidPath, "utf8"));
      expect(pid).toBeGreaterThan(0);
    }, { timeout: 5_000 });
    try {
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }

  it("stops the sandbox process when the launch exec rejects after starting it", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-launchfail-"));
    cleanupDirs.push(rootDir);
    const pidPath = path.join(rootDir, "child.pid");
    const local = createLocalSandboxRunner();
    let launched = false;
    const cleanupTimeouts: Array<number | undefined> = [];
    const { start, sessions } = await startEofBridge({
      rootDir,
      timeoutSec: 14_400,
      // Ignores stdin EOF, so only a signal to its group ends it.
      agentLines: [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ],
      runner: {
        execute: async (request) => {
          if (launched) cleanupTimeouts.push(request.timeoutMs);
          const result = await local.execute(request);
          if (request.args?.some((arg) => arg.includes("nohup node"))) {
            launched = true;
            throw new Error("launch exec timed out");
          }
          return result;
        },
      },
    });

    await expect(start()).rejects.toThrow("launch exec timed out");

    await expectProcessGone(pidPath);
    await expect(sessions()).resolves.toHaveLength(0);
    // Each cleanup exec is bounded on its own, not by the 4h run timeout.
    expect(cleanupTimeouts.length).toBeGreaterThan(0);
    expect(cleanupTimeouts.filter((value) => value !== 60_000)).toEqual([]);
  }, 30_000);

  it("kills the wrapper when the launch cannot record its pid", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-nopid-"));
    cleanupDirs.push(rootDir);
    const local = createLocalSandboxRunner();
    const { start } = await startEofBridge({
      rootDir,
      // Ignores stdin EOF, so a wrapper left running keeps it up.
      agentLines: ["setInterval(() => {}, 1000);"],
      runner: {
        execute: async (request) => {
          const script = request.args?.find((arg) => arg.includes("nohup node"));
          const pidFile = script?.match(/> '([^']+\/pid)'/)?.[1];
          // A directory in the pid file's place makes the redirect fail.
          if (pidFile) await mkdir(pidFile);
          return local.execute(request);
        },
      },
    });
    // Matches the wrapper (script path) and the agent (its argument).
    const running = () =>
      execFileAsync("pgrep", ["-f", rootDir]).then(
        ({ stdout }) => stdout.trim().split("\n").map(Number),
        (error: { code?: unknown }) => {
          if (error.code === 1) return []; // pgrep: no match
          throw error;
        },
      );

    try {
      await expect(start()).rejects.toThrow("Failed to start");
      await vi.waitFor(async () => expect(await running()).toEqual([]), { timeout: 5_000 });
    } finally {
      for (const pid of await running()) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  }, 30_000);

  it("ends the agent when an event cannot be written", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-eventfail-"));
    cleanupDirs.push(rootDir);
    const pidPath = path.join(rootDir, "child.pid");
    const { start, sessions } = await startEofBridge({
      rootDir,
      // Survives a closed stdout, so only a signal to its group ends it.
      agentLines: [
        "import { writeFileSync } from 'node:fs';",
        "process.stdout.on('error', () => {});",
        `writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`,
        "setInterval(() => process.stdout.write('x'), 100);",
      ],
    });

    const bridge = await start();
    try {
      await vi.waitFor(() => readFile(pidPath, "utf8"), { timeout: 10_000 });
      const [session] = await sessions();
      const eventsDir = path.join(session!.parentPath, session!.name, "events");
      await vi.waitFor(async () => {
        await rm(eventsDir, { recursive: true, force: true });
        await writeFile(eventsDir, "", { flag: "wx" });
      });

      await expectProcessGone(pidPath);
    } finally {
      await bridge!.stop();
    }
  }, 30_000);

  it("says why it killed the agent when one event is lost", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-eventlost-"));
    cleanupDirs.push(rootDir);
    const local = createLocalSandboxRunner();
    const { start } = await startEofBridge({
      rootDir,
      agentLines: ["process.stdout.write('x');", "setInterval(() => {}, 1000);"],
      runner: {
        execute: async (request) => {
          const script = request.args?.find((arg) => arg.includes("nohup node"));
          const eventsDir = script?.match(/'([^']+\/events)'/)?.[1];
          // A directory in the first event's temp file path fails that write only.
          if (eventsDir) await mkdir(path.join(eventsDir, "000000000001.json.tmp"), { recursive: true });
          return local.execute(request);
        },
      },
    });

    const bridge = await start();
    const proxy = spawn(bridge!.agentCommand, [], { stdio: ["pipe", "ignore", "pipe"] });
    try {
      let stderr = "";
      proxy.stderr!.on("data", (chunk) => { stderr += String(chunk); });
      // The proxy stays up while its stdin is open.
      proxy.stdin!.end();
      const code = await new Promise((resolve) => proxy.once("close", resolve));
      expect(stderr).toContain("Event write failed, agent killed");
      expect(code).toBe(1);
    } finally {
      proxy.kill("SIGKILL");
      await bridge!.stop();
    }
  }, 30_000);

  // stdin stays open, as an ACP client holds it, so only the bridge can end the proxy.
  async function runProxyWithOpenStdin(command: string) {
    const proxy = spawn(command, [], { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    proxy.stderr!.on("data", (chunk) => (stderr += chunk));
    const timeout = setTimeout(() => proxy.kill("SIGKILL"), 15_000);
    const code = await new Promise((resolve) => proxy.once("close", resolve));
    clearTimeout(timeout);
    return { code, stderr };
  }

  // Runs `block` on the events directory before the wrapper starts.
  function eventsDirRunner(block: (eventsDir: string) => Promise<unknown>): AdapterSandboxExecutionTarget["runner"] {
    const local = createLocalSandboxRunner();
    return {
      execute: async (request) => {
        const script = request.args?.find((arg) => arg.includes("nohup node"));
        const eventsDir = script?.match(/'([^']+\/events)'/)?.[1];
        if (eventsDir) {
          await mkdir(eventsDir, { recursive: true });
          await block(eventsDir);
        }
        return local.execute(request);
      },
    };
  }

  it("delivers no output after a lost event, and says why ahead of a waiting exit", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-eventhole-"));
    cleanupDirs.push(rootDir);
    const pidPath = path.join(rootDir, "child.pid");
    let firstTmp = "";
    const { start } = await startEofBridge({
      rootDir,
      agentLines: [
        "import { writeFileSync, writeSync } from 'node:fs';",
        "writeSync(1, 'lost-out');",
        "writeSync(2, 'late-err');",
        `writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`,
      ],
      // The first write blocks on the FIFO until it is read; renaming it over a directory then fails.
      runner: eventsDirRunner(async (eventsDir) => {
        const first = path.join(eventsDir, "000000000001.json");
        firstTmp = `${first}.tmp`;
        await mkdir(first);
        await execFileAsync("mkfifo", [firstTmp]);
      }),
    });

    const bridge = await start();
    try {
      await expectProcessGone(pidPath);
      // Lets the wrapper queue the exit behind the blocked write.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await readFile(firstTmp);
      const result = await runProxyWithInput(bridge!.agentCommand, "");
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Event write failed, agent killed");
      expect(result.stderr).not.toContain("late-err");
      expect(result.code).toBe(1);
    } finally {
      await bridge!.stop();
    }
  }, 30_000);

  it("reports the agent's own exit code when only the first exit write fails", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-exitretry-"));
    cleanupDirs.push(rootDir);
    const { start } = await startEofBridge({
      rootDir,
      // Writes nothing, so the exit is the first event.
      agentLines: ["process.exitCode = 0;"],
      runner: eventsDirRunner((eventsDir) => mkdir(path.join(eventsDir, "000000000001.json.tmp"))),
    });

    const bridge = await start();
    try {
      const result = await runProxyWithOpenStdin(bridge!.agentCommand);
      expect(result.stderr).toContain("Exit event write failed");
      expect(result.code).toBe(0);
    } finally {
      await bridge!.stop();
    }
  }, 30_000);

  it("keeps the real cause when the first error write fails", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-errorretry-"));
    cleanupDirs.push(rootDir);
    const command = path.join(rootDir, "missing-agent");
    const { start } = await startEofBridge({
      rootDir,
      command,
      // The spawn failure is the first event.
      runner: eventsDirRunner((eventsDir) => mkdir(path.join(eventsDir, "000000000001.json.tmp"))),
    });

    const bridge = await start();
    try {
      const result = await runProxyWithOpenStdin(bridge!.agentCommand);
      expect(result.stderr).toContain(`spawn ${command} ENOENT`);
      expect(result.code).toBe(1);
    } finally {
      await bridge!.stop();
    }
  }, 30_000);

  it("ends the session with an error when no event can be written", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-allfail-"));
    cleanupDirs.push(rootDir);
    const holderPath = path.join(rootDir, "holder.pid");
    const { start } = await startEofBridge({
      rootDir,
      // The detached grandchild keeps the agent's stdout open after the agent is killed.
      agentLines: [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "const holder = spawn('sleep', ['60'], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] });",
        `writeFileSync(${JSON.stringify(holderPath)}, String(holder.pid));`,
        "process.stdout.write('x');",
        "setInterval(() => {}, 1000);",
      ],
      runner: eventsDirRunner(async (eventsDir) => {
        for (let seq = 1; seq <= 20; seq += 1) {
          await mkdir(path.join(eventsDir, `${String(seq).padStart(12, "0")}.json.tmp`));
        }
      }),
    });

    const bridge = await start();
    try {
      const result = await runProxyWithOpenStdin(bridge!.agentCommand);
      expect(result.stderr).toContain("can no longer report the agent's exit");
      expect(result.code).toBe(1);
    } finally {
      await bridge!.stop();
      const holder = Number(await readFile(holderPath, "utf8").catch(() => ""));
      if (holder > 0) {
        try { process.kill(holder, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  }, 30_000);

  it("ends the session with an error when the events directory is gone", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-nodir-"));
    cleanupDirs.push(rootDir);
    const pidPath = path.join(rootDir, "child.pid");
    // A silent agent, so the wrapper never tries a write and stays up.
    const { start, sessions } = await startEofBridge({
      rootDir,
      agentLines: [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`,
        "process.stdin.resume();",
      ],
    });

    const bridge = await start();
    try {
      // The wrapper creates the directory at startup, so remove it only once the agent runs.
      await vi.waitFor(() => readFile(pidPath, "utf8"), { timeout: 10_000 });
      const [session] = await sessions();
      await rm(path.join(session!.parentPath, session!.name, "events"), { recursive: true });
      const result = await runProxyWithOpenStdin(bridge!.agentCommand);
      expect(result.stderr).toContain("can no longer report the agent's exit");
      expect(result.code).toBe(1);
    } finally {
      await bridge!.stop();
    }
  }, 30_000);

  it("survives an agent that closes stdin with input still queued", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-epipe-"));
    cleanupDirs.push(rootDir);
    const pidPath = path.join(rootDir, "child.pid");
    const { start } = await startEofBridge({
      rootDir,
      agentLines: [
        "import { closeSync, writeFileSync } from 'node:fs';",
        "closeSync(0);",
        `writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ],
    });

    const bridge = await start();
    const proxy = spawn(bridge!.agentCommand, [], { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    proxy.stderr!.on("data", (chunk) => (stderr += chunk));
    try {
      await vi.waitFor(() => readFile(pidPath, "utf8"), { timeout: 10_000 });
      proxy.stdin!.write("queued input\n");
      await vi.waitFor(() => expect(stderr).toContain("Agent stdin write failed"), { timeout: 10_000 });
      await bridge!.stop();

      // A wrapper that died of EPIPE reads as exited and leaves the agent running.
      await expectProcessGone(pidPath);
    } finally {
      proxy.kill("SIGKILL");
    }
  }, 30_000);

  it("delivers the poll error when the run log rejects", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-pollfail-"));
    cleanupDirs.push(rootDir);
    const local = createLocalSandboxRunner();
    const { start } = await startEofBridge({
      rootDir,
      runner: {
        execute: (request) =>
          request.args?.some((arg) => arg.includes("for file in"))
            ? Promise.reject(new Error("remote read failed"))
            : local.execute(request),
      },
      onLog: async (_stream, chunk) => {
        if (chunk.includes("poll failed")) throw new Error("run log unavailable");
      },
    });

    const bridge = await start();
    try {
      const result = await runProxyWithInput(bridge!.agentCommand, "");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("remote read failed");
    } finally {
      await bridge!.stop();
    }
  }, 30_000);

  it("ignores unauthenticated connections to the process session bridge", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-auth-"));
    cleanupDirs.push(rootDir);
    const childPath = path.join(rootDir, "guarded-acp-child.mjs");
    await writeFile(childPath, "process.stdout.write('guarded-out\\n');", "utf8");
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "local-test",
      remoteCwd: rootDir,
      timeoutMs: 30_000,
      runner: createLocalSandboxRunner(),
    };

    const bridge = await startAdapterExecutionTargetProcessSessionBridge({
      runId: "run-process-session-auth",
      target,
      runtimeRootDir: path.posix.join(rootDir, ".paperclip-runtime", "acpx"),
      adapterKey: "acpx",
      command: process.execPath,
      args: [childPath],
      cwd: rootDir,
      env: {},
      timeoutSec: 5,
      onLog: async () => {},
    });
    expect(bridge).not.toBeNull();

    let squatter: net.Socket | null = null;
    try {
      const proxySource = await readFile(bridge!.agentCommand, "utf8");
      const port = Number(/port: (\d+)/.exec(proxySource)?.[1] ?? Number.NaN);
      expect(Number.isFinite(port)).toBe(true);

      // An idle local connection must not claim the session or see buffered output.
      const squatterSocket = net.createConnection({ host: "127.0.0.1", port });
      squatter = squatterSocket;
      let squatterReceived = "";
      squatterSocket.setEncoding("utf8");
      squatterSocket.on("data", (chunk: string) => {
        squatterReceived += chunk;
      });
      squatterSocket.on("error", () => undefined);
      await new Promise<void>((resolve, reject) => {
        squatterSocket.once("connect", () => resolve());
        squatterSocket.once("error", reject);
      });

      // A peer presenting the wrong token is disconnected outright.
      const badPeer = net.createConnection({ host: "127.0.0.1", port });
      badPeer.on("error", () => undefined);
      const badPeerClosed = new Promise<void>((resolve) => badPeer.once("close", () => resolve()));
      badPeer.once("connect", () => badPeer.write(`${JSON.stringify({ token: "wrong-token", type: "stdinEnd" })}\n`));
      await badPeerClosed;

      // The authenticated proxy still attaches and receives the buffered output.
      const result = await runProxyWithInput(bridge!.agentCommand, "");
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("guarded-out\n");
      expect(squatterReceived).toBe("");
    } finally {
      squatter?.destroy();
      await bridge?.stop();
    }
  });

  it("streams sandbox process session output before the remote child exits", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-process-session-stream-"));
    cleanupDirs.push(rootDir);
    const childPath = path.join(rootDir, "streaming-acp-child.mjs");
    await writeFile(
      childPath,
      [
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => {",
        "  if (chunk.includes('ping')) {",
        "    process.stdout.write('delta:ping\\n');",
        "    process.stderr.write('trace:ping\\n');",
        "  }",
        "  if (chunk.includes('finish')) process.exit(0);",
        "});",
        "process.stdin.resume();",
      ].join("\n"),
      "utf8",
    );
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "local-test",
      remoteCwd: rootDir,
      timeoutMs: 30_000,
      runner: createLocalSandboxRunner(),
    };

    const bridge = await startAdapterExecutionTargetProcessSessionBridge({
      runId: "run-process-session-stream",
      target,
      runtimeRootDir: path.posix.join(rootDir, ".paperclip-runtime", "acpx"),
      adapterKey: "acpx",
      command: process.execPath,
      args: [childPath],
      cwd: rootDir,
      env: {},
      timeoutSec: 5,
      onLog: async () => {},
    });
    expect(bridge).not.toBeNull();

    const child = spawn(bridge!.agentCommand, [], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let exited = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const exitPromise = new Promise<number | null>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Timed out waiting for streaming process session proxy."));
      }, 20_000);
      child.on("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.on("exit", (exitCode) => {
        exited = true;
        clearTimeout(timeout);
        resolve(exitCode);
      });
    });

    try {
      child.stdin.write("ping\n");
      await waitForCondition(
        () => stdout.includes("delta:ping\n") && stderr.includes("trace:ping\n"),
        "Timed out waiting for live process session output.",
        15_000,
      );
      expect(exited).toBe(false);

      child.stdin.end("finish\n");
      await expect(exitPromise).resolves.toBe(0);
    } finally {
      if (!exited) {
        child.kill("SIGKILL");
        await exitPromise.catch(() => undefined);
      }
      await bridge?.stop();
    }
  }, 30_000);

  it("applies the remote sandbox fallback when adapter timeoutSec is unset", () => {
    const sandboxTarget: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      remoteCwd: "/workspace",
      runner: createLocalSandboxRunner(),
    };

    // The sandbox default is a 4h wall-clock backstop matching the recovery
    // watchdog critical threshold (ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS);
    // the output-inactivity monitor remains the primary hang detector.
    expect(DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC).toBe(4 * 60 * 60);
    expect(resolveAdapterExecutionTargetTimeoutSec(sandboxTarget, 0)).toBe(
      DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC,
    );
    expect(resolveAdapterExecutionTargetTimeoutSec(sandboxTarget, 90)).toBe(90);
    expect(resolveAdapterExecutionTargetTimeoutSec({
      kind: "remote",
      transport: "ssh",
      remoteCwd: "/workspace",
      spec: {
        host: "127.0.0.1",
        port: 22,
        username: "fixture",
        remoteWorkspacePath: "/workspace",
        remoteCwd: "/workspace",
        privateKey: "KEY",
        knownHosts: "host key",
        strictHostKeyChecking: true,
      },
    }, 0)).toBe(0);
    expect(resolveAdapterExecutionTargetTimeoutSec({ kind: "local" }, 0)).toBe(0);
  });

  it("reports which knob produced the resolved timeout", () => {
    const sandboxTarget: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      remoteCwd: "/workspace",
      runner: createLocalSandboxRunner(),
    };

    expect(resolveAdapterExecutionTargetTimeout(sandboxTarget, 0)).toEqual({
      timeoutSec: DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC,
      source: "sandbox_default",
    });
    expect(resolveAdapterExecutionTargetTimeout(sandboxTarget, 90)).toEqual({
      timeoutSec: 90,
      source: "configured",
    });
    expect(resolveAdapterExecutionTargetTimeout({ kind: "local" }, 0)).toEqual({
      timeoutSec: 0,
      source: "unlimited",
    });
    // Fractional (sub-second) configured timeouts are preserved rather than
    // floored to 0, which would silently mean "no timeout".
    expect(resolveAdapterExecutionTargetTimeout({ kind: "local" }, 0.01)).toEqual({
      timeoutSec: 0.01,
      source: "configured",
    });
    expect(resolveAdapterExecutionTargetTimeout(sandboxTarget, 0.5)).toEqual({
      timeoutSec: 0.5,
      source: "configured",
    });
  });

  it("treats a negative timeoutSec as the explicit no-timeout opt-out, even on sandbox targets", () => {
    const sandboxTarget: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      remoteCwd: "/workspace",
      runner: createLocalSandboxRunner(),
    };

    expect(resolveAdapterExecutionTargetTimeout(sandboxTarget, -1)).toEqual({
      timeoutSec: 0,
      source: "configured",
    });
    expect(resolveAdapterExecutionTargetTimeout({ kind: "local" }, -1)).toEqual({
      timeoutSec: 0,
      source: "configured",
    });
    expect(resolveAdapterExecutionTargetTimeoutSec(sandboxTarget, -1)).toBe(0);

    // Explicit zero intentionally does NOT opt out: the adapter config UI
    // persists the schema default of 0 for untouched fields, so a stored
    // timeoutSec=0 cannot be read as operator intent. It keeps the sandbox
    // backstop; the documented opt-out is a negative value.
    expect(resolveAdapterExecutionTargetTimeout(sandboxTarget, 0)).toEqual({
      timeoutSec: DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC,
      source: "sandbox_default",
    });
    // Unset behaves like zero.
    expect(resolveAdapterExecutionTargetTimeout(sandboxTarget, undefined)).toEqual({
      timeoutSec: DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC,
      source: "sandbox_default",
    });
    expect(resolveAdapterExecutionTargetTimeout({ kind: "local" }, undefined)).toEqual({
      timeoutSec: 0,
      source: "unlimited",
    });
  });

  it("formats self-describing timeout errors naming the timer and knob", () => {
    expect(
      formatAdapterExecutionTimeoutErrorMessage({
        timeoutSec: DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC,
        source: "sandbox_default",
      }),
    ).toBe(
      "Run exceeded the adapter execution timeout (timeoutSec=14400, sandbox default). " +
        "Set adapterConfig.timeoutSec to raise it.",
    );
    expect(
      formatAdapterExecutionTimeoutErrorMessage({ timeoutSec: 1800, source: "configured" }),
    ).toBe(
      "Run exceeded the adapter execution timeout (timeoutSec=1800, configured via adapterConfig.timeoutSec). " +
        "Set adapterConfig.timeoutSec to raise it.",
    );
  });

  it("formats the start-of-run timeout log line with the resolved value and source", () => {
    expect(
      formatAdapterExecutionTimeoutStartLogLine({
        timeoutSec: DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC,
        source: "sandbox_default",
      }),
    ).toBe(
      "Adapter execution timeout: timeoutSec=14400 (sandbox default; set adapterConfig.timeoutSec to override).",
    );
    expect(
      formatAdapterExecutionTimeoutStartLogLine({ timeoutSec: 900, source: "configured" }),
    ).toBe(
      "Adapter execution timeout: timeoutSec=900 (configured via adapterConfig.timeoutSec; set adapterConfig.timeoutSec to override).",
    );
    expect(
      formatAdapterExecutionTimeoutStartLogLine({ timeoutSec: 0, source: "unlimited" }),
    ).toBe(
      "Adapter execution timeout: none (no adapter wall-clock timeout for this target; set adapterConfig.timeoutSec to add one).",
    );
    // Negative opt-out resolves to { timeoutSec: 0, source: "configured" }.
    expect(
      formatAdapterExecutionTimeoutStartLogLine({ timeoutSec: 0, source: "configured" }),
    ).toBe(
      "Adapter execution timeout: none (explicitly disabled via adapterConfig.timeoutSec; set it to a positive value to add one).",
    );
  });

  it("uses the caller timeout override when installing a missing sandbox command", async () => {
    const runner = {
      execute: vi.fn()
        .mockResolvedValueOnce({
          exitCode: 1,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: "",
          pid: null,
          startedAt: new Date().toISOString(),
        })
        .mockResolvedValueOnce({
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: "",
          pid: null,
          startedAt: new Date().toISOString(),
        })
        .mockResolvedValueOnce({
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "/usr/bin/opencode\n",
          stderr: "",
          pid: null,
          startedAt: new Date().toISOString(),
        }),
    };
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      remoteCwd: "/workspace",
      timeoutMs: 300_000,
      runner,
    };

    await ensureAdapterExecutionTargetCommandResolvable(
      "opencode",
      target,
      "/local/workspace",
      {},
      { installCommand: "npm install -g opencode", timeoutSec: 1800 },
    );

    expect(runner.execute).toHaveBeenNthCalledWith(2, expect.objectContaining({
      command: "sh",
      args: ["-c", "npm install -g opencode"],
      timeoutMs: 1_800_000,
    }));
  });

  it("runs shell commands through the same runner", async () => {
    const runner = {
      execute: vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "/home/sandbox",
        stderr: "",
        pid: null,
        startedAt: new Date().toISOString(),
      })),
    };
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      remoteCwd: "/workspace",
      runner,
    };

    await runAdapterExecutionTargetShellCommand("run-2", target, 'printf %s "$HOME"', {
      cwd: "/local/workspace",
      env: {},
      timeoutSec: 7,
    });

    expect(runner.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: "sh",
      args: ["-c", 'printf %s "$HOME"'],
      cwd: "/workspace",
      timeoutMs: 7000,
    }));
  });

  it("strips inherited host identity env before sandbox execution", async () => {
    vi.stubEnv("PATH", "/host/bin:/usr/bin");
    vi.stubEnv("HOME", "/Users/local");
    vi.stubEnv("TMPDIR", "/var/folders/local/T");

    const runner = {
      execute: vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "ok\n",
        stderr: "",
        pid: null,
        startedAt: new Date().toISOString(),
      })),
    };
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      remoteCwd: "/workspace",
      runner,
    };

    await runAdapterExecutionTargetProcess("run-1b", target, "agent-cli", ["--json"], {
      cwd: "/local/workspace",
      env: {
        PATH: "/host/bin:/usr/bin",
        HOME: "/Users/local",
        TMPDIR: "/var/folders/local/T",
        SAFE_VALUE: "visible",
      },
      timeoutSec: 5,
      graceSec: 1,
      onLog: async () => {},
    });

    expect(runner.execute).toHaveBeenCalledWith(expect.objectContaining({
      env: {
        SAFE_VALUE: "visible",
      },
    }));
  });

  it("preserves explicit remote identity env overrides for sandbox execution", async () => {
    vi.stubEnv("PATH", "/host/bin:/usr/bin");
    vi.stubEnv("HOME", "/Users/local");

    const runner = {
      execute: vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "ok\n",
        stderr: "",
        pid: null,
        startedAt: new Date().toISOString(),
      })),
    };
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      remoteCwd: "/workspace",
      runner,
    };

    await runAdapterExecutionTargetProcess("run-1c", target, "agent-cli", ["--json"], {
      cwd: "/local/workspace",
      env: {
        PATH: "/custom/remote/bin:/usr/bin",
        HOME: "/home/sandbox",
        SAFE_VALUE: "visible",
      },
      timeoutSec: 5,
      graceSec: 1,
      onLog: async () => {},
    });

    expect(runner.execute).toHaveBeenCalledWith(expect.objectContaining({
      env: {
        PATH: "/custom/remote/bin:/usr/bin",
        HOME: "/home/sandbox",
        SAFE_VALUE: "visible",
      },
    }));
  });

  it("treats SSH targets as bridge-only", () => {
    const target = {
      kind: "remote" as const,
      transport: "ssh" as const,
      remoteCwd: "/workspace",
      spec: {
        host: "ssh.example.test",
        port: 22,
        username: "paperclip",
        remoteWorkspacePath: "/workspace",
        remoteCwd: "/workspace",
        privateKey: null,
        knownHosts: null,
        strictHostKeyChecking: true,
      },
    };

    expect(adapterExecutionTargetUsesPaperclipBridge(target)).toBe(true);
    expect(adapterExecutionTargetSessionIdentity(target)).toEqual({
      transport: "ssh",
      host: "ssh.example.test",
      port: 22,
      username: "paperclip",
      remoteCwd: "/workspace",
    });
  });

  it("uses the provider-declared shell for sandbox helper commands", async () => {
    const runner = {
      execute: vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "/home/sandbox",
        stderr: "",
        pid: null,
        startedAt: new Date().toISOString(),
      })),
    };
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "custom-provider",
      shellCommand: "bash",
      remoteCwd: "/workspace",
      runner,
    };

    await runAdapterExecutionTargetShellCommand("run-2b", target, 'printf %s "$HOME"', {
      cwd: "/local/workspace",
      env: {},
      timeoutSec: 7,
    });

    expect(runner.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: "bash",
      args: ["-c", 'printf %s "$HOME"'],
      cwd: "/workspace",
      timeoutMs: 7000,
    }));
  });

  it("starts a localhost Paperclip bridge for sandbox targets in bridge mode", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-execution-target-bridge-"));
    cleanupDirs.push(rootDir);
    const remoteCwd = path.join(rootDir, "workspace");
    const runtimeRootDir = path.join(remoteCwd, ".paperclip-runtime", "codex");
    await mkdir(runtimeRootDir, { recursive: true });

    const requests: Array<{ method: string; url: string; auth: string | null; runId: string | null }> = [];
    const apiServer = createServer((req, res) => {
      requests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        auth: req.headers.authorization ?? null,
        runId: typeof req.headers["x-paperclip-run-id"] === "string" ? req.headers["x-paperclip-run-id"] : null,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve, reject) => {
      apiServer.once("error", reject);
      apiServer.listen(0, "127.0.0.1", () => resolve());
    });
    const address = apiServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the bridge test API server to listen on a TCP port.");
    }

    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "e2b",
      environmentId: "env-1",
      leaseId: "lease-1",
      remoteCwd,
      runner: createLocalSandboxRunner(),
      timeoutMs: 30_000,
    };

    const bridge = await startAdapterExecutionTargetPaperclipBridge({
      runId: "run-bridge",
      target,
      runtimeRootDir,
      adapterKey: "codex",
      hostApiToken: "real-run-jwt",
      hostApiUrl: `http://127.0.0.1:${address.port}`,
    });
    try {
      expect(bridge).not.toBeNull();
      expect(bridge?.env.PAPERCLIP_API_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(bridge?.env.PAPERCLIP_API_KEY).not.toBe("real-run-jwt");
      expect(bridge?.env.PAPERCLIP_API_BRIDGE_MODE).toBe("queue_v1");

      const response = await fetch(`${bridge!.env.PAPERCLIP_API_URL}/api/agents/me`, {
        headers: {
          authorization: `Bearer ${bridge!.env.PAPERCLIP_API_KEY}`,
          accept: "application/json",
        },
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(requests).toEqual([{
        method: "GET",
        url: "/api/agents/me",
        auth: "Bearer real-run-jwt",
        runId: "run-bridge",
      }]);
    } finally {
      await bridge?.stop();
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    }
  });

  it("creates a sandbox run log tail factory when bridge streaming is enabled", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-execution-target-bridge-stream-"));
    cleanupDirs.push(rootDir);
    const remoteCwd = path.join(rootDir, "workspace");
    const runtimeRootDir = path.join(remoteCwd, ".paperclip-runtime", "codex");
    await mkdir(runtimeRootDir, { recursive: true });

    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "e2b",
      environmentId: "env-1",
      leaseId: "lease-1",
      remoteCwd,
      runner: createLocalSandboxRunner(),
      streamRunLogs: true,
      timeoutMs: 30_000,
    };

    const bridge = await startAdapterExecutionTargetPaperclipBridge({
      runId: "run-bridge-stream",
      target,
      runtimeRootDir,
      adapterKey: "codex",
      hostApiToken: "real-run-jwt",
      hostApiUrl: "http://127.0.0.1:9",
      onLog: async (stream, chunk) => {
        logs.push({ stream, chunk });
      },
    });
    try {
      expect(bridge?.runLogTail).toBeTruthy();
      expect(combinedStream(logs, "stdout")).toContain("Sandbox run log streaming enabled");

      const wrapped = bridge!.runLogTail!.create().wrapCommand("agent-cli", ["--message", "hello world"]);
      expect(wrapped.command).toBe("sh");
      expect(wrapped.args.join("\n")).toContain("tee -a");
      expect(wrapped.args.join("\n")).toContain("agent-cli");
    } finally {
      await bridge?.stop();
    }
  });

  it("defaults sandbox run log streaming on and honors the explicit opt-out", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-execution-target-bridge-stream-default-"));
    cleanupDirs.push(rootDir);
    const remoteCwd = path.join(rootDir, "workspace");
    const runtimeRootDir = path.join(remoteCwd, ".paperclip-runtime", "codex");
    await mkdir(runtimeRootDir, { recursive: true });

    const baseTarget: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "e2b",
      environmentId: "env-1",
      leaseId: "lease-1",
      remoteCwd,
      runner: createLocalSandboxRunner(),
      timeoutMs: 30_000,
    };

    const defaultBridge = await startAdapterExecutionTargetPaperclipBridge({
      runId: "run-bridge-stream-default",
      target: baseTarget,
      runtimeRootDir,
      adapterKey: "codex",
      hostApiToken: "real-run-jwt",
      hostApiUrl: "http://127.0.0.1:9",
    });
    try {
      expect(defaultBridge?.runLogTail).toBeTruthy();
    } finally {
      await defaultBridge?.stop();
    }

    const optOutBridge = await startAdapterExecutionTargetPaperclipBridge({
      runId: "run-bridge-stream-opt-out",
      target: { ...baseTarget, streamRunLogs: false },
      runtimeRootDir,
      adapterKey: "codex",
      hostApiToken: "real-run-jwt",
      hostApiUrl: "http://127.0.0.1:9",
    });
    try {
      expect(optOutBridge?.runLogTail ?? null).toBeNull();
    } finally {
      await optOutBridge?.stop();
    }
  });

  it("tails sandbox run log chunks with byte offsets and dedupes the final batch", async () => {
    const stdoutText = "stdout-abc\n";
    const stderrText = "stderr-xyz\n";
    const stdoutBytes = Buffer.from(stdoutText, "utf8");
    const stderrBytes = Buffer.from(stderrText, "utf8");
    const stdoutOffsets: number[] = [];
    const stderrOffsets: number[] = [];
    const events: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];

    const runner = {
      execute: vi.fn(async (input: {
        command: string;
        args?: string[];
        cwd?: string;
        env?: Record<string, string>;
        timeoutMs?: number;
      }) => {
        const script = input.args?.[1] ?? "";
        const offsets = [...script.matchAll(/tail -c \+(\d+) /g)].map((match) => Number(match[1]));
        const stdoutStart = Math.max(0, (offsets[0] ?? 1) - 1);
        const stderrStart = Math.max(0, (offsets[1] ?? 1) - 1);
        stdoutOffsets.push(stdoutStart + 1);
        stderrOffsets.push(stderrStart + 1);
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: encodeTailTick(
            stdoutBytes.subarray(stdoutStart, stdoutStart + 4),
            stderrBytes.subarray(stderrStart, stderrStart + 4),
          ),
          stderr: "",
          pid: null,
          startedAt: new Date().toISOString(),
        };
      }),
    };

    const tail = createSandboxRunLogTailFactory({
      runner,
      remoteCwd: "/workspace",
      logsDir: "/workspace/.paperclip-runtime/codex/paperclip-bridge/queue/logs",
      pollIntervalMs: 1,
      maxChunkBytesPerTick: 4,
      tickTimeoutMs: 50,
    }).create();

    tail.start(async (stream, chunk) => {
      events.push({ stream, chunk });
    });

    await waitForCondition(
      () => combinedStream(events, "stdout") === stdoutText && combinedStream(events, "stderr") === stderrText,
      "run log tail did not stream expected stdout/stderr chunks",
    );

    await tail.finish({ stdout: stdoutText, stderr: stderrText });

    expect(combinedStream(events, "stdout")).toBe(stdoutText);
    expect(combinedStream(events, "stderr")).toBe(stderrText);
    expect(stdoutOffsets.slice(0, 3)).toEqual([1, 5, 9]);
    expect(stderrOffsets.slice(0, 3)).toEqual([1, 5, 9]);
    expect(runner.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: "sh",
      cwd: "/workspace",
      env: { PAPERCLIP_SANDBOX_EXEC_CHANNEL: "bridge" },
      timeoutMs: 50,
    }));
  });

  it("emits only the unstreamed final suffix when the tail loop stops early", async () => {
    const finalStdout = "prefix suffix\n";
    const finalBytes = Buffer.from(finalStdout, "utf8");
    const events: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];

    const runner = {
      execute: vi.fn(async (input: { args?: string[] }) => {
        const script = input.args?.[1] ?? "";
        const offsets = [...script.matchAll(/tail -c \+(\d+) /g)].map((match) => Number(match[1]));
        const stdoutStart = Math.max(0, (offsets[0] ?? 1) - 1);
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: encodeTailTick(finalBytes.subarray(stdoutStart, stdoutStart + 7), Buffer.alloc(0)),
          stderr: "",
          pid: null,
          startedAt: new Date().toISOString(),
        };
      }),
    };

    const tail = createSandboxRunLogTailFactory({
      runner,
      remoteCwd: "/workspace",
      logsDir: "/workspace/.paperclip-runtime/codex/paperclip-bridge/queue/logs",
      pollIntervalMs: 1,
      maxChunkBytesPerTick: 7,
      tickTimeoutMs: 50,
    }).create();

    tail.start(async (stream, chunk) => {
      events.push({ stream, chunk });
    });
    await waitForCondition(() => combinedStream(events, "stdout").length >= 7, "run log tail did not emit prefix");
    await tail.finish({ stdout: finalStdout, stderr: "" });

    expect(combinedStream(events, "stdout")).toBe(finalStdout);
    expect(events.filter((event) => event.stream === "stdout").map((event) => event.chunk).join("|"))
      .toBe("prefix |suffix\n");
  });

  it("delivers the final batch and a warning when run log polling degrades", async () => {
    const events: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    const runner = {
      execute: vi.fn(async () => ({
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "tail failed",
        pid: null,
        startedAt: new Date().toISOString(),
      })),
    };

    const tail = createSandboxRunLogTailFactory({
      runner,
      remoteCwd: "/workspace",
      logsDir: "/workspace/.paperclip-runtime/codex/paperclip-bridge/queue/logs",
      pollIntervalMs: 1,
      tickTimeoutMs: 50,
      maxConsecutiveFailures: 1,
    }).create();

    tail.start(async (stream, chunk) => {
      events.push({ stream, chunk });
    });
    await waitForCondition(() => runner.execute.mock.calls.length >= 1, "run log tail did not poll before finish");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await tail.finish({ stdout: "final out\n", stderr: "final err\n" });

    expect(combinedStream(events, "stdout")).toBe("final out\n");
    expect(combinedStream(events, "stderr")).toBe(
      "final err\n[paperclip] Run log streaming degraded during the run; remaining output was delivered at completion.\n",
    );
  });

  it("exposes the Paperclip bridge to the sandbox shell surface", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-execution-target-bridge-shell-"));
    cleanupDirs.push(rootDir);
    const remoteCwd = path.join(rootDir, "workspace");
    const runtimeRootDir = path.join(remoteCwd, ".paperclip-runtime", "claude");
    await mkdir(runtimeRootDir, { recursive: true });

    const requests: Array<{ method: string; url: string; auth: string | null; runId: string | null }> = [];
    const apiServer = createServer((req, res) => {
      requests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        auth: req.headers.authorization ?? null,
        runId: typeof req.headers["x-paperclip-run-id"] === "string" ? req.headers["x-paperclip-run-id"] : null,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve, reject) => {
      apiServer.once("error", reject);
      apiServer.listen(0, "127.0.0.1", () => resolve());
    });
    const address = apiServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the bridge shell test API server to listen on a TCP port.");
    }

    const delegateRunner = createLocalSandboxRunner();
    const runner = {
      execute: vi.fn(async (input: Parameters<typeof delegateRunner.execute>[0]) => delegateRunner.execute(input)),
    };
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "daytona",
      environmentId: "env-1",
      leaseId: "lease-1",
      remoteCwd,
      runner,
      timeoutMs: 30_000,
    };

    const bridge = await startAdapterExecutionTargetPaperclipBridge({
      runId: "run-bridge-shell",
      target,
      runtimeRootDir,
      adapterKey: "claude",
      hostApiToken: "real-run-jwt",
      hostApiUrl: `http://127.0.0.1:${address.port}`,
    });
    try {
      expect(bridge).not.toBeNull();
      const shellProbe = [
        "const url = `${process.env.PAPERCLIP_API_URL}/api/agents/me`;",
        "fetch(url, { headers: { authorization: `Bearer ${process.env.PAPERCLIP_API_KEY}`, accept: 'application/json' } })",
        "  .then(async (response) => {",
        "    const body = await response.json();",
        "    process.stdout.write(JSON.stringify({",
        "      status: response.status,",
        "      body,",
        "      bridgeMode: process.env.PAPERCLIP_API_BRIDGE_MODE,",
        "    }));",
        "  })",
        "  .catch((error) => {",
        "    console.error(error instanceof Error ? error.stack : String(error));",
        "    process.exit(1);",
        "  });",
      ].join("\n");

      const result = await runAdapterExecutionTargetShellCommand(
        "run-bridge-shell",
        target,
        `${shellQuote(process.execPath)} -e ${shellQuote(shellProbe)}`,
        {
          cwd: remoteCwd,
          env: bridge!.env,
          timeoutSec: 15,
          graceSec: 5,
          onLog: async () => {},
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({
        status: 200,
        body: { ok: true },
        bridgeMode: "queue_v1",
      });
      expect(`${result.stdout}\n${result.stderr}`).not.toContain("real-run-jwt");
      expect(`${result.stdout}\n${result.stderr}`).not.toContain(bridge!.env.PAPERCLIP_API_KEY);
      const runnerCommandText = JSON.stringify(
        runner.execute.mock.calls.map(([call]) => ({
          command: call.command,
          args: call.args,
        })),
      );
      expect(runnerCommandText).not.toContain("real-run-jwt");
      expect(runnerCommandText).not.toContain(bridge!.env.PAPERCLIP_API_KEY);
      const runtimeFiles = (await readRuntimeTextFiles(runtimeRootDir)).join("\n");
      expect(runtimeFiles).not.toContain("real-run-jwt");
      expect(runtimeFiles).not.toContain(bridge!.env.PAPERCLIP_API_KEY);
      expect(requests).toEqual([{
        method: "GET",
        url: "/api/agents/me",
        auth: "Bearer real-run-jwt",
        runId: "run-bridge-shell",
      }]);
    } finally {
      await bridge?.stop();
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    }
  });

  it("uses the effective adapter timeout when starting the sandbox callback bridge", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-execution-target-bridge-timeout-"));
    cleanupDirs.push(rootDir);
    const remoteCwd = path.join(rootDir, "workspace");
    const runtimeRootDir = path.join(remoteCwd, ".paperclip-runtime", "codex");
    await mkdir(runtimeRootDir, { recursive: true });

    const delegateRunner = createLocalSandboxRunner();
    const runner = {
      execute: vi.fn(async (input: Parameters<typeof delegateRunner.execute>[0]) => delegateRunner.execute(input)),
    };
    const apiServer = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve, reject) => {
      apiServer.once("error", reject);
      apiServer.listen(0, "127.0.0.1", () => resolve());
    });
    const address = apiServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the bridge timeout test API server to listen on a TCP port.");
    }

    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "cloudflare",
      environmentId: "env-1",
      leaseId: "lease-1",
      remoteCwd,
      runner,
      timeoutMs: 30_000,
    };

    const bridge = await startAdapterExecutionTargetPaperclipBridge({
      runId: "run-bridge-timeout",
      target,
      runtimeRootDir,
      adapterKey: "codex",
      timeoutSec: DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC,
      hostApiToken: "real-run-jwt",
      hostApiUrl: `http://127.0.0.1:${address.port}`,
    });
    try {
      expect(bridge).not.toBeNull();
      expect(runner.execute).toHaveBeenCalled();
      expect(
        runner.execute.mock.calls.some(([input]) => input.timeoutMs === DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC * 1000),
      ).toBe(true);
    } finally {
      await bridge?.stop();
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    }
  });

  it("fails oversized host responses with a 502 before returning them to the sandbox client", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-execution-target-bridge-limit-"));
    cleanupDirs.push(rootDir);
    const remoteCwd = path.join(rootDir, "workspace");
    const runtimeRootDir = path.join(remoteCwd, ".paperclip-runtime", "codex");
    await mkdir(runtimeRootDir, { recursive: true });

    const requests: Array<{ method: string; url: string; auth: string | null; runId: string | null }> = [];
    const largeBody = "x".repeat(64);
    const apiServer = createServer((req, res) => {
      requests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        auth: req.headers.authorization ?? null,
        runId: typeof req.headers["x-paperclip-run-id"] === "string" ? req.headers["x-paperclip-run-id"] : null,
      });
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(largeBody, "utf8")),
      });
      res.end(largeBody);
    });
    await new Promise<void>((resolve, reject) => {
      apiServer.once("error", reject);
      apiServer.listen(0, "127.0.0.1", () => resolve());
    });
    const address = apiServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the bridge test API server to listen on a TCP port.");
    }

    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "e2b",
      environmentId: "env-1",
      leaseId: "lease-1",
      remoteCwd,
      runner: createLocalSandboxRunner(),
      timeoutMs: 30_000,
    };

    const bridge = await startAdapterExecutionTargetPaperclipBridge({
      runId: "run-bridge-limit",
      target,
      runtimeRootDir,
      adapterKey: "codex",
      hostApiToken: "real-run-jwt",
      hostApiUrl: `http://127.0.0.1:${address.port}`,
      maxBodyBytes: 32,
    });
    try {
      const response = await fetch(`${bridge!.env.PAPERCLIP_API_URL}/api/agents/me`, {
        headers: {
          authorization: `Bearer ${bridge!.env.PAPERCLIP_API_KEY}`,
          accept: "application/json",
        },
      });

      expect(response.status).toBe(502);
      await expect(response.json()).resolves.toEqual({
        error: "Bridge response body exceeded the configured size limit of 32 bytes.",
      });
      expect(requests).toEqual([{
        method: "GET",
        url: "/api/agents/me",
        auth: "Bearer real-run-jwt",
        runId: "run-bridge-limit",
      }]);
    } finally {
      await bridge?.stop();
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    }
  });
});
