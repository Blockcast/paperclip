import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { headChars } from "./surrogate-caps.js";
import { instanceSettingsService } from "./instance-settings.js";

// preRun is awaited (blocks the agent run dispatch), so a slow hook delays
// every run start — keep it tight at 30s. postRun is fire-and-forget (per
// docstring below: "Post-run is fire-and-forget — it does not gate run
// finalization"), so we can give it more headroom. ccrotate refresh-one
// (the canonical postRun command) regularly takes 30-60s when the active
// account's tier-cache needs re-probing or when an account hits a 5h reset
// boundary mid-call. With a 30s timeout, postRun consistently shows as
// `lifecycle hook failed timedOut=true` and the run record carries that
// failure instead of the SDK's success state, making operator triage harder.
//
// Production evidence (2026-05-07 post-deploy): every claude_k8s postRun in
// the 30 min after deploy was timing out at exactly 30041–30064ms — the 30s
// ceiling, not the actual operation duration. Bumping postRun to 90s lets
// these complete cleanly without affecting preRun's tight dispatch budget.
const PRE_RUN_TIMEOUT_MS = 30_000;
const POST_RUN_TIMEOUT_MS = 90_000;
const MAX_OUTPUT_BYTES = 16 * 1024;
const DRAIN_GRACE_MS = 500;

/**
 * Lifecycle hooks (pre-run, post-run) fired by the heartbeat scheduler around
 * every adapter run. Sibling to `quota-exhausted-hook.ts`, which fires
 * reactively after a 429 surfaces; these fire proactively at run boundaries.
 *
 * Pre-run is awaited (the run blocks until the command exits or times out) so
 * a `ccrotate next --yes` style refresh actually rotates credentials before
 * the agent process spawns. Post-run is fire-and-forget — it does not gate
 * run finalization, so a slow `ccrotate refresh-one` doesn't stall the queue.
 *
 * No debounce: every run fires its own hooks. The shell commands themselves
 * are responsible for cheap-no-op behavior on busy hosts (ccrotate's tier
 * cache + 1h API cooldown markers handle this naturally).
 */

export type LifecycleHookKind = "preRun" | "postRun";

interface RunResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  error?: string;
}

// The cut must not leave the high half of a surrogate pair.
function headWithinCap(text: string): string {
  return text.slice(0, MAX_OUTPUT_BYTES).replace(/[\uD800-\uDBFF]$/, "");
}

function runCommand(
  command: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<RunResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;

    const child = spawn(command, {
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
      // Detached creates a new process group rooted at child.pid, so a
      // grandchild (e.g. ccrotate spawning Codex CLI) doesn't inherit the
      // parent group. Killing -pid then reaches the whole tree, which a plain
      // `child.kill` does not -- it only signals the shell, leaving
      // grandchildren holding stdio pipes and stalling the close event.
      detached: true,
    });

    let drainTimer: NodeJS.Timeout | undefined;
    let exitTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = child.exitCode === null && child.signalCode === null;
      if (typeof child.pid === "number") {
        try {
          process.kill(-child.pid, "SIGKILL");
          // The shell had already exited, so the hook's result will not show that its work was cut off.
          if (!timedOut) {
            logger.warn(
              { kind: env.PAPERCLIP_HOOK_KIND, agentId: env.PAPERCLIP_AGENT_ID, runId: env.PAPERCLIP_RUN_ID, timeoutMs },
              "lifecycle hook background work killed at the timeout",
            );
          }
        } catch {
          // No process group (Windows) or it already exited.
          child.kill("SIGKILL");
        }
      }
      // Let `close` drain the output. The grace drops pipe holders the kill cannot reach (`setsid`, Windows grandchildren).
      // setImmediate: after a long block, pending pipe reads run before the finish.
      drainTimer = setTimeout(() => setImmediate(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        // A shell that SIGKILL cannot end (uninterruptible I/O) never emits `exit` or `close`.
        finish(child.exitCode);
      }), DRAIN_GRACE_MS);
    }, timeoutMs);

    // Decode across chunk boundaries so a split multibyte character stays whole.
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
      stdoutBytes += chunk.length;
      stdout += stdoutDecoder.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      stderrBytes += chunk.length;
      stderr += stderrDecoder.write(chunk);
    });

    child.on("error", (err: Error) => {
      clearTimeout(timer);
      clearTimeout(drainTimer);
      resolve({
        ok: false,
        exitCode: null,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut: false,
        error: err.message,
      });
    });

    const finish = (code: number | null) => {
      // Flush a truncated final character, unless the cap is what cut it.
      if (stdoutBytes < MAX_OUTPUT_BYTES) stdout += stdoutDecoder.end();
      if (stderrBytes < MAX_OUTPUT_BYTES) stderr += stderrDecoder.end();
      // Our SIGKILL leaves no exit code. With one, the shell beat the timer before a stalled event loop saw it.
      if (code !== null) timedOut = false;
      resolve({
        ok: !timedOut && code === 0,
        exitCode: code,
        stdout: headWithinCap(stdout),
        stderr: headWithinCap(stderr),
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    };
    // A helper holding the pipes delays `close`, so settle soon after the shell exits.
    // The kill timer stays armed, so the helper is still reaped at the timeout.
    child.once("exit", (code) => {
      // setImmediate: after a long block, pending pipe reads run before the finish.
      exitTimer = setTimeout(() => setImmediate(finish, code), DRAIN_GRACE_MS);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(drainTimer);
      clearTimeout(exitTimer);
      finish(code);
    });
  });
}

export interface RunLifecycleHookInput {
  db: Db;
  kind: LifecycleHookKind;
  agentId: string;
  companyId: string;
  runId: string | null;
  adapterType: string;
  /**
   * For postRun: the agent process exit code so the hook command can branch.
   * Forwarded as `PAPERCLIP_HOOK_EXIT_CODE`. Null for preRun.
   */
  exitCode?: number | null;
}

/**
 * Fire a lifecycle hook synchronously (await result). Returns "skipped" if no
 * command is configured or the command resolves to whitespace.
 *
 * Callers decide whether to await this. Pre-run sites must await — they want
 * the rotation to land before spawning the agent. Post-run sites usually
 * don't await (fire-and-forget) so finalization isn't blocked.
 */
export async function runLifecycleHook(
  input: RunLifecycleHookInput,
): Promise<{ status: "skipped" | "ran"; result?: RunResult }> {
  const settings = await instanceSettingsService(input.db).getGeneral();
  const command = input.kind === "preRun" ? settings.preRunCmd : settings.postRunCmd;
  if (!command || command.trim().length === 0) {
    return { status: "skipped" };
  }

  const env: Record<string, string> = {
    PAPERCLIP_HOOK_KIND: input.kind,
    PAPERCLIP_AGENT_ID: input.agentId,
    PAPERCLIP_COMPANY_ID: input.companyId,
    PAPERCLIP_ADAPTER_TYPE: input.adapterType,
    PAPERCLIP_RUN_ID: input.runId ?? "",
  };
  if (input.kind === "postRun" && typeof input.exitCode === "number") {
    env.PAPERCLIP_HOOK_EXIT_CODE = String(input.exitCode);
  }

  const timeoutMs = input.kind === "preRun" ? PRE_RUN_TIMEOUT_MS : POST_RUN_TIMEOUT_MS;
  const result = await runCommand(command, env, timeoutMs);

  logger.info(
    {
      kind: input.kind,
      agentId: input.agentId,
      companyId: input.companyId,
      runId: input.runId,
      adapterType: input.adapterType,
      ok: result.ok,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      stdout: result.stdout,
      stderr: result.stderr,
    },
    result.ok ? "lifecycle hook fired" : "lifecycle hook failed",
  );

  await logActivity(input.db, {
    companyId: input.companyId,
    actorType: "system",
    actorId: `lifecycle-hook-${input.kind}`,
    action: `instance.lifecycle_hook_${input.kind}_fired`,
    entityType: "agent",
    entityId: input.agentId,
    agentId: input.agentId,
    runId: input.runId ?? null,
    details: {
      kind: input.kind,
      adapterType: input.adapterType,
      ok: result.ok,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      stdoutPreview: headChars(result.stdout, 1024),
      stderrPreview: headChars(result.stderr, 1024),
      error: result.error ?? null,
    },
  }).catch((err) => {
    logger.warn(
      { err, agentId: input.agentId, kind: input.kind },
      "failed to record lifecycle hook activity",
    );
  });

  return { status: "ran", result };
}
