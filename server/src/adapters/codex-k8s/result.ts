/** Turn the Job's container log (Codex JSONL plus stderr lines) into an adapter result. */
import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { asNumber, asString, parseObject } from "@paperclipai/adapter-utils/server-utils";
import {
  classifyCodexAuthRefreshFailure,
  extractCodexRetryNotBefore,
  isCodexProviderQuotaError,
  isCodexTransientUpstreamError,
  isCodexUnknownSessionError,
  parseCodexJsonl,
} from "@paperclipai/adapter-codex-local/server";
import { computeCodexCost } from "./pricing.js";

export interface UsageTotals {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export function readUsageTotals(value: unknown): UsageTotals | null {
  const raw = parseObject(value);
  if (typeof raw.inputTokens !== "number") return null;
  return {
    inputTokens: raw.inputTokens,
    cachedInputTokens: asNumber(raw.cachedInputTokens, 0),
    outputTokens: asNumber(raw.outputTokens, 0),
  };
}

export function interpretCodexRun(input: {
  stdout: string;
  exitCode: number | null;
  model: string | null;
  biller: string;
  savedSession: Record<string, unknown>;
  fallbackSessionId: string | null;
  workspace: Record<string, unknown>;
  podTerminatedReason: string | null;
  /** The kubelet ended the pod, for example to evict it. */
  podKilled?: boolean;
  /** The Job reported Complete. */
  jobSucceeded?: boolean;
}): AdapterExecutionResult {
  const parsed = parseCodexJsonl(input.stdout);
  const savedId = asString(input.savedSession.sessionId, input.fallbackSessionId ?? "") || null;
  const sessionId = parsed.sessionId ?? savedId;

  // Classify on Codex's own error and its non-JSON stderr lines only. The JSON
  // events carry command output, where "401 ... token" proves nothing.
  const stderr = input.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("{") && !line.startsWith("[paperclip]"))
    .join("\n");
  const parsedError = parsed.errorMessage?.trim() ?? "";
  const exitCode = parsedError && (input.exitCode ?? 0) === 0 ? 1 : input.exitCode;
  const failure = { errorMessage: parsedError, stderr };

  // `codex exec` reports token totals for the whole thread, earlier runs
  // included, so subtract what the last run left behind.
  const resumed = sessionId !== null && sessionId === savedId;
  const prior = resumed ? readUsageTotals(input.savedSession.usageTotals) : null;
  const reported = parsed.usage.inputTokens + parsed.usage.outputTokens > 0;
  // A log with no completed turn (Job gone, stream lost) is not a success. With
  // no exit code, an intermediate message alone does not show the run finished.
  const finished =
    input.exitCode !== null || input.jobSucceeded === true || /^\s*\{"type":\s*"turn\.completed"/m.test(input.stdout);
  const failed = (exitCode ?? 0) !== 0 || (!reported && !parsed.summary) || !finished;
  const since = (key: keyof UsageTotals) => Math.max(0, parsed.usage[key] - (prior?.[key] ?? 0));
  const usage = reported
    ? { inputTokens: since("inputTokens"), cachedInputTokens: since("cachedInputTokens"), outputTokens: since("outputTokens") }
    : parsed.usage;
  // A resumed thread with no saved totals: let the server delta it.
  const cumulative = resumed && !prior;
  const costUsd = cumulative ? null : computeCodexCost(input.model, usage);
  const totals = reported ? parsed.usage : resumed ? prior : null;

  const sessionParams = sessionId
    ? {
        sessionId,
        ...Object.fromEntries(
          (["cwd", "workspaceId", "repoUrl", "repoRef"] as const)
            .map((key) => [key, asString(input.workspace[key], "")] as const)
            .filter(([, value]) => value),
        ),
        ...(totals ? { usageTotals: totals } : {}),
      }
    : null;

  const base: AdapterExecutionResult = {
    exitCode: failed && (exitCode ?? 0) === 0 ? 1 : exitCode,
    signal: null,
    timedOut: false,
    errorMessage: null,
    usage,
    usageBasis: cumulative ? "session_cumulative" : "per_run",
    sessionId,
    sessionParams,
    sessionDisplayId: sessionId,
    provider: "openai",
    biller: input.biller,
    model: input.model,
    billingType: costUsd !== null ? "metered_api" : "unknown",
    costUsd,
    summary: parsed.summary,
    resultJson: { stdout: input.stdout },
  };
  if (!failed) return base;

  if (isCodexUnknownSessionError("", `${parsedError}\n${stderr}`)) {
    return {
      ...base,
      errorMessage: parsedError || "Codex session unavailable",
      errorCode: "session_unavailable",
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      clearSession: true,
    };
  }

  const authFailure = classifyCodexAuthRefreshFailure(failure);
  const quota = !authFailure && isCodexProviderQuotaError(failure);
  const transient = !authFailure && !quota && isCodexTransientUpstreamError(failure);
  const retryNotBefore = extractCodexRetryNotBefore(failure)?.toISOString() ?? null;
  const podExit = input.podTerminatedReason
    ? `Pod exited: ${input.podTerminatedReason} (exit ${exitCode ?? -1})`
    : "";
  // The kubelet's reason beats a stray warning line when it killed the pod.
  const killed = input.podKilled || input.podTerminatedReason === "OOMKilled" ? podExit : "";
  return {
    ...base,
    errorMessage:
      parsedError || killed || stderr.split("\n")[0] || podExit || `Codex exited with code ${exitCode ?? -1}`,
    errorCode: authFailure ?? (quota ? "provider_quota" : transient ? "codex_transient_upstream" : null),
    errorFamily: authFailure ?? (quota ? "provider_quota" : transient ? "transient_upstream" : null),
    retryNotBefore,
  };
}
