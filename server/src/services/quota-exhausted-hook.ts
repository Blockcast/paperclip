import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { headChars } from "./surrogate-caps.js";
import { instanceSettingsService } from "./instance-settings.js";

// 60s gives the configured recovery command room to finish under load — a
// quota-recovery action (e.g. rotating/refreshing credentials) can take
// 30–45s when the upstream provider is throttling. An earlier 30s ceiling was
// killing such commands mid-run in ~85% of hook fires (observed 2026-05-09
// 00:11–00:48Z), so the recovery never completed and the agent's onSuccess
// wakeup never fired.
//
// 60s == DEBOUNCE_MS is intentional: the inFlight guard already coalesces
// concurrent hooks onto a single shared promise, so a hook that takes the
// full 60s simply holds the debounce window; we never get two runs racing.
const HOOK_TIMEOUT_MS = 60_000;
const DEBOUNCE_MS = 60_000;
const MAX_OUTPUT_BYTES = 16 * 1024;
const DRAIN_GRACE_MS = 500;

interface RunResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  error?: string;
}

interface HookState {
  lastRunStartedAt: number;
  /** Whether the most recent completed hook run exited 0. The time-based
   *  debounce branch below has no other way to know: it fires after
   *  `inFlight` has already been cleared, so without this it cannot tell a
   *  recovered account from a hook that crashed. */
  lastResultOk: boolean;
  inFlight: Promise<RunResult> | null;
}

const state: HookState = {
  lastRunStartedAt: 0,
  lastResultOk: false,
  inFlight: null,
};

export function __resetQuotaExhaustedHookStateForTesting() {
  state.lastRunStartedAt = 0;
  state.lastResultOk = false;
  state.inFlight = null;
}

function resolveCommand(configured: string | null): {
  command: string | null;
  source: "instance_settings" | "env" | null;
} {
  if (configured) {
    return { command: configured, source: "instance_settings" };
  }
  if (process.env.PAPERCLIP_QUOTA_HOOK_ALLOW_ENV !== "1") {
    return { command: null, source: null };
  }
  const envCmd = process.env.PAPERCLIP_QUOTA_EXHAUSTED_CMD?.trim();
  if (!envCmd) return { command: null, source: null };
  return { command: envCmd, source: "env" };
}

// The cut must not leave the high half of a surrogate pair.
function headWithinCap(text: string): string {
  return text.slice(0, MAX_OUTPUT_BYTES).replace(/[\uD800-\uDBFF]$/, "");
}

function runCommand(command: string, env: Record<string, string>): Promise<RunResult> {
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
      // Own process group, so the timeout also reaps grandchildren that would
      // otherwise hold the pipes open and delay `close`.
      detached: process.platform !== "win32",
    });

    // Once the shell has exited, whatever still holds the pipes is a helper the hook left
    // running on purpose, so only a shell that is still running gets its group killed.
    const killRunningHook = (signal: NodeJS.Signals) => {
      if (child.exitCode !== null || child.signalCode !== null) return false;
      try {
        process.kill(-child.pid!, signal);
      } catch {
        // No process group (Windows) or it already exited.
        child.kill(signal);
      }
      return true;
    };
    // A detached group misses the server's terminal signals, so take it down with the server.
    // SIGTERM, not SIGKILL, so a TERM handler can clean up. The pipes die with us: the command must survive failed writes.
    const onServerExit = () => {
      killRunningHook("SIGTERM");
    };
    process.once("exit", onServerExit);
    const forgetHook = () => {
      process.removeListener("exit", onServerExit);
    };
    child.once("close", forgetHook);

    let drainTimer: NodeJS.Timeout | undefined;
    let exitTimer: NodeJS.Timeout | undefined;
    let killCheck: NodeJS.Immediate | undefined;
    const timer = setTimeout(() => {
      // One poll phase first, so a shell that exited while the event loop was stalled is seen and its group left alone.
      killCheck = setImmediate(() => {
        // A shell that already exited did not time out, even if a helper it left behind holds the pipes.
        timedOut = killRunningHook("SIGKILL");
        // Let `close` drain the output. The grace covers pipe holders the kill cannot reach (`setsid`).
        // setImmediate: after a long block, pending pipe reads run before the finish.
        drainTimer = setTimeout(() => setImmediate(() => {
          onClose(child.exitCode);
          forgetHook();
          // A helper left running on purpose keeps its pipes so it can go on writing.
          if (!timedOut) return;
          child.stdout?.destroy();
          child.stderr?.destroy();
        }), DRAIN_GRACE_MS);
      });
    }, HOOK_TIMEOUT_MS);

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

    const onClose = (code: number | null) => {
      clearTimeout(timer);
      clearImmediate(killCheck);
      clearTimeout(drainTimer);
      clearTimeout(exitTimer);
      // Flush a truncated final character, unless the cap is what cut it.
      if (stdoutBytes < MAX_OUTPUT_BYTES) stdout += stdoutDecoder.end();
      if (stderrBytes < MAX_OUTPUT_BYTES) stderr += stderrDecoder.end();
      // Our SIGKILL leaves no exit code. With one, the shell exited just before the kill and did not time out.
      if (timedOut && code !== null) {
        timedOut = false;
        logger.warn(
          { agentId: env.PAPERCLIP_AGENT_ID, runId: env.PAPERCLIP_RUN_ID, timeoutMs: HOOK_TIMEOUT_MS },
          "quota hook background work may have been killed at the timeout",
        );
      }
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
    child.once("exit", (code) => {
      forgetHook();
      // setImmediate: after a long block, pending pipe reads run before the finish.
      exitTimer = setTimeout(() => setImmediate(onClose, code), DRAIN_GRACE_MS);
    });
    child.on("close", onClose);
  });
}

export interface RunQuotaExhaustedHookInput {
  db: Db;
  agentId: string;
  companyId: string;
  runId: string | null;
  /** The adapter type that surfaced the quota exhaustion. Forwarded to the
   *  configured hook command as `PAPERCLIP_ADAPTER_TYPE` so it can route the
   *  recovery action per adapter without an extra DB lookup. */
  adapterType: string;
  errorCode: string;
  /** Invoked once recovery succeeds.
   *
   *  LOAD-BEARING CONTRACT (BLO-28992): this must be invoked **per caller**, on
   *  every branch — the in-flight join, the time-debounced return, and the
   *  branch that actually ran the recovery. Each parked run passes its own
   *  closure carrying its own task scope, so collapsing this into a single
   *  shared callback would silently re-deliver one run's scope to all N (or
   *  none at all), which is exactly the fan-in that made N runs of one agent
   *  converge on one issue and interleave writes into a shared checkout.
   *
   *  The degradation is silent — N scoped wakes quietly become 1 — and the test
   *  that pins this behaviour lives on the heartbeat side
   *  (`heartbeat-quota-recovery-wake-scope.test.ts`), so someone refactoring
   *  this file would not see it. Keep the per-caller invocation. */
  onSuccess?: (() => void | Promise<void>) | null;
}

export async function runQuotaExhaustedHook(
  input: RunQuotaExhaustedHookInput,
): Promise<{ status: "skipped" | "debounced" | "ran"; result?: RunResult }> {
  const settings = await instanceSettingsService(input.db).getGeneral();
  const { command, source } = resolveCommand(settings.quotaExhaustedCmd);

  if (!command || !source) {
    return { status: "skipped" };
  }

  const now = Date.now();
  const sinceLast = now - state.lastRunStartedAt;

  if (state.inFlight) {
    const existing = await state.inFlight;
    if (existing.ok && input.onSuccess) {
      await Promise.resolve(input.onSuccess()).catch((err) => {
        logger.warn(
          { err, agentId: input.agentId },
          "quota-exhausted hook onSuccess callback failed",
        );
      });
    }
    return { status: "debounced", result: existing };
  }

  if (sinceLast < DEBOUNCE_MS && state.lastRunStartedAt > 0) {
    logger.info(
      {
        agentId: input.agentId,
        companyId: input.companyId,
        msSinceLast: sinceLast,
        debounceMs: DEBOUNCE_MS,
        lastResultOk: state.lastResultOk,
      },
      "quota-exhausted hook debounced",
    );
    // Only re-wake if the recent hook actually recovered the account. Waking
    // on a failed hook is a load multiplier, not a recovery: the agent runs
    // again against the same exhausted credential, exhausts it, fires the
    // hook, fails, and debounces into another wake. That loop is what a
    // stale/broken quotaExhaustedCmd produces in production — the agent
    // leases a k8s environment per lap while making no progress. When the
    // hook has failed we fall through to the lease-level transient retry,
    // which has its own backoff.
    if (state.lastResultOk && input.onSuccess) {
      await Promise.resolve(input.onSuccess()).catch((err) => {
        logger.warn(
          { err, agentId: input.agentId },
          "quota-exhausted hook onSuccess callback failed",
        );
      });
    }
    return { status: "debounced" };
  }

  state.lastRunStartedAt = now;
  // Fail closed: if the hook crashes outright (below), the debounce branch
  // must not treat the previous, older success as still valid.
  state.lastResultOk = false;
  const runPromise = runCommand(command, {
    PAPERCLIP_HOOK_KIND: "quotaExhausted",
    PAPERCLIP_AGENT_ID: input.agentId,
    PAPERCLIP_COMPANY_ID: input.companyId,
    PAPERCLIP_RUN_ID: input.runId ?? "",
    PAPERCLIP_ADAPTER_TYPE: input.adapterType,
    PAPERCLIP_ERROR_CODE: input.errorCode,
  });
  state.inFlight = runPromise;

  let result: RunResult;
  try {
    result = await runPromise;
  } finally {
    state.inFlight = null;
  }
  state.lastResultOk = result.ok;

  logger.info(
    {
      agentId: input.agentId,
      companyId: input.companyId,
      runId: input.runId,
      source,
      ok: result.ok,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      stdout: result.stdout,
      stderr: result.stderr,
    },
    result.ok ? "quota-exhausted hook fired" : "quota-exhausted hook failed",
  );

  await logActivity(input.db, {
    companyId: input.companyId,
    actorType: "system",
    actorId: "quota-exhausted-hook",
    action: "instance.quota_exhausted_hook_fired",
    entityType: "agent",
    entityId: input.agentId,
    agentId: input.agentId,
    runId: input.runId ?? null,
    details: {
      errorCode: input.errorCode,
      source,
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
      { err, agentId: input.agentId },
      "failed to record quota-exhausted hook activity",
    );
  });

  if (result.ok && input.onSuccess) {
    await Promise.resolve(input.onSuccess()).catch((err) => {
      logger.warn(
        { err, agentId: input.agentId },
        "quota-exhausted hook onSuccess callback failed",
      );
    });
  }

  return { status: "ran", result };
}
