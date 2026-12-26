import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { inferOpenAiCompatibleBiller } from "@paperclipai/adapter-utils";
import { normalizeInstructionsEntryFile } from "@paperclipai/adapter-opencode-local/server";
import {
  asString,
  asNumber,
  asBoolean,
  parseObject,
  readPaperclipRuntimeSkillEntries,
  resolvePaperclipDesiredSkillNames,
} from "@paperclipai/adapter-utils/server-utils";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type * as k8s from "@kubernetes/client-node";
import { getSelfPodInfo, getBatchApi, getCoreApi, getLogApi } from "./k8s-client.js";
import { buildJobManifest, LARGE_PROMPT_THRESHOLD_BYTES, readRunIsolationDescriptor, sanitizeLabelValue, type RunSecret } from "./job-manifest.js";
import { resolvePaperclipInstanceId } from "../../home-paths.js";
import { resolveK8sTarget } from "./k8s-target.js";
import { assertVisiblePath, prepareDataDirs, readVisibleFile, SERVER_DATA_ROOT } from "./data-mounts.js";
import { CODEX_SECRET_VOLUME_NAME, resolveCodexProviderConfig, type CodexMcpGateway } from "./codex-config.js";
import { collectSharedDocs, SHARED_DOC_SECRET_VOLUME_NAME } from "./shared-doc-overlay.js";
import { createSweepGate } from "./secret-sweep.js";
import { interpretCodexRun } from "./result.js";

const POLL_INTERVAL_MS = 2000;
const MAX_PROMPT_SECRET_BYTES = 1024 * 1024;
const gzipAsync = promisify(gzip);
const moduleDir = path.dirname(fileURLToPath(import.meta.url));
// Repo-root skills/, four levels up from server/{src,dist}/adapters/codex-k8s.
const skillRoots = [path.resolve(moduleDir, "../../../../skills")];
const sweepRunSecrets = createSweepGate();
/** How long a run with no deadline tolerates an unreadable Job before giving up. */
const JOB_STATUS_OUTAGE_CAP_MS = 10 * 60_000;
const JOB_STATUS_WARN_INTERVAL_MS = 5 * 60_000;
const KEEPALIVE_INTERVAL_MS = 15_000;
const K8S_CALL_TIMEOUT_MS = 15_000;
const LOG_EXIT_COMPLETION_GRACE_MS = parseInt(process.env.LOG_EXIT_COMPLETION_GRACE_MS ?? "30000", 10);

/** The client sets no request timeout, so a half-open connection would never settle. */
async function withK8sTimeout<T>(what: string, operation: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      reject(new Error(`${what} timed out after ${K8S_CALL_TIMEOUT_MS / 1000}s`));
    }, K8S_CALL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

type BudgetAgentSnapshot = {
  id: string;
  name?: string | null;
  spentMonthlyCents?: number | null;
  budgetMonthlyCents?: number | null;
  pauseReason?: string | null;
  pausedAt?: string | null;
};

export function isK8s404(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const asAny = err as unknown as Record<string, unknown>;
  // @kubernetes/client-node v1.x ApiException exposes HTTP status as `code`.
  if (typeof asAny.code === "number" && asAny.code === 404) return true;
  if (typeof asAny.statusCode === "number" && asAny.statusCode === 404) return true;
  const resp = asAny.response as Record<string, unknown> | undefined;
  if (typeof resp?.statusCode === "number" && resp.statusCode === 404) return true;
  return false;
}

function isTransientVolumeSchedulingMessage(message: string): boolean {
  return /unbound immediate persistentvolumeclaims|waiting for a volume|pvc|persistentvolumeclaim|volume.*bind/i.test(message);
}

function centsToDollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function readBudgetAgentSnapshot(raw: unknown): BudgetAgentSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = asString(obj.id, "").trim();
  if (!id) return null;
  return {
    id,
    name: asString(obj.name, "") || null,
    spentMonthlyCents: typeof obj.spentMonthlyCents === "number" ? obj.spentMonthlyCents : null,
    budgetMonthlyCents: typeof obj.budgetMonthlyCents === "number" ? obj.budgetMonthlyCents : null,
    pauseReason: asString(obj.pauseReason, "") || null,
    pausedAt: asString(obj.pausedAt, "") || null,
  };
}

async function fetchCurrentAgentSnapshot(ctx: AdapterExecutionContext): Promise<BudgetAgentSnapshot | null> {
  const apiUrl = process.env.PAPERCLIP_API_URL?.replace(/\/+$/, "");
  const agentFromContext = readBudgetAgentSnapshot(ctx.agent);
  if (!apiUrl) return agentFromContext;

  try {
    const resp = await fetch(`${apiUrl}/api/agents/${encodeURIComponent(ctx.agent.id)}`, {
      headers: { Authorization: `Bearer ${ctx.authToken ?? ""}` },
    });
    if (!resp.ok) return agentFromContext;
    return readBudgetAgentSnapshot(await resp.json()) ?? agentFromContext;
  } catch {
    return agentFromContext;
  }
}

async function pauseAgentForBudgetExceeded(
  ctx: AdapterExecutionContext,
  agent: BudgetAgentSnapshot,
  crossedAt: string,
  pauseReason: string,
): Promise<void> {
  const apiUrl = process.env.PAPERCLIP_API_URL?.replace(/\/+$/, "");
  if (!apiUrl) return;

  await fetch(`${apiUrl}/api/agents/${encodeURIComponent(agent.id)}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${ctx.authToken ?? ""}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ pauseReason, pausedAt: crossedAt }),
  });
}

async function postBudgetExceededComment(
  ctx: AdapterExecutionContext,
  agent: BudgetAgentSnapshot,
  crossedAt: string,
): Promise<void> {
  const apiUrl = process.env.PAPERCLIP_API_URL?.replace(/\/+$/, "");
  const issueId = asString(ctx.context.issueId ?? ctx.context.taskId, "").trim();
  if (!apiUrl || !issueId) return;

  const spent = agent.spentMonthlyCents ?? 0;
  const budget = agent.budgetMonthlyCents ?? 0;
  const over = spent - budget;
  const body = [
    "## Budget exceeded",
    "",
    `Agent ${agent.name ?? agent.id} is paused because it crossed its monthly budget cap.`,
    "",
    `- Spend: ${centsToDollars(spent)} spent / ${centsToDollars(budget)} cap`,
    `- Over cap: ${centsToDollars(over)}`,
    `- Detected at: ${crossedAt}`,
    "- Next action: bump the budget or explicitly unpause the agent before resuming work.",
  ].join("\n");

  await fetch(`${apiUrl}/api/issues/${encodeURIComponent(issueId)}/comments`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ctx.authToken ?? ""}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ body }),
  });
}

async function enforceBudgetCapBeforeRun(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult | null> {
  const agent = await fetchCurrentAgentSnapshot(ctx);
  const spent = agent?.spentMonthlyCents;
  const budget = agent?.budgetMonthlyCents;
  if (!agent || spent == null || budget == null || spent <= budget || agent.pauseReason || agent.pausedAt) {
    return null;
  }

  const crossedAt = new Date().toISOString();
  const pauseReason = `budget exceeded: ${centsToDollars(spent)} spent / ${centsToDollars(budget)} cap`;

  try {
    await pauseAgentForBudgetExceeded(ctx, agent, crossedAt, pauseReason);
  } catch {
    // The safety gate still fails the run even if persisting the pause fails.
  }

  try {
    await postBudgetExceededComment(ctx, agent, crossedAt);
  } catch {
    // Non-fatal: failing closed matters more than the escalation receipt.
  }

  await ctx.onLog(
    "stderr",
    `[paperclip] Budget exceeded for agent ${agent.name ?? agent.id}: ${centsToDollars(spent)} spent / ${centsToDollars(budget)} cap. Run blocked before Job creation.\n`,
  );

  return {
    exitCode: null,
    signal: null,
    timedOut: false,
    errorMessage: `Budget exceeded: ${centsToDollars(spent)} spent / ${centsToDollars(budget)} cap`,
    errorCode: "budget_exceeded",
    errorMeta: {
      agentId: agent.id,
      spentMonthlyCents: spent,
      budgetMonthlyCents: budget,
      detectedAt: crossedAt,
    },
  };
}

async function waitForPod(
  namespace: string,
  jobName: string,
  scheduleTimeoutMs: number,
  startTimeoutMs: number,
  onLog: AdapterExecutionContext["onLog"],
  kubeconfigPath?: string,
): Promise<string> {
  const coreApi = getCoreApi(kubeconfigPath);
  const scheduleDeadline = Date.now() + scheduleTimeoutMs;
  const labelSelector = `job-name=${jobName}`;

  await onLog("stdout", `[paperclip] Waiting for pod to be scheduled (job: ${jobName})...\n`);

  let lastStatus = "";
  let lastStatusDetails = "no pod observed yet";
  let lastUnschedulableMessage = "";
  let startDeadline = 0;
  while (true) {
    const podList = await coreApi.listNamespacedPod({
      namespace,
      labelSelector,
    });
    const pod = podList.items[0];

    if (!pod) {
      if (Date.now() >= scheduleDeadline) {
        throw new Error(`Timed out waiting for pod to be scheduled (${Math.round(scheduleTimeoutMs / 1000)}s)`);
      }
      if (lastStatus !== "no-pod") {
        await onLog("stdout", `[paperclip] Waiting for Job controller to create pod...\n`);
        lastStatus = "no-pod";
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      continue;
    }

    const podName = pod.metadata?.name ?? "unknown";
    const phase = pod.status?.phase ?? "Unknown";
    const conditions = pod.status?.conditions ?? [];
    const scheduledCondition = conditions.find((c) => c.type === "PodScheduled");
    const isScheduled = Boolean(pod.spec?.nodeName) || scheduledCondition?.status === "True";
    const initStatuses = pod.status?.initContainerStatuses ?? [];
    const containerStatuses = pod.status?.containerStatuses ?? [];

    const statusKey = `${phase}:${initStatuses.map((s) => s.state?.waiting?.reason ?? s.state?.terminated?.reason ?? "ok").join(",")}:${containerStatuses.map((s) => s.state?.waiting?.reason ?? (s.state?.running ? "running" : "waiting")).join(",")}`;
    if (statusKey !== lastStatus) {
      const details: string[] = [`phase=${phase}`];
      for (const init of initStatuses) {
        if (init.state?.waiting) details.push(`init/${init.name}: waiting (${init.state.waiting.reason ?? "unknown"})`);
        else if (init.state?.running) details.push(`init/${init.name}: running`);
        else if (init.state?.terminated) details.push(`init/${init.name}: done (exit ${init.state.terminated.exitCode})`);
      }
      for (const cs of containerStatuses) {
        if (cs.state?.waiting) details.push(`${cs.name}: waiting (${cs.state.waiting.reason ?? "unknown"})`);
        else if (cs.state?.running) details.push(`${cs.name}: running`);
      }
      await onLog("stdout", `[paperclip] Pod ${podName}: ${details.join(", ")}\n`);
      lastStatus = statusKey;
      lastStatusDetails = details.join(", ");
    }

    if (isScheduled && startDeadline === 0) {
      startDeadline = Date.now() + startTimeoutMs;
      await onLog("stdout", `[paperclip] Pod ${podName} scheduled; waiting for containers to start...\n`);
    }

    if (phase === "Running" || phase === "Succeeded" || phase === "Failed") {
      return podName;
    }

    const allInitsDone = initStatuses.length > 0 && initStatuses.every(
      (s) => s.state?.terminated?.exitCode === 0,
    );
    const mainRunning = containerStatuses.some((s) => s.state?.running);
    if (allInitsDone && mainRunning) {
      return podName;
    }

    for (const init of initStatuses) {
      const terminated = init.state?.terminated;
      if (terminated && (terminated.exitCode ?? 0) !== 0) {
        throw new Error(`Init container "${init.name}" failed with exit code ${terminated.exitCode}: ${terminated.reason ?? terminated.message ?? "unknown"}`);
      }
      const waiting = init.state?.waiting;
      if (waiting?.reason === "ErrImagePull" || waiting?.reason === "ImagePullBackOff") {
        throw new Error(`Init container "${init.name}" image pull failed: ${waiting.message ?? waiting.reason}`);
      }
      if (waiting?.reason === "CrashLoopBackOff") {
        throw new Error(`Init container "${init.name}" crash loop: ${waiting.message ?? waiting.reason}`);
      }
    }

    const unschedulable = conditions.find(
      (c) => c.type === "PodScheduled" && c.status === "False" && c.reason === "Unschedulable",
    );
    if (unschedulable) {
      const msg = unschedulable.message ?? "insufficient resources";
      if (isTransientVolumeSchedulingMessage(msg)) {
        if (msg !== lastUnschedulableMessage) {
          await onLog("stdout", `[paperclip] Waiting for PVC/volume binding before scheduling: ${msg}\n`);
          lastUnschedulableMessage = msg;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        continue;
      }
      throw new Error(`Pod unschedulable: ${msg}`);
    }

    if (!isScheduled && Date.now() >= scheduleDeadline) {
      throw new Error(`Timed out waiting for pod to be scheduled (${Math.round(scheduleTimeoutMs / 1000)}s)`);
    }
    if (isScheduled && startDeadline > 0 && Date.now() >= startDeadline) {
      throw new Error(`Timed out waiting for pod containers to start (${Math.round(startTimeoutMs / 1000)}s): ${lastStatusDetails}`);
    }

    for (const cs of containerStatuses) {
      const waiting = cs.state?.waiting;
      if (waiting?.reason === "ErrImagePull" || waiting?.reason === "ImagePullBackOff") {
        throw new Error(`Image pull failed for "${cs.name}": ${waiting.message ?? waiting.reason}`);
      }
      if (waiting?.reason === "CrashLoopBackOff") {
        throw new Error(`Container "${cs.name}" crash loop: ${waiting.message ?? waiting.reason}`);
      }
      if (waiting?.reason === "MountVolumeFailed" || waiting?.reason === "ContainerCannotMount") {
        throw new Error(`Volume mount failed for "${cs.name}": ${waiting.message ?? waiting.reason}`);
      }
    }

    for (const cs of containerStatuses) {
      const terminated = cs.state?.terminated;
      if (terminated?.exitCode !== undefined && terminated.exitCode !== 0) {
        if (terminated.reason === "ContainerCannotMount" || terminated.reason === "MountVolumeFailed") {
          throw new Error(`Volume mount failed for "${cs.name}": ${terminated.message ?? terminated.reason}`);
        }
      }
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

export type JobCompletionResult = {
  succeeded: boolean;
  timedOut: boolean;
  jobGone: boolean;
  /** Why the Job could not be read when the deadline passed. */
  statusError?: string;
};

export async function waitForJobCompletion(
  namespace: string,
  jobName: string,
  timeoutMs: number,
  kubeconfigPath?: string,
  onLog?: AdapterExecutionContext["onLog"],
): Promise<JobCompletionResult> {
  const batchApi = getBatchApi(kubeconfigPath);
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
  let outageStartedAt = 0;
  let warnedAt = 0;

  while (true) {
    // Checked before the read, so the deadline always gets one last read.
    const expired = deadline > 0 && Date.now() >= deadline;
    let job: Awaited<ReturnType<typeof batchApi.readNamespacedJob>>;
    try {
      job = await withK8sTimeout("Job status read", batchApi.readNamespacedJob({ name: jobName, namespace }));
      outageStartedAt = 0;
    } catch (err) {
      if (isK8s404(err)) return { succeeded: false, timedOut: false, jobGone: true };
      // A failed status read says nothing about the Job, so keep polling with
      // backoff. A run with a deadline ends at it; one without gives up after a
      // sustained outage (BLO-10448).
      const statusError = err instanceof Error ? err.message : String(err);
      if (expired) return { succeeded: false, timedOut: true, jobGone: false, statusError };
      const now = Date.now();
      outageStartedAt ||= now;
      const outageMs = now - outageStartedAt;
      if (timeoutMs <= 0 && outageMs >= JOB_STATUS_OUTAGE_CAP_MS) throw err;
      if (!warnedAt || now - warnedAt >= JOB_STATUS_WARN_INTERVAL_MS) {
        warnedAt = now;
        void onLog?.("stderr", `[paperclip] Cannot read the status of Job ${jobName}, still retrying: ${statusError}\n`)
          .catch(() => undefined);
      }
      const backoffMs = Math.min(30_000, Math.max(POLL_INTERVAL_MS, outageMs / 4));
      await new Promise((resolve) => setTimeout(resolve, deadline > 0 ? Math.min(backoffMs, deadline - now) : backoffMs));
      continue;
    }
    const conditions = job.status?.conditions ?? [];

    const complete = conditions.find((c) => c.type === "Complete" && c.status === "True");
    if (complete) return { succeeded: true, timedOut: false, jobGone: false };

    const failed = conditions.find((c) => c.type === "Failed" && c.status === "True");
    if (failed) {
      const isDeadlineExceeded = failed.reason === "DeadlineExceeded";
      return { succeeded: false, timedOut: isDeadlineExceeded, jobGone: false };
    }
    if (expired) return { succeeded: false, timedOut: true, jobGone: false };

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

export async function completionWithGrace(
  completionPromise: Promise<JobCompletionResult>,
  graceMs: number,
  graceStartsAfter: Promise<unknown> = Promise.resolve(),
): Promise<JobCompletionResult> {
  const outcomeUnknown: JobCompletionResult = {
    succeeded: false,
    timedOut: false,
    jobGone: false,
  };

  // The grace cap is only for the gap between the container log stream ending
  // and the Job condition settling. It is not the adapter wall-clock timeout,
  // so expiring it must never produce timedOut=true. The completion poll owns
  // that classification because it observes either the configured deadline or
  // Kubernetes' DeadlineExceeded condition.
  if (graceMs <= 0) {
    try {
      return await completionPromise;
    } catch {
      return outcomeUnknown;
    }
  }

  return await new Promise<JobCompletionResult>((resolve) => {
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const settle = (result: JobCompletionResult) => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      resolve(result);
    };
    const armGrace = () => {
      if (settled || graceTimer) return;
      graceTimer = setTimeout(() => settle(outcomeUnknown), graceMs);
    };

    void completionPromise.then(settle, () => settle(outcomeUnknown));
    void graceStartsAfter.then(armGrace, armGrace);
  });
}

async function getPodTerminatedInfo(
  namespace: string,
  jobName: string,
  kubeconfigPath?: string,
): Promise<{ exitCode: number | null; reason: string | null; killed: boolean; podName: string | null }> {
  const coreApi = getCoreApi(kubeconfigPath);
  const podList = await withK8sTimeout("Pod status read", coreApi.listNamespacedPod({
    namespace,
    labelSelector: `job-name=${jobName}`,
  }));
  const pod = podList.items[0];
  if (!pod) return { exitCode: null, reason: null, killed: false, podName: null };
  const containerStatus = pod.status?.containerStatuses?.find((s) => s.name === "codex");
  const terminated = containerStatus?.state?.terminated;
  // Set by the kubelet when it ends the pod itself, for example "Evicted". The
  // container status then says at most "Error", or is missing.
  const podReason = pod.status?.reason ? [pod.status.reason, pod.status.message].filter(Boolean).join(": ") : "";
  return {
    exitCode: terminated?.exitCode ?? null,
    reason: podReason || (terminated?.reason ?? terminated?.message ?? null),
    killed: Boolean(podReason),
    podName: pod.metadata?.name ?? null,
  };
}

interface TailOptions {
  onLog: AdapterExecutionContext["onLog"];
  stopSignal: { stopped: boolean };
}

/**
 * Stream the container log through the Kubernetes API. Reading a tee'd file off
 * the shared volume goes stale across CephFS clients, and would leave an
 * unredacted transcript there.
 *
 * A follow can end, reset, or fail to open while the container is still running,
 * so it is reopened from the last kubelet timestamp until `stopSignal` says the
 * Job is terminal. A non-follow read, retried if cut short, then collects
 * anything still missing.
 * `sinceTime` has one-second granularity, so lines already taken in that second
 * are counted and skipped when they come back.
 */
export async function tailPodContainerLogs(
  namespace: string,
  podName: string,
  containerName: string,
  opts: TailOptions & { kubeconfigPath?: string },
): Promise<string> {
  const { onLog, stopSignal, kubeconfigPath } = opts;
  const STOP_POLL_MS = 250;
  const DRAIN_AFTER_STOP_MS = 1000;
  const FINAL_READ_IDLE_MS = 10_000;
  const FINAL_READ_CAP_MS = 60_000;
  const FINAL_READ_ATTEMPTS = 3;
  const MAX_BACKOFF_MS = 10_000;

  const logApi = getLogApi(kubeconfigPath);
  const accumulator: string[] = [];
  let sinceSecond: string | undefined;
  let takenInSecond = new Map<string, number>();
  let failures = 0;
  let finalAttempts = 0;

  for (;;) {
    const final = stopSignal.stopped;
    const replayed = new Map(takenInSecond);
    const before = accumulator.length;
    let pending = "";
    let ended = false;
    let complete = false;
    let lastDataAt = Date.now();

    const accept = (raw: string) => {
      const stamped = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\S*Z (.*)$/s.exec(raw);
      const line = stamped ? stamped[2]! : raw;
      if (stamped) {
        const second = `${stamped[1]}Z`;
        // stdout and stderr are stamped separately, so a late line can step
        // back a second: only a forward step resets the replay counts.
        if (!sinceSecond || second > sinceSecond) {
          sinceSecond = second;
          takenInSecond = new Map();
          replayed.clear();
        }
        if (second === sinceSecond) {
          const owed = replayed.get(line) ?? 0;
          if (owed > 0) {
            replayed.set(line, owed - 1);
            return;
          }
          takenInSecond.set(line, (takenInSecond.get(line) ?? 0) + 1);
        }
      }
      accumulator.push(line + "\n");
      void onLog("stdout", line + "\n").catch(() => undefined);
    };

    const stream = new PassThrough();
    stream.setEncoding("utf-8");
    stream.on("data", (chunk: string) => {
      lastDataAt = Date.now();
      const lineParts = (pending + chunk).split("\n");
      pending = lineParts.pop() ?? "";
      lineParts.forEach(accept);
    });
    stream.on("end", () => {
      ended = true;
      complete = true;
    });
    // The client pipes the response into this sink, and `pipe` forwards neither
    // `end` nor `error` when the source fails.
    stream.on("pipe", (source: NodeJS.ReadableStream) => {
      source.once("error", () => {
        ended = true;
      });
    });

    let abortController: AbortController | undefined;
    const openedAt = Date.now();
    void logApi
      .log(namespace, podName, containerName, stream, {
        follow: !final,
        timestamps: true,
        ...(sinceSecond ? { sinceTime: sinceSecond } : {}),
      })
      .then((controller) => {
        abortController = controller;
      })
      .catch((err) => {
        ended = true;
        const message = err instanceof Error ? err.message : String(err);
        void onLog("stderr", `[paperclip] Failed to open log stream for ${podName}: ${message}\n`).catch(() => undefined);
      });

    let stoppedAt = 0;
    while (!ended) {
      if (final) {
        if (Date.now() - lastDataAt >= FINAL_READ_IDLE_MS || Date.now() - openedAt >= FINAL_READ_CAP_MS) break;
      } else if (stopSignal.stopped) {
        // Give kubelet a moment to flush the tail of the buffer.
        stoppedAt ||= Date.now();
        if (Date.now() - stoppedAt >= DRAIN_AFTER_STOP_MS) break;
      }
      await new Promise((r) => setTimeout(r, STOP_POLL_MS));
    }
    try {
      abortController?.abort();
    } catch {
      /* non-fatal */
    }
    stream.removeAllListeners("data");

    if (final) {
      if (!complete) {
        if (++finalAttempts < FINAL_READ_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, 500 * finalAttempts));
          continue;
        }
        void onLog("stderr", `[paperclip] Could not finish reading the log of ${podName}; its last lines may be missing.\n`)
          .catch(() => undefined);
      }
      if (pending) accept(pending);
      return accumulator.join("");
    }
    if (stopSignal.stopped) continue;

    // A partial line is dropped here: the reconnect replays it whole.
    const productive = accumulator.length > before || Date.now() - openedAt >= MAX_BACKOFF_MS;
    failures = productive ? 0 : failures + 1;
    const wakeAt = Date.now() + Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.min(failures, 5));
    while (!stopSignal.stopped && Date.now() < wakeAt) await new Promise((r) => setTimeout(r, STOP_POLL_MS));
  }
}

async function cleanupSecrets(
  namespace: string,
  secretNames: Iterable<string | undefined>,
  kubeconfigPath?: string,
): Promise<void> {
  const names = new Set(
    Array.from(secretNames).filter((name): name is string => Boolean(name)),
  );
  for (const secretName of names) {
    try {
      await withK8sTimeout("Secret delete", getCoreApi(kubeconfigPath).deleteNamespacedSecret({ name: secretName, namespace }));
    } catch {
      // best-effort: the Secret may already have been garbage-collected
    }
  }
}

async function cleanupJob(
  namespace: string,
  jobName: string,
  onLog: AdapterExecutionContext["onLog"],
  secretNames: string[],
  kubeconfigPath?: string,
): Promise<void> {
  try {
    await withK8sTimeout("Job delete", getBatchApi(kubeconfigPath).deleteNamespacedJob({
      name: jobName,
      namespace,
      body: { propagationPolicy: "Background" },
    }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await onLog("stderr", `[paperclip] Warning: failed to cleanup job ${jobName}: ${msg}\n`);
  }
  await cleanupSecrets(namespace, secretNames, kubeconfigPath);
}

/**
 * One-shot, non-follow read of the last `tailLines` of a container's logs via
 * the k8s API (the combined stdout+stderr the kubelet captured). Used to
 * recover the failure cause when a pod exits non-zero but the live follow
 * stream captured nothing useful — a fast crash whose final stderr was dropped
 * by the post-stop drain, or output that only exists on the *previous*
 * (restarted) container instance. Best-effort: returns "" on any error so it
 * can never mask the original failure.
 */
export async function captureContainerLogTail(
  namespace: string,
  podName: string,
  containerName: string,
  opts: { kubeconfigPath?: string; tailLines?: number; previous?: boolean } = {},
): Promise<string> {
  const { kubeconfigPath, tailLines = 80, previous = false } = opts;
  try {
    const logApi = getLogApi(kubeconfigPath);
    const chunks: string[] = [];
    const sink = new PassThrough();
    sink.setEncoding("utf-8");
    sink.on("data", (c: string) => chunks.push(c));
    const drained = new Promise<void>((resolve) => {
      sink.on("end", () => resolve());
      sink.on("error", () => resolve());
    });
    // follow:false → the API returns the buffered tail then closes the stream.
    await withK8sTimeout("Pod log read", logApi.log(namespace, podName, containerName, sink, {
      follow: false,
      tailLines,
      previous,
      pretty: false,
    }));
    // logApi.log resolves once the request is established; the bytes arrive on
    // the sink afterwards. Wait for end, capped so a stuck stream can't hang.
    await Promise.race([drained, new Promise<void>((r) => setTimeout(r, 5000))]);
    return chunks.join("").trim();
  } catch {
    return "";
  }
}

/** Stream logs and await completion for an already-created Job. */
async function streamAndAwaitJob(
  ctx: AdapterExecutionContext,
  jobName: string,
  namespace: string,
  timeoutSec: number,
  graceSec: number,
  kubeconfigPath: string | undefined,
  retainJobs: boolean,
  secretNames: string[],
): Promise<AdapterExecutionResult> {
  const { onLog } = ctx;
  const model = asString(parseObject(ctx.config).model, "").trim().replace(/^openai\//, "");

  let stdout = "";
  let exitCode: number | null = null;
  let jobTimedOut = false;
  let podTerminatedReason: string | null = null;
  let podKilled = false;
  let statusError: string | undefined;
  let jobSucceeded = false;
  // Captured alongside podTerminatedReason so the function-tail error builder
  // can fetch the failed pod's logs (the live `podName` is block-scoped above).
  let terminatedPodName: string | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  const cancelSignal = { cancelled: false };

  try {
    const scheduleTimeoutMs = 120_000;
    const startTimeoutMs = 600_000;
    let podName: string;
    try {
      podName = await waitForPod(namespace, jobName, scheduleTimeoutMs, startTimeoutMs, onLog, kubeconfigPath);
      await onLog("stdout", `[paperclip] Pod running: ${podName}\n`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await onLog("stderr", `[paperclip] Pod scheduling failed: ${msg}\n`);
      return {
        exitCode: null,
        signal: null,
        timedOut: false,
        errorMessage: `Pod scheduling failed: ${msg}`,
        errorCode: "k8s_pod_schedule_failed",
      };
    }

    const completionTimeoutMs = timeoutSec > 0 ? (timeoutSec + graceSec) * 1000 : 0;
    const stopSignal = { stopped: false };

    const issueId = asString(ctx.context.issueId ?? ctx.context.taskId, "").trim();
    let lastLogAt = Date.now();
    let keepaliveJobTerminal = false;
    let consecutiveTerminalReadings = 0;
    keepaliveTimer = setInterval(() => {
      void (async () => {
        if (keepaliveJobTerminal || cancelSignal.cancelled) return;

        // Require two consecutive terminal readings before latching to
        // guard against a stale K8s API cache returning a false terminal
        // status on a single read.
        try {
          const j = await getBatchApi(kubeconfigPath).readNamespacedJob({ name: jobName, namespace });
          const terminal = j.status?.conditions?.some(
            (c) => (c.type === "Complete" || c.type === "Failed") && c.status === "True",
          );
          if (terminal) {
            consecutiveTerminalReadings++;
            if (consecutiveTerminalReadings >= 2) keepaliveJobTerminal = true;
            return;
          }
          consecutiveTerminalReadings = 0;
        } catch {
          return;
        }
        const silenceSec = Math.round((Date.now() - lastLogAt) / 1000);
        void onLog("stdout", `[paperclip] keepalive — job ${jobName} running (${silenceSec}s since last output)\n`).catch(() => {});
      })();
    }, KEEPALIVE_INTERVAL_MS);

    // External cancel poll
    void (async (): Promise<void> => {
      const apiUrl = process.env.PAPERCLIP_API_URL;
      if (!apiUrl || !issueId) return;
      while (!stopSignal.stopped && !cancelSignal.cancelled) {
        await new Promise<void>((resolve) => setTimeout(resolve, KEEPALIVE_INTERVAL_MS));
        if (stopSignal.stopped || cancelSignal.cancelled) break;
        try {
          const apiKey = ctx.authToken ?? "";
          const resp = await fetch(`${apiUrl}/api/issues/${issueId}`, {
            headers: { Authorization: `Bearer ${apiKey}` },
          });
          if (resp.ok) {
            const data = await resp.json() as { status?: string };
            if (typeof data.status === "string" && data.status === "cancelled") {
              cancelSignal.cancelled = true;
              stopSignal.stopped = true;
              try {
                await getBatchApi(kubeconfigPath).deleteNamespacedJob({
                  name: jobName,
                  namespace,
                  body: { propagationPolicy: "Background" },
                });
              } catch { /* best-effort */ }
            }
          }
        } catch { /* non-fatal */ }
      }
    })();

    const wrappedOnLog: typeof onLog = async (stream, chunk) => {
      lastLogAt = Date.now();
      return onLog(stream, chunk);
    };

    // Run the log tail and the job-completion poll in parallel. The grace cap
    // starts only after the log stream exits; starting it here would mark every
    // healthy finite-timeout run as timed out after 30 seconds while still
    // preserving the pod's eventual exit code 0 (BLO-22922).
    const completionPromise = waitForJobCompletion(namespace, jobName, completionTimeoutMs, kubeconfigPath, async (stream, chunk) => {
      if (!stopSignal.stopped) await onLog(stream, chunk);
    })
      .then(
        (r) => { stopSignal.stopped = true; return r; },
        // The log follow reconnects until told to stop, so a failed wait must stop it too.
        (err) => { stopSignal.stopped = true; throw err; },
      );
    const tailPromise = tailPodContainerLogs(namespace, podName, "codex", {
      onLog: wrappedOnLog,
      stopSignal,
      kubeconfigPath,
    });
    const completionGraced = completionWithGrace(
      completionPromise,
      LOG_EXIT_COMPLETION_GRACE_MS,
      tailPromise,
    );
    const [tailSettled, completionSettled] = await Promise.allSettled([
      tailPromise,
      completionGraced,
    ]);
    stdout = tailSettled.status === "fulfilled" ? tailSettled.value : "";
    if (completionSettled.status === "rejected") {
      stopSignal.stopped = true;
      throw completionSettled.reason;
    }
    const completion = completionSettled.value;

    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }

    jobTimedOut = completion.timedOut;
    jobSucceeded = completion.succeeded;
    statusError = completion.statusError;
    if (completion.jobGone) {
      await onLog("stdout", `[paperclip] Job ${jobName} not found (likely TTL-cleaned after completion).\n`);
    }

    const terminatedInfo = await getPodTerminatedInfo(namespace, jobName, kubeconfigPath).catch(async (err: unknown) => {
      // Only the exit code is lost. The timeout and the log are still known.
      const message = err instanceof Error ? err.message : String(err);
      await onLog("stderr", `[paperclip] Could not read the pod of ${jobName}: ${message}\n`).catch(() => undefined);
      return { exitCode: null, reason: null, killed: false, podName: null };
    });
    exitCode = terminatedInfo.exitCode;
    podTerminatedReason = terminatedInfo.reason;
    podKilled = terminatedInfo.killed;
    terminatedPodName = terminatedInfo.podName;
    if (jobTimedOut && exitCode === 0) {
      jobTimedOut = false;
      await onLog(
        "stderr",
        "[paperclip] Ignoring inconsistent timeout marker because the codex container exited successfully.\n",
      );
    }
  } finally {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (!retainJobs) {
      await cleanupJob(namespace, jobName, onLog, secretNames, kubeconfigPath);
    } else {
      // A retained Job must not retain the run's credentials with it.
      await cleanupSecrets(namespace, secretNames, kubeconfigPath);
      await onLog("stdout", `[paperclip] Retaining job ${jobName} for debugging (retainJobs=true)\n`);
    }
  }

  if (cancelSignal.cancelled) {
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorMessage: "Run cancelled",
      errorCode: "cancelled",
    };
  }

  const workspace = parseObject(ctx.context.paperclipWorkspace);
  const result = interpretCodexRun({
    stdout,
    exitCode,
    model: model || null,
    biller: inferOpenAiCompatibleBiller(process.env, null) ?? "openai",
    savedSession: parseObject(ctx.runtime.sessionParams),
    fallbackSessionId: ctx.runtime.sessionId ?? null,
    workspace,
    podTerminatedReason,
    podKilled,
    jobSucceeded,
  });

  if (jobTimedOut) {
    return {
      ...result,
      exitCode,
      timedOut: true,
      errorMessage: `Timed out after ${timeoutSec}s${statusError ? `; the Job status could not be read: ${statusError}` : ""}`,
      errorCode: "timeout",
      errorFamily: null,
      retryNotBefore: null,
      clearSession: false,
    };
  }

  // A pod that died without saying why: read its log once more, non-follow.
  if (result.errorMessage && !stdout.trim() && terminatedPodName) {
    let logTail = await captureContainerLogTail(namespace, terminatedPodName, "codex", { kubeconfigPath });
    logTail ||= await captureContainerLogTail(namespace, terminatedPodName, "codex", { kubeconfigPath, previous: true });
    if (logTail) {
      await onLog("stderr", `[paperclip] recovered pod log tail:\n${logTail}\n`).catch(() => undefined);
      result.errorMessage = `${result.errorMessage}; pod log tail: ${logTail.replace(/\s+/g, " ").slice(-600)}`;
    }
  }
  return result;
}

// Per-agent mutex: serializes guard-check + job-create to prevent TOCTOU races.
const agentCreationMutex = new Map<string, Promise<void>>();

/** Desired (and host-required) skills as name/source pairs for CODEX_HOME/skills. */
async function resolveSkillLinks(config: Record<string, unknown>) {
  const available = await readPaperclipRuntimeSkillEntries(config, moduleDir, skillRoots);
  const desired = new Set([
    ...resolvePaperclipDesiredSkillNames(config, available),
    ...available.filter((entry) => Boolean((entry as { required?: boolean }).required)).map((entry) => entry.key),
  ]);
  return available
    .filter((entry) => desired.has(entry.key))
    .map((entry) => ({ runtimeName: entry.runtimeName, source: entry.source }));
}

/** Governed MCP gateways: the run's own, plus company-managed ones from context. */
export function resolveMcpGateways(ctx: AdapterExecutionContext): { gateways: CodexMcpGateway[]; managedOnly: boolean } {
  const managed = parseObject(ctx.context.paperclipManagedMcp);
  const managedOnly = managed.managedMcpOnly === true;
  const gateways: CodexMcpGateway[] = (ctx.runtimeMcp?.getServers() ?? []).map((server) => ({
    name: server.name,
    endpointPath: server.url,
    bearerToken: server.token,
  }));
  for (const raw of managedOnly && Array.isArray(managed.gateways) ? managed.gateways : []) {
    const gateway = parseObject(raw);
    const name = asString(gateway.name, "").trim();
    const endpointPath = asString(gateway.endpointPath, "").trim();
    const bearerToken = asString(gateway.bearerToken, "").trim();
    if (name && endpointPath && bearerToken && !gateways.some((existing) => existing.name === name)) {
      gateways.push({ name, endpointPath, bearerToken });
    }
  }
  return { gateways, managedOnly };
}

function runSecretNames(job: k8s.V1Job): string[] {
  const jobName = job.metadata?.name ?? "";
  const volumes = job.spec?.template.spec?.volumes ?? [];
  const fromVolumes = ["prompt-secret", CODEX_SECRET_VOLUME_NAME, SHARED_DOC_SECRET_VOLUME_NAME].map(
    (name) => volumes.find((volume) => volume.name === name)?.secret?.secretName,
  );
  const usesEnvSecret = (job.spec?.template.spec?.containers ?? [])
    .flatMap((container) => container.env ?? [])
    .some((entry) => entry.valueFrom?.secretKeyRef?.name === `${jobName}-env`);
  return [...fromVolumes, usesEnvSecret ? `${jobName}-env` : undefined].filter((name): name is string => Boolean(name));
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { config: rawConfig, onLog, onMeta } = ctx;
  const onExternalRuntimeLaunched = (ctx as AdapterExecutionContext & {
    onExternalRuntimeLaunched?: (identity: { jobName: string; jobUid: string }) => Promise<void>;
  }).onExternalRuntimeLaunched;
  const adapterConfig = parseObject(rawConfig);

  // Phase E.2: when paperclip dispatches a heartbeat with a remote/k8s
  // execution target, merge `executionTarget.config` over `adapter_config`.
  // For non-k8s targets (or absent target), effectiveConfig === adapterConfig.
  const {
    config: effectiveConfig,
    workspaceVolumeClaim,
    workspaceMountPath,
    kubeconfigPath,
    labelsFromEnvironment,
  } = await resolveK8sTarget(
    (ctx as unknown as { executionTarget?: unknown }).executionTarget,
    adapterConfig,
  );

  // Replace ctx.config with the merged view so downstream callers
  // (buildJobManifest, buildEnvVars, etc.) read environment-supplied
  // overrides without further plumbing.
  if (effectiveConfig !== adapterConfig) {
    (ctx as unknown as { config: Record<string, unknown> }).config = effectiveConfig;
  }
  if (asString(adapterConfig.kubeconfig, "")) {
    await ctx.onLog(
      "stderr",
      "[paperclip] adapterConfig.kubeconfig is ignored; cluster credentials come from the environment config.\n",
    );
  }

  const config = effectiveConfig;
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 60);
  const retainJobs = asBoolean(config.retainJobs, false);
  const budgetGateResult = await enforceBudgetCapBeforeRun(ctx);
  if (budgetGateResult) return budgetGateResult;

  // TODO(env-config): plumb cross-namespace secret resolution when
  // effectiveConfig.secretsNamespace differs from the Job namespace. Today
  // the adapter only reads secrets from the Job's own namespace, so this
  // task scopes to the merge only — `secretsNamespace` flows into ctx.config
  // and is available to future readers, but no resolver is wired yet.

  const agentId = ctx.agent.id;
  const currentJobIdentity = (ctx as AdapterExecutionContext & {
    externalRuntime?: { jobName?: string | null; jobUid?: string | null };
  }).externalRuntime;
  const runIsolation = readRunIsolationDescriptor(ctx, config);
  // The server's own pod is always read in-cluster, whatever cluster the Job targets.
  const selfPod = await getSelfPodInfo();
  const guardNamespace = asString(config.namespace, "") || selfPod.namespace;

  // Collect run Secrets a control-plane crash left without an owner (BLO-21857).
  await sweepRunSecrets({
    namespace: guardNamespace,
    coreApi: getCoreApi(kubeconfigPath),
    batchApi: getBatchApi(kubeconfigPath),
    onLog,
  });

  // Serialize guard-check + job-create per shared-state slot to prevent TOCTOU
  // races. Shared/malformed isolation keeps the legacy per-agent mutex; isolated
  // mode only narrows it once the server supplied a validated isolation key.
  const guardKey = runIsolation.mode !== "shared" && runIsolation.keyHash
    ? `${agentId}:${runIsolation.keyHash}`
    : agentId;
  const prevLock = agentCreationMutex.get(guardKey) ?? Promise.resolve();
  let releaseLock!: () => void;
  const currentLock = prevLock.then(() => new Promise<void>((resolve) => { releaseLock = resolve; }));
  agentCreationMutex.set(guardKey, currentLock);
  await prevLock;

  try {
    // Guard: shared mode still serializes per agent. Isolated mode may run with
    // other jobs for the same agent only when both sides carry different
    // isolation-key hashes; missing labels fail closed as shared.
    let waitedForConcurrent = false;
    while (true) {
      try {
        const batchApi = getBatchApi(kubeconfigPath);
        const existing = await withK8sTimeout(
          "Kubernetes Job concurrency guard",
          batchApi.listNamespacedJob({
            namespace: guardNamespace,
            labelSelector: `paperclip.io/agent-id=${agentId},paperclip.io/adapter-type=codex_k8s`,
          }),
        );
        const exactCurrentJob = currentJobIdentity?.jobName && currentJobIdentity.jobUid
          ? existing.items.find((j) => (
              j.metadata?.labels?.["paperclip.io/run-id"] === sanitizeLabelValue(ctx.runId)
              && j.metadata?.name === currentJobIdentity.jobName
              && j.metadata?.uid === currentJobIdentity.jobUid
            ))
          : undefined;
        const running = existing.items.filter(
          (j) => !j.status?.conditions?.some((c) => (c.type === "Complete" || c.type === "Failed") && c.status === "True"),
        );
        if (running.length > 0) {
          const competingJobs = running.filter((j) => j !== exactCurrentJob);
          const blockingJobs = competingJobs.filter((j) => {
            if (runIsolation.mode === "shared" || !runIsolation.keyHash) return true;
            const labels = j.metadata?.labels ?? {};
            const existingMode = labels["paperclip.io/isolation-mode"];
            return !["isolated", "run", "workspace"].includes(existingMode ?? "") ||
              labels["paperclip.io/isolation-key-hash"] === runIsolation.keyHash ||
              !labels["paperclip.io/isolation-key-hash"];
          });

          if (blockingJobs.length > 0) {
            if (waitedForConcurrent) {
              const names = blockingJobs.map((j) => j.metadata?.name).join(", ");
              await onLog("stderr", `[paperclip] Concurrent run blocked: existing Job(s) still running for this agent: ${names}\n`);
              return {
                exitCode: null,
                signal: null,
                timedOut: false,
                errorMessage: `Concurrent run blocked: Job ${names} is still running for this agent`,
                errorCode: "k8s_concurrent_run_blocked",
              };
            }
            const names = blockingJobs.map((j) => j.metadata?.name).join(", ");
            await onLog("stdout", `[paperclip] Waiting for concurrent Job(s) to finish before starting: ${names}\n`);
            const concurrentWaitMs = timeoutSec > 0
              ? (timeoutSec + graceSec + 120) * 1000
              : 60 * 60_000;
            await Promise.all(
              blockingJobs.map((j) =>
                waitForJobCompletion(guardNamespace, j.metadata?.name ?? "", concurrentWaitMs, kubeconfigPath, onLog).catch(() => {}),
              ),
            );
            await onLog("stdout", `[paperclip] Concurrent Job(s) done — retrying guard check...\n`);
            waitedForConcurrent = true;
            continue;
          }

        }

        if (exactCurrentJob) {
          const exactJobName = exactCurrentJob.metadata?.name as string;
          await onLog(
            "stdout",
            `[paperclip] Reattaching to persisted K8s Job ${exactJobName} for the current run after adapter restart.\n`,
          );
          return streamAndAwaitJob(
            ctx,
            exactJobName,
            guardNamespace,
            timeoutSec,
            graceSec,
            kubeconfigPath,
            retainJobs,
            runSecretNames(exactCurrentJob),
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await onLog("stderr", `[paperclip] Concurrency guard unreachable — cannot list Jobs: ${msg}\n`);
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          errorMessage: `Concurrency guard unreachable: ${msg}`,
          errorCode: "k8s_concurrency_guard_unreachable",
        };
      }
      break; // no blocking jobs — proceed to job creation
    }

  let skills: Array<{ runtimeName: string; source: string }> = [];
  try {
    skills = await resolveSkillLinks(config);
  } catch (err) {
    await onLog("stderr", `[paperclip] Warning: could not resolve skills: ${err instanceof Error ? err.message : String(err)}\n`);
  }

  const literalEnv = {
    ...selfPod.inheritedEnv,
    ...Object.fromEntries(
      Object.entries(parseObject(config.env)).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
  };
  const providerConfig = await resolveCodexProviderConfig({
    agent: ctx.agent,
    env: literalEnv,
    podEnvNames: new Set([
      ...Object.entries(literalEnv).filter(([, value]) => value).map(([name]) => name),
      ...selfPod.inheritedEnvValueFrom.map((entry) => entry.name),
    ]),
  });

  const { gateways, managedOnly } = resolveMcpGateways(ctx);
  // A claim is the server's own volume only in the same cluster and namespace.
  const serverHoldsDataVolume =
    !kubeconfigPath &&
    guardNamespace === selfPod.namespace &&
    (workspaceVolumeClaim ?? selfPod.pvcClaimName) === selfPod.pvcClaimName;
  const baseArgs = {
    ctx,
    selfPod,
    serverHoldsDataVolume,
    skills,
    providerConfig,
    mcpGateways: gateways,
    managedMcpOnly: managedOnly,
    labelsFromEnvironment,
    ...(workspaceVolumeClaim !== undefined ? { workspaceVolumeClaim } : {}),
    ...(workspaceMountPath !== undefined ? { workspaceMountPath } : {}),
    isolation: runIsolation,
  };
  // Config and context choose these paths, so the server reads on the run's
  // behalf only what the run's own pod can see. This throws when a workspace,
  // isolation or instructions path is not the run's own.
  const { dataMounts } = buildJobManifest(baseArgs);
  const mountRoot = workspaceMountPath ?? SERVER_DATA_ROOT;
  const instructionsRootPath = asString(config.instructionsRootPath, "").trim();
  if (instructionsRootPath && asString(config.instructionsBundleMode, "").trim() === "external") {
    assertVisiblePath("instructionsRootPath", instructionsRootPath, dataMounts, mountRoot);
  }
  // A create or hire stores the path as sent. A relative one counts from the
  // configured cwd, as it does in the bundle API. One that leads to nothing the
  // run may read is skipped with a warning: it was never a request for that file.
  let instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  if (instructionsFilePath && !path.posix.isAbsolute(instructionsFilePath)) {
    const configured = instructionsFilePath;
    const configuredCwd = asString(config.cwd, "").trim();
    if (path.posix.isAbsolute(configuredCwd)) instructionsFilePath = path.posix.resolve(configuredCwd, configured);
    try {
      assertVisiblePath("instructionsFilePath", instructionsFilePath, dataMounts, mountRoot);
    } catch (err) {
      instructionsFilePath = "";
      await onLog("stderr", `[paperclip] Warning: running without instructionsFilePath "${configured}": ${(err as Error).message}\n`);
    }
  }
  const readVisible = (file: string) => readVisibleFile(file, dataMounts);
  let instructionsContent = "";
  // What names the shared docs: the instructions, or the entry file of a bundle
  // that is configured by its root only, which is not part of the prompt.
  let docsSource = { content: "", dir: "" };
  if (instructionsFilePath) {
    assertVisiblePath("instructionsFilePath", instructionsFilePath, dataMounts, mountRoot);
    try {
      instructionsContent = (await readVisible(instructionsFilePath)).trim();
    } catch (err) {
      if (!(err as NodeJS.ErrnoException).code) throw err;
      await onLog("stderr", `[paperclip] Warning: instructionsFilePath not readable: ${instructionsFilePath}\n`);
    }
    docsSource = {
      content: instructionsContent,
      dir: path.posix.isAbsolute(instructionsRootPath) ? instructionsRootPath : path.dirname(instructionsFilePath),
    };
  } else if (instructionsRootPath) {
    const entry = normalizeInstructionsEntryFile(asString(config.instructionsEntryFile, "").trim() || "AGENTS.md");
    try {
      assertVisiblePath("instructionsRootPath", instructionsRootPath, dataMounts, mountRoot);
      docsSource = { content: await readVisible(path.posix.join(instructionsRootPath, entry)), dir: instructionsRootPath };
    } catch (err) {
      await onLog("stderr", `[paperclip] Warning: no shared docs, instructions entry not readable: ${(err as Error).message}\n`);
    }
  }
  const paperclipSharedDocs = docsSource.content
    ? await collectSharedDocs({
        instructions: docsSource.content,
        instructionsDir: docsSource.dir,
        companyDir: path.join(SERVER_DATA_ROOT, "instances", resolvePaperclipInstanceId(), "companies", ctx.agent.companyId),
        sourceCwd: asString(parseObject(ctx.context.paperclipWorkspace).cwd, "") || SERVER_DATA_ROOT,
        read: readVisible,
      })
    : null;
  if (serverHoldsDataVolume) {
    if (selfPod.pvcClaimName) await prepareDataDirs(dataMounts);
  } else {
    await onLog(
      "stderr",
      "[paperclip] This Job does not mount the server's data volume, so checkouts, docs and skills the server prepared are not on it.\n",
    );
  }
  const buildArgs = {
    ...baseArgs,
    ctx: { ...ctx, context: { ...ctx.context, paperclipSharedDocs } },
    instructionsContent: instructionsContent || undefined,
    instructionsFilePath: instructionsFilePath || undefined,
  };
  let built = buildJobManifest(buildArgs);
  const { jobName, namespace, prompt, codexArgs, promptMetrics } = built;
  const { stageRuntimePrompt } = ctx as AdapterExecutionContext & {
    stageRuntimePrompt?: (prompt: string) => Promise<string>;
  };
  // Keep the per-run Secret transport; gzip prompts that exceed the API's
  // decoded Secret data limit instead of dropping any prompt content.
  let promptSecretName: string | undefined;
  let compressedPrompt: Buffer | undefined;
  const promptBytes = Buffer.byteLength(prompt, "utf-8");
  if (stageRuntimePrompt) {
    try {
      const runtimePromptPath = await stageRuntimePrompt(prompt);
      built = buildJobManifest({ ...buildArgs, runtimePromptPath });
    } catch {
      await onLog("stderr", "[paperclip] Failed to prepare the runtime prompt download\n");
      return {
        exitCode: null,
        signal: null,
        timedOut: false,
        errorMessage: "Failed to prepare the runtime prompt download",
        errorCode: "k8s_job_create_failed",
      };
    }
  } else if (promptBytes > LARGE_PROMPT_THRESHOLD_BYTES) {
    if (promptBytes > MAX_PROMPT_SECRET_BYTES) {
      compressedPrompt = await gzipAsync(prompt);
    }
    promptSecretName = `${jobName}-prompt`;
    built = buildJobManifest({
      ...buildArgs,
      promptSecretName,
      ...(compressedPrompt ? { promptSecretGzip: true } : {}),
    });
  }

  const { job } = built;
  if (onMeta) {
    await onMeta({
      adapterType: "codex_k8s",
      command: `kubectl job/${jobName}`,
      cwd: namespace,
      commandArgs: codexArgs,
      commandNotes: [
        `Image: ${job.spec?.template.spec?.containers[0]?.image ?? "unknown"}`,
        `Namespace: ${namespace}`,
        `CODEX_HOME: ${built.codexHome}`,
        `Timeout: ${timeoutSec}s`,
        ...built.commandNotes,
      ],
      prompt,
      promptMetrics,
      context: ctx.context,
    } as Parameters<typeof onMeta>[0]);
  }

  const batchApi = getBatchApi(kubeconfigPath);
  const coreApi = getCoreApi(kubeconfigPath);

  if (promptSecretName && compressedPrompt && compressedPrompt.byteLength > MAX_PROMPT_SECRET_BYTES) {
    const errorMessage = `Prompt Secret exceeds Kubernetes limit: ${promptBytes} raw bytes, ${compressedPrompt.byteLength} gzip bytes, limit ${MAX_PROMPT_SECRET_BYTES} bytes`;
    await onLog("stderr", `[paperclip] ${errorMessage}\n`);
    return { exitCode: null, signal: null, timedOut: false, errorMessage, errorCode: "k8s_job_create_failed" };
  }

  // Every Secret exists before the Job does: the Pod mounts or references them.
  const stringSecret = (kind: string, secret: RunSecret) => ({ kind, name: secret.name, body: { stringData: secret.data } });
  const secrets: Array<{ kind: string; name: string; body: Pick<k8s.V1Secret, "data" | "stringData"> }> = [
    ...(promptSecretName
      ? [{
          kind: "prompt",
          name: promptSecretName,
          body: compressedPrompt
            ? { data: { "prompt.gz": compressedPrompt.toString("base64") } }
            : { stringData: { prompt } },
        }]
      : []),
    ...(built.envSecret ? [stringSecret("env", built.envSecret)] : []),
    stringSecret("codex-config", built.codexConfigSecret),
    ...(built.sharedDocsSecret ? [stringSecret("shared-docs", built.sharedDocsSecret)] : []),
  ];
  const secretNames = secrets.map((secret) => secret.name);
  for (const secret of secrets) {
    try {
      await coreApi.createNamespacedSecret({
        namespace,
        body: {
          apiVersion: "v1",
          kind: "Secret",
          metadata: { name: secret.name, namespace, labels: job.metadata?.labels },
          ...secret.body,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await cleanupSecrets(namespace, secretNames, kubeconfigPath);
      await onLog("stderr", `[paperclip] Failed to create ${secret.kind} Secret: ${msg}\n`);
      return {
        exitCode: null,
        signal: null,
        timedOut: false,
        errorMessage: `Failed to create ${secret.kind} Secret: ${msg}`,
        errorCode: "k8s_job_create_failed",
      };
    }
  }

  let createdJob: k8s.V1Job | undefined;
  try {
    createdJob = await batchApi.createNamespacedJob({ namespace, body: job });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await cleanupSecrets(namespace, secretNames, kubeconfigPath);
    await onLog("stderr", `[paperclip] Failed to create K8s Job: ${msg}\n`);
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorMessage: `Failed to create Kubernetes Job: ${msg}`,
      errorCode: "k8s_job_create_failed",
    };
  }
  const createdJobUid = createdJob.metadata?.uid;
  if (!createdJobUid || !onExternalRuntimeLaunched) {
    await cleanupJob(namespace, jobName, onLog, secretNames, kubeconfigPath);
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorMessage: !createdJobUid
        ? "Created Kubernetes Job did not return a UID"
        : "Paperclip did not provide an external-runtime launch acknowledgment",
      errorCode: "k8s_job_identity_unacknowledged",
    };
  }
  try {
    await onExternalRuntimeLaunched({ jobName, jobUid: createdJobUid });
  } catch (err) {
    await cleanupJob(namespace, jobName, onLog, secretNames, kubeconfigPath);
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorMessage: `External runtime launch acknowledgment failed: ${err instanceof Error ? err.message : String(err)}`,
      errorCode: "k8s_job_identity_unacknowledged",
    };
  }

  // Owner references are the crash-only cleanup backstop. Explicit deletion
  // still runs on all ordinary completion and failure paths.
  for (const secretName of secretNames) {
    try {
      await coreApi.patchNamespacedSecret({
        name: secretName,
        namespace,
        body: [
          {
            op: "add",
            path: "/metadata/ownerReferences",
            value: [
              {
                apiVersion: "batch/v1",
                kind: "Job",
                name: jobName,
                uid: createdJobUid,
                blockOwnerDeletion: false,
              },
            ],
          },
        ] as unknown as k8s.V1Secret,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await onLog(
        "stderr",
        `[paperclip] Warning: failed to set ownerReference on Secret ${secretName}: ${msg}\n`,
      );
    }
  }

    await onLog("stdout", `[paperclip] Created K8s Job: ${jobName} in namespace ${namespace} (deadline: ${timeoutSec > 0 ? `${timeoutSec}s` : "none"})\n`);

    return streamAndAwaitJob(
      ctx,
      jobName,
      namespace,
      timeoutSec,
      graceSec,
      kubeconfigPath,
      retainJobs,
      secretNames,
    );
  } finally {
    releaseLock();
    if (agentCreationMutex.get(guardKey) === currentLock) {
      agentCreationMutex.delete(guardKey);
    }
  }
}
