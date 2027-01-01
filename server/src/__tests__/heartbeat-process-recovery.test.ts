import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, asc, eq, or, inArray, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  PROCESS_LOST_LIVENESS_NULL_METRIC,
  PROCESS_LOST_TOTAL_METRIC,
  HEARTBEAT_RUN_FAILED_METRIC,
  EXTERNAL_RUNTIME_RESERVATION_RELEASE_PENDING_OLDEST_AGE_METRIC,
  __resetMetricsForTest,
  getMetricsRegistry,
  renderMetrics,
} from "../services/metrics.js";
import {
  activityLog,
  agents,
  agentTaskSessions,
  agentWakeupRequests,
  budgetPolicies,
  companySecretBindings,
  companySecrets,
  companySkills,
  companies,
  costEvents,
  documentAnnotationAnchorSnapshots,
  documentAnnotationComments,
  documentAnnotationThreads,
  createDb,
  documentRevisions,
  documents,
  environmentLeases,
  environments,
  executionWorkspaces,
  externalRuntimeReservations,
  githubCommitStatusDeliveries,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issueLabels,
  issuePlanDecompositions,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issueTreeHoldMembers,
  issueTreeHolds,
  issueWorkProducts,
  issues,
  labels,
  projects,
  projectWorkspaces,
  toolMcpGatewayTokens,
  toolMcpGateways,
  toolProfiles,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { runningProcesses } from "../adapters/index.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { logger } from "../middleware/logger.js";
import { cleanupHeartbeatTestState } from "./helpers/cleanup-heartbeat-test-state.js";
const mockTelemetryClient = vi.hoisted(() => ({ track: vi.fn() }));
const mockTrackAgentFirstHeartbeat = vi.hoisted(() => vi.fn());
const mockTerminateLocalService = vi.hoisted(() => vi.fn());
const mockReleaseRuntimeServicesForRun = vi.hoisted(() => vi.fn());
const mockGithubHasReviewerEvidenceForPr = vi.hoisted(() => vi.fn());
const mockGithubGetPullRequestGate = vi.hoisted(() => vi.fn());
const mockAdapterExecute = vi.hoisted(() =>
  vi.fn<
    (ctx: {
      runId: string;
      externalRuntime?: {
        reservationId: string;
        slotId: number;
        jobName?: string | null;
        jobUid?: string | null;
      };
      onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
    }) => Promise<{
      exitCode: number;
      signal: string | null;
      timedOut: boolean;
      errorCode?: string;
      errorFamily?: string;
      errorMessage: string | null;
      summary?: string;
      provider: string;
      model: string;
      resultJson?: Record<string, unknown>;
    }>
  >(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Recovered stranded heartbeat work.",
    resultJson: { summary: "Recovered stranded heartbeat work." },
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => mockTelemetryClient,
}));

vi.mock("../services/github-app-auth.ts", async () => {
  const actual = await vi.importActual<typeof import("../services/github-app-auth.ts")>(
    "../services/github-app-auth.ts",
  );
  return {
    ...actual,
    githubGetPullRequestGate: mockGithubGetPullRequestGate,
    githubHasReviewerEvidenceForPr: mockGithubHasReviewerEvidenceForPr,
  };
});

const mockListLiveAgentJobRunIds = vi.hoisted(() =>
  vi.fn<() => Promise<Set<string> | null>>(async () => null),
);
const mockDeleteAgentJobsForRun = vi.hoisted(() =>
  vi.fn<(identity: { runId: string; agentId: string; name: string; uid: string }) => Promise<"deleted" | "missing" | "mismatch" | null>>(
    async () => "deleted",
  ),
);
const mockDeleteAgentJobsByRunId = vi.hoisted(() =>
  vi.fn<(runId: string) => Promise<number | null>>(async () => 1),
);
const mockListManagedAgentJobs = vi.hoisted(() =>
  vi.fn<() => Promise<Array<{
    phase: "active" | "succeeded" | "failed";
    reason: string | null;
    message: string | null;
    runId: string | null;
    agentId: string | null;
    name: string;
    uid: string;
    createdAt: Date | null;
  }> | null>>(async () => null),
);
const mockHasActiveJobForAgent = vi.hoisted(() =>
  vi.fn<(agentId: string) => Promise<boolean>>(async () => false),
);
const mockListAgentJobRunStatuses = vi.hoisted(() =>
  vi.fn<
    () => Promise<
      Map<
        string,
        {
          phase: "active" | "succeeded" | "failed";
          reason?: string | null;
          message?: string | null;
          name?: string | null;
          uid?: string | null;
        }
      > | null
    >
  >(async () => null),
);
const mockReadAgentJobRunStatusByName = vi.hoisted(() =>
  vi.fn<
    (name: string) => Promise<
      | {
          phase: "active" | "succeeded" | "failed";
          reason?: string | null;
          message?: string | null;
          name?: string | null;
          uid?: string | null;
        }
      | {
          phase: "missing";
          reason: "NotFound";
          message?: string | null;
          name: string;
        }
      | null
    >
  >(async () => null),
);
const mockListManagedAgentPods = vi.hoisted(() =>
  vi.fn<() => Promise<Array<Record<string, unknown>> | null>>(async () => null),
);
const mockDeleteAgentPodExact = vi.hoisted(() =>
  vi.fn<(identity: { name: string; uid: string; runId: string; agentId: string }) =>
    Promise<"deleted" | "missing" | "mismatch" | null>>(async () => "deleted"),
);
vi.mock("../services/k8s-job-liveness.ts", () => ({
  listLiveAgentJobRunIds: mockListLiveAgentJobRunIds,
  listAgentJobRunStatuses: mockListAgentJobRunStatuses,
  listManagedAgentJobs: mockListManagedAgentJobs,
  listManagedAgentPods: mockListManagedAgentPods,
  deleteAgentPodExact: mockDeleteAgentPodExact,
  // BLO-20251: this mock is an exhaustive stub (no `...actual` spread), so any
  // new export the reaper calls must be listed or it arrives as `undefined` and
  // the call throws. "unknown" = no pod-CPU evidence, which is the fail-closed
  // branch that keeps the hard-stale kill these tests assert on.
  probeAgentPodActivity: vi.fn(async () => "unknown" as const),
  // BLO-30087: the two silence bounds now live in this module so the stale-lock
  // sweeper resolves the same values as the reaper. They are plain numbers, not
  // functions, and an `undefined` here is silently poisonous rather than loud:
  // every `silentMs >= undefined` is false, so the hard-stale kill these tests
  // assert on would simply never fire.
  AGENT_POD_HARD_STALE_MS: 45 * 60 * 1000,
  AGENT_POD_BUSY_MAX_STALE_MS: 4 * 45 * 60 * 1000,
  indexUniqueAgentJobRunStatuses: (jobs: Array<{
    runId: string | null;
    name: string;
    uid: string;
  }>) => {
    const grouped = new Map<string, typeof jobs>();
    for (const job of jobs) {
      if (!job.runId) continue;
      grouped.set(job.runId, [...(grouped.get(job.runId) ?? []), job]);
    }
    return new Map(
      [...grouped.entries()]
        .filter(([, candidates]) => candidates.length === 1)
        .map(([runId, candidates]) => [runId, candidates[0]]),
    );
  },
  matchExactAgentJob: (jobs: Array<{
    runId: string | null;
    agentId: string | null;
    name: string;
    uid: string;
  }>, identity: { runId: string; agentId: string; name: string; uid: string }) => {
    const candidates = jobs.filter((job) => job.runId === identity.runId);
    const exact = candidates.filter((job) =>
      job.agentId === identity.agentId && job.name === identity.name && job.uid === identity.uid
    );
    if (candidates.length === 1 && exact.length === 1) return { kind: "exact", job: exact[0] };
    if (candidates.length === 0) return { kind: "missing" };
    return { kind: "ambiguous", jobs: candidates };
  },
  readAgentJobRunStatusByName: mockReadAgentJobRunStatusByName,
  deleteAgentJobExact: mockDeleteAgentJobsForRun,
  deleteAgentJobsForRun: mockDeleteAgentJobsByRunId,
  hasActiveJobForAgent: mockHasActiveJobForAgent,
  classifyAgentJobFailureErrorCode: (diagnostics: {
    containers?: Array<{ kind?: string | null; exitCode?: number | null; reason?: string | null }>;
  } | null) => {
    const failedApps = diagnostics?.containers?.filter(
      (entry) => entry.kind === "app" && (entry.exitCode ?? 0) !== 0,
    ) ?? [];
    if (failedApps.some((entry) => entry.reason?.toLowerCase() === "oomkilled")) {
      return "oom_killed";
    }
    return failedApps.some((entry) => entry.exitCode === 137) ? "exit_137" : null;
  },
}));
vi.mock("../services/local-service-supervisor.js", async () => {
  const actual = await vi.importActual<typeof import("../services/local-service-supervisor.js")>(
    "../services/local-service-supervisor.js",
  );
  mockTerminateLocalService.mockImplementation(actual.terminateLocalService);
  return {
    ...actual,
    terminateLocalService: mockTerminateLocalService,
  };
});

vi.mock("../services/workspace-runtime.ts", async () => {
  const actual = await vi.importActual<typeof import("../services/workspace-runtime.ts")>(
    "../services/workspace-runtime.ts",
  );
  mockReleaseRuntimeServicesForRun.mockImplementation(actual.releaseRuntimeServicesForRun);
  return { ...actual, releaseRuntimeServicesForRun: mockReleaseRuntimeServicesForRun };
});

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return {
    ...actual,
    trackAgentFirstHeartbeat: mockTrackAgentFirstHeartbeat,
  };
});

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

import {
  INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
  INTERACTION_CONTINUATION_INFRA_WAKE_REASON,
  STALLED_COALESCE_BYPASS_SNAPSHOT_KEY,
  heartbeatService,
  type HeartbeatEnvironmentRuntime,
  mergeCoalescedContextSnapshot,
  redactDetectedSuccessfulRunProgressSummaryForBoard,
  shouldScheduleAutomaticRunRetry,
} from "../services/heartbeat.ts";
import { setPluginEventBus, setPluginEventOutboxDb } from "../services/activity-log.js";
import { pollOnce as drainPluginEventOutbox } from "../services/plugin-event-outbox.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import {
  clearHeartbeatRunRuntimeStatus,
  getHeartbeatRunRuntimeStatus,
  setHeartbeatRunRuntimeStatus,
} from "../services/heartbeat-run-runtime-status.js";
import {
  readHotRestartIntent,
  resolveHotRestartReportPath,
  writeHotRestartIntent,
} from "../services/hot-restart.ts";
import { loadConfig } from "../config.js";
import { secretService } from "../services/secrets.ts";
import {
  SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_NOTICE_BODY,
  SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_BODY,
  SUCCESSFUL_RUN_MISSING_STATE_REASON,
} from "../services/recovery/index.ts";
import { ISSUE_ASSIGNMENT_RECOVERY_PER_AGENT_SWEEP_LIMIT } from "../services/recovery/service.ts";
import { withAgentStartLock } from "../services/agent-start-lock.js";
import type { PluginEventBus, ScopedPluginEventBus } from "../services/plugin-event-bus.js";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import {
  UNMANAGED_BACKGROUND_TASK_LIVENESS_REASON,
  UNMANAGED_BACKGROUND_TASK_STOP_REASON,
} from "@paperclipai/adapter-utils/server-utils";
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const defaultRecoveryActionMaxAttempts = loadConfig().recoveryActionMaxAttempts;

const allowPenstockGate = {
  checkAdapter: async () => ({ allow: true as const }),
  _resetForTesting: () => {},
};

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat recovery tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function spawnAliveProcess() {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
}

function isPidAlive(pid: number | null | undefined) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isPidAlive(pid);
}

// BLO-35940: a deadlocked sweep never settles, so any bound separates it from a
// healthy one; this one is half of `testTimeout` (60s in vitest.config.ts) so the
// assertions after the race still run, and ~8x the 3.5s the passing test measured.
const SHARED_SWEEP_SETTLE_BOUND_MS = 30_000;

async function waitForRunToSettle(
  heartbeat: ReturnType<typeof heartbeatService>,
  runId: string,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await heartbeat.getRun(runId);
    if (!run || (run.status !== "queued" && run.status !== "running")) {
      await heartbeat.drainInFlightExecutions(timeoutMs);
      return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return heartbeat.getRun(runId);
}

/**
 * Poll `read()` until it returns a truthy value, then return it.
 *
 * THE DEFAULT BUDGET IS DERIVED, NOT CHOSEN (PEN-6608):
 *  - UPPER bound. `server/vitest.config.ts` sets `testTimeout: 60_000`, and **no test in this
 *    file overrides it**, so any budget >= 60_000 can never expire — vitest kills the test
 *    first and the throw below becomes unreachable. On the observed failure
 *    (Blockcast/paperclip#3734, `General tests (server 1/6)`, run 43309857755) the test spent
 *    43,486 ms, of which ~40,500 ms was everything *except* this helper, leaving ~19,500 ms.
 *  - LOWER bound. 3_000 ms was measured insufficient on that run. The same test costs
 *    ~15,300 ms idle, i.e. runner contention stretches these tests ~2.8x.
 *  => 15_000 is the largest budget that still expires BEFORE the 60 s harness deadline under
 *     the worst contention actually observed (40.5s + 15s = 55.5s), with ~4.5 s to spare.
 *
 * ON EXPIRY THIS THROWS. It previously returned `null`, which surfaced at the caller's next
 * line as a bare `expected null to be truthy` — naming neither this helper nor its deadline,
 * so a contention-driven budget miss was indistinguishable from a logic regression in the
 * subject under test.
 */
async function waitForValue<T>(
  read: () => Promise<T | null | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let polls = 0;
  for (;;) {
    const latest = await read();
    polls += 1;
    if (latest) return latest;
    if (Date.now() >= deadline) {
      const source = read.toString().replace(/\s+/g, " ");
      const awaiting =
        source.length > 400 ? `${source.slice(0, 400)}… (truncated)` : source;
      throw new Error(
        `waitForValue: polled ${polls}x over ${Date.now() - startedAt}ms ` +
          `(budget ${timeoutMs}ms) and the value never became truthy. This is a ` +
          `POLLING-BUDGET EXPIRY, not a failed assertion about the subject under test. ` +
          `Awaiting: ${awaiting}. If this value legitimately needs longer, raise this ` +
          `call's timeoutMs — but keep it under the 60_000ms vitest testTimeout, or vitest ` +
          `kills the test first and this message is never printed.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForHeartbeatIdle(
  db: ReturnType<typeof createDb>,
  timeoutMs = 3_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const runs = await db
      .select({
        status: heartbeatRuns.status,
      })
      .from(heartbeatRuns);
    if (!runs.some((run) => run.status === "queued" || run.status === "running")) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function spawnOrphanedProcessGroup() {
  const leader = spawn(
    process.execPath,
    [
      "-e",
      [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        "process.stdout.write(String(child.pid));",
        "setTimeout(() => process.exit(0), 25);",
      ].join(" "),
    ],
    {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );

  let stdout = "";
  leader.stdout?.on("data", (chunk) => {
    stdout += String(chunk);
  });

  await new Promise<void>((resolve, reject) => {
    leader.once("error", reject);
    leader.once("exit", () => resolve());
  });

  const descendantPid = Number.parseInt(stdout.trim(), 10);
  if (!Number.isInteger(descendantPid) || descendantPid <= 0) {
    throw new Error(`Failed to capture orphaned descendant pid from detached process group: ${stdout}`);
  }

  return {
    processPid: leader.pid ?? null,
    processGroupId: leader.pid ?? null,
    descendantPid,
  };
}

describeEmbeddedPostgres("heartbeat orphaned process recovery", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  const heartbeatServices = new Set<ReturnType<typeof heartbeatService>>();
  const createHeartbeat = (options?: Parameters<typeof heartbeatService>[1]) => {
    const service = heartbeatService(db, options);
    heartbeatServices.add(service);
    return service;
  };
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let emittedPluginEvents: PluginEvent[] = [];
  let fakeEventBus!: PluginEventBus;
  const drainOutbox = async () => {
    // publishPluginDomainEvent enqueues to the outbox; drain it through the
    // fake bus so emittedPluginEvents reflects what plugins would receive.
    while ((await drainPluginEventOutbox(db, fakeEventBus)) > 0) {
      /* keep draining */
    }
  };
  const childProcesses = new Set<ChildProcess>();
  const cleanupPids = new Set<number>();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-recovery-");
    db = createDb(tempDb.connectionString);
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const noopScopedBus: ScopedPluginEventBus = {
      subscribe: vi.fn(),
      emit: vi.fn(async () => ({ errors: [] })),
      clear: vi.fn(),
    };
    fakeEventBus = {
      emit: vi.fn(async (event: PluginEvent) => {
        emittedPluginEvents.push(event);
        return { errors: [] };
      }),
      forPlugin: vi.fn(() => noopScopedBus),
      clearPlugin: vi.fn(),
      subscriptionCount: vi.fn(() => 0),
    } satisfies PluginEventBus;
    setPluginEventBus(fakeEventBus);
    // Plugin domain events are now enqueued to the outbox; the worker-tier
    // poller is the sole emitter. Wire the outbox db so publishPluginDomainEvent
    // persists, and drain via pollOnce() before asserting emitted events.
    setPluginEventOutboxDb(db);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    emittedPluginEvents = [];
    const localServiceSupervisor = await vi.importActual<typeof import("../services/local-service-supervisor.js")>(
      "../services/local-service-supervisor.js",
    );
    mockTerminateLocalService.mockImplementation(localServiceSupervisor.terminateLocalService);
    mockHasActiveJobForAgent.mockImplementation(async () => false);
    mockGithubHasReviewerEvidenceForPr.mockResolvedValue({ found: false });
    mockGithubGetPullRequestGate.mockResolvedValue({ state: "open", merged: false });
    mockAdapterExecute.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "Recovered stranded heartbeat work.",
      resultJson: { summary: "Recovered stranded heartbeat work." },
      provider: "test",
      model: "test-model",
    }));
    runningProcesses.clear();
    for (const child of childProcesses) {
      child.kill("SIGKILL");
    }
    childProcesses.clear();
    for (const pid of cleanupPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Ignore already-dead cleanup targets.
      }
    }
    cleanupPids.clear();
    const servicesToDrain = [...heartbeatServices];
    await cleanupHeartbeatTestState(db, {
      async drainInFlightExecutions(timeoutMs) {
        await Promise.all(servicesToDrain.map((service) => service.drainInFlightExecutions(timeoutMs)));
      },
    });
    heartbeatServices.clear();
    heartbeatServices.add(heartbeat);
  });

  afterAll(async () => {
    for (const child of childProcesses) {
      child.kill("SIGKILL");
    }
    childProcesses.clear();
    for (const pid of cleanupPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Ignore already-dead cleanup targets.
      }
    }
    cleanupPids.clear();
    runningProcesses.clear();
    await tempDb?.cleanup();
  }, 120_000);

  async function seedRunFixture(input?: {
    adapterType?: string;
    agentStatus?: "paused" | "idle" | "running";
    runStatus?: "running" | "queued" | "interrupted" | "failed";
    processPid?: number | null;
    processGroupId?: number | null;
    processLossRetryCount?: number;
    includeIssue?: boolean;
    runErrorCode?: string | null;
    runError?: string | null;
    externalRunId?: string | null;
    lastOutputAt?: Date | null;
    contextSnapshot?: Record<string, unknown>;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const issueId = randomUUID();
    const now = new Date("2026-03-19T00:00:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: input?.agentStatus ?? "paused",
      adapterType: input?.adapterType ?? "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: input?.includeIssue === false ? {} : { issueId },
      status: "claimed",
      runId,
      claimedAt: now,
    });

    // Default lastOutputAt to "real now" so external-lifecycle staleness
    // checks (15-min window in heartbeat.ts) treat the seeded run as
    // currently active. Tests that want to exercise the staleness path can
    // pass an older Date explicitly.
    const lastOutputAt = input?.lastOutputAt === undefined ? new Date() : input.lastOutputAt;

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: input?.runStatus ?? "running",
      wakeupRequestId,
      contextSnapshot: input?.includeIssue === false
        ? input?.contextSnapshot ?? {}
        : { ...(input?.contextSnapshot ?? {}), issueId },
      processPid: input?.processPid ?? null,
      processGroupId: input?.processGroupId ?? null,
      processLossRetryCount: input?.processLossRetryCount ?? 0,
      errorCode: input?.runErrorCode ?? null,
      error: input?.runError ?? null,
      externalRunId: input?.externalRunId ?? null,
      startedAt: now,
      createdAt: now,
      updatedAt: new Date("2026-03-19T00:00:00.000Z"),
      lastOutputAt,
    });

    if (input?.includeIssue !== false) {
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Recover local adapter after lost process",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        checkoutRunId: runId,
        executionRunId: runId,
        responsibleUserId: "responsible-user",
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
      });
    }

    return { companyId, agentId, runId, wakeupRequestId, issueId };
  }

  // BLO-21525: shape for the zero-row hand-off at the shutdown and orphan
  // reaper call sites. A retry already exists for the run, so
  // `enqueueProcessLossRetry` adopts it with `issueLockOwnedByRetry: false`
  // (the queued retry owns no lock). The run also holds a SIBLING issue lock,
  // which the retry never takes over. Both locks must be released; the
  // pre-BLO-20822 `if (!retry)` guard skipped the release and left both
  // pointing at the terminal run.
  async function seedAdoptedRetryAndSiblingLock(input: { companyId: string; agentId: string; runId: string }) {
    const siblingIssueId = randomUUID();
    const issuePrefix = `T${input.companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(issues).values({
      id: siblingIssueId,
      companyId: input.companyId,
      title: "Sibling issue locked by the same run",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: input.agentId,
      checkoutRunId: input.runId,
      executionRunId: input.runId,
      responsibleUserId: "responsible-user",
      issueNumber: 2,
      identifier: `${issuePrefix}-2`,
    });
    const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, input.runId)).then((rows) => rows[0]!);
    const retryRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: retryRunId,
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      retryOfRunId: input.runId,
      contextSnapshot: { ...(run.contextSnapshot as Record<string, unknown>), wakeReason: "process_lost_retry", retryOfRunId: input.runId },
    });
    return { siblingIssueId, retryRunId };
  }

  async function expectIssueLockReleased(issueId: string) {
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.executionRunId).toBeNull();
    expect(issue?.checkoutRunId).toBeNull();
  }

  async function seedAdapterInvokeEvent(input: {
    companyId: string;
    agentId: string;
    runId: string;
    createdAt?: Date;
  }) {
    await db.insert(heartbeatRunEvents).values({
      companyId: input.companyId,
      agentId: input.agentId,
      runId: input.runId,
      seq: 1,
      eventType: "adapter.invoke",
      stream: "system",
      level: "info",
      message: "adapter invocation",
      payload: {},
      // Same instant as the seeded run row: launch is a liveness signal, so a
      // wall-clock default would make every seeded run look just-launched.
      createdAt: input.createdAt ?? new Date("2026-03-19T00:00:00.000Z"),
    });
  }

  async function seedLaunchedReservation(input: {
    companyId: string;
    agentId: string;
    runId: string;
    slotId?: number;
    jobName?: string;
    jobUid?: string;
    // PEN-3640: the stuck-skip diagnostic gates on `updatedAt` (time spent
    // refused), not `reservedAt` (time the run has existed). Overridable so a
    // test can drive the two clocks apart.
    reservedAt?: Date;
    updatedAt?: Date;
  }) {
    const jobName = input.jobName ?? `agent-job-${input.runId.slice(0, 8)}`;
    const jobUid = input.jobUid ?? `uid-${input.runId}`;
    const now = new Date("2026-03-19T00:01:00.000Z");
    const reservedAt = input.reservedAt ?? now;
    return db
      .insert(externalRuntimeReservations)
      .values({
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        slotId: input.slotId ?? 0,
        state: "launched",
        expectedJobName: jobName,
        jobName,
        jobUid,
        isolationMode: "shared",
        isolationKey: `agent-shared:${input.agentId}`,
        isolationBoundAt: now,
        reservedAt,
        launchingAt: reservedAt,
        launchedAt: reservedAt,
        createdAt: reservedAt,
        updatedAt: input.updatedAt ?? reservedAt,
      })
      .returning()
      .then((rows) => rows[0]);
  }

  async function seedEnvironmentLeaseFixture(input: {
    companyId: string;
    runId: string;
    issueId: string;
    provider?: string;
    // PEN-3674: lets a test state the lease's age as the thing under test
    // rather than inherit it from the fixed `now` below. The default is ~6
    // months in the past, so it clears the launch grace — but only by accident
    // of the calendar, which is exactly why the grace tests set this
    // explicitly instead of leaning on the default.
    acquiredAt?: Date;
    // PEN-3674: `last_used_at` is refreshed mid-setup by `updateLeaseMetadata`,
    // so the sweep judges against the NEWER of the two. Defaults to
    // `acquiredAt` — matching `acquireForRun`, which sets both to now — so a
    // test that says nothing here gets the un-refreshed lease.
    lastUsedAt?: Date;
  }) {
    const leaseId = randomUUID();
    const now = new Date("2026-03-19T00:00:00.000Z");
    const acquiredAt = input.acquiredAt ?? now;
    const lastUsedAt = input.lastUsedAt ?? acquiredAt;
    const existingLocalEnvironment = await db
      .select({ id: environments.id })
      .from(environments)
      .where(eq(environments.driver, "local"))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    const environmentId = existingLocalEnvironment?.id ?? randomUUID();

    if (!existingLocalEnvironment) {
      await db.insert(environments).values({
        id: environmentId,
        name: "Local test environment",
        driver: "local",
        status: "active",
        config: {},
        metadata: null,
      });
    }

    await db.insert(environmentLeases).values({
      id: leaseId,
      companyId: input.companyId,
      environmentId,
      issueId: input.issueId,
      heartbeatRunId: input.runId,
      status: "active",
      leasePolicy: "ephemeral",
      provider: input.provider ?? "local",
      providerLeaseId: null,
      acquiredAt,
      lastUsedAt,
      metadata: {
        driver: "local",
      },
      createdAt: now,
      updatedAt: now,
    });

    return { environmentId, leaseId };
  }

  it("does not reap active adapter executions started by another heartbeat service instance", async () => {
    let releaseAdapter: (() => void) | null = null;
    const adapterStarted = new Promise<void>((resolve) => {
      mockAdapterExecute.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((release) => {
          releaseAdapter = release;
        });
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          errorMessage: null,
          summary: "Remote run completed.",
          resultJson: { summary: "Remote run completed." },
          provider: "test",
          model: "test-model",
        };
      });
    });

    const { runId, wakeupRequestId } = await seedRunFixture({
      adapterType: "openclaw_gateway",
      agentStatus: "idle",
      runStatus: "queued",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
    });
    const executorHeartbeat = createHeartbeat();
    const reaperHeartbeat = createHeartbeat();

    await executorHeartbeat.resumeQueuedRuns();
    await Promise.race([
      adapterStarted,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("Timed out waiting for adapter execution to start")), 3_000);
      }),
    ]);

    await db
      .update(heartbeatRuns)
      .set({
        updatedAt: new Date("2026-03-19T00:00:00.000Z"),
      })
      .where(eq(heartbeatRuns.id, runId));

    const result = await reaperHeartbeat.reapOrphanedRuns({ staleThresholdMs: 1 });
    expect(result).toEqual({ reaped: 0, runIds: [] });

    const activeRun = await reaperHeartbeat.getRun(runId);
    expect(activeRun?.status).toBe("running");
    expect(activeRun?.errorCode).toBeNull();

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("claimed");

    if (!releaseAdapter) throw new Error("Adapter release handle was not captured");
    releaseAdapter();
    const settledRun = await waitForRunToSettle(executorHeartbeat, runId, 5_000);
    expect(settledRun?.status).toBe("succeeded");
  });

  async function seedPrelaunchReservation(input: {
    companyId: string;
    agentId: string;
    runId: string;
    state?: "reserved" | "launching";
    isolationMode?: "pending" | "shared";
    expectedJobName?: string | null;
    reservedAt: Date;
  }) {
    const isolationMode = input.isolationMode ?? "pending";
    return db
      .insert(externalRuntimeReservations)
      .values({
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        slotId: 0,
        state: input.state ?? "reserved",
        isolationMode,
        isolationKey:
          isolationMode === "shared" ? `agent-shared:${input.agentId}` : `pending:${input.runId}`,
        isolationBoundAt: input.reservedAt,
        reservedAt: input.reservedAt,
        launchingAt: input.state === "launching" ? input.reservedAt : null,
        expectedJobName: input.expectedJobName ?? null,
        createdAt: input.reservedAt,
        updatedAt: input.reservedAt,
      })
      .returning()
      .then((rows) => rows[0]);
  }

  async function seedStrandedIssueFixture(input: {
    status: "todo" | "in_progress";
    runStatus: "failed" | "timed_out" | "cancelled" | "succeeded";
    retryReason?: "assignment_recovery" | "issue_continuation_needed" | "execution_review_participant_recovery" | "session_unavailable" | "zero_token_session_reset" | null;
    runSource?: string | null;
    assignToUser?: boolean;
    activePauseHold?: boolean;
    livenessState?: "completed" | "advanced" | "plan_only" | "empty_response" | "blocked" | "failed" | "needs_followup" | null;
    runErrorCode?: string | null;
    runError?: string | null;
    resultJson?: Record<string, unknown> | null;
    monitorNextCheckAt?: Date | null;
    runUsageJson?: Record<string, unknown> | null;
    adapterType?: string;
    agentStatus?: "idle" | "error";
    scheduledRetryAttempt?: number;
    runContextExtra?: Record<string, unknown>;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const rootIssueId = randomUUID();
    const issueId = randomUUID();
    const now = new Date("2026-03-19T00:00:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: input.agentStatus ?? "idle",
      errorReason: input.agentStatus === "error" ? input.runError ?? "run failed before issue advanced" : null,
      adapterType: input.adapterType ?? "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: input.retryReason === "assignment_recovery" ? "issue_assignment_recovery" : "issue_assigned",
      payload: { issueId },
      status: input.runStatus === "cancelled" ? "cancelled" : "failed",
      runId,
      claimedAt: now,
      finishedAt: new Date("2026-03-19T00:05:00.000Z"),
      error: input.runStatus === "succeeded"
        ? null
        : ("runError" in input ? input.runError : "run failed before issue advanced"),
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: input.runStatus,
      wakeupRequestId,
      contextSnapshot: {
        issueId,
        taskId: issueId,
        adapterType: input.adapterType ?? "codex_local",
        wakeReason: input.retryReason === "assignment_recovery"
          ? "issue_assignment_recovery"
          : input.retryReason ?? "issue_assigned",
        ...(input.retryReason ? { retryReason: input.retryReason } : {}),
        ...(input.runContextExtra ?? {}),
        ...(input.runSource ? { source: input.runSource } : {}),
      },
      startedAt: now,
      finishedAt: new Date("2026-03-19T00:05:00.000Z"),
      updatedAt: new Date("2026-03-19T00:05:00.000Z"),
      errorCode: input.runStatus === "succeeded"
        ? null
        : ("runErrorCode" in input ? input.runErrorCode : "process_lost"),
      error: input.runStatus === "succeeded"
        ? null
        : ("runError" in input ? input.runError : "run failed before issue advanced"),
      livenessState: input.livenessState ?? null,
      resultJson: input.resultJson ?? null,
      usageJson: input.runUsageJson ?? null,
      scheduledRetryAttempt: input.scheduledRetryAttempt ?? 0,
    });

    await db.insert(issues).values([
      ...(input.activePauseHold
        ? [{
          id: rootIssueId,
          companyId,
          title: "Paused recovery root",
          status: "todo",
          priority: "medium",
          responsibleUserId: "responsible-user",
          issueNumber: 1,
          identifier: `${issuePrefix}-1`,
        }]
        : []),
      {
        id: issueId,
        companyId,
        parentId: input.activePauseHold ? rootIssueId : null,
        title: "Recover stranded assigned work",
        status: input.status,
        priority: "medium",
        assigneeAgentId: input.assignToUser ? null : agentId,
        assigneeUserId: input.assignToUser ? "user-1" : null,
        checkoutRunId: input.status === "in_progress" ? runId : null,
        executionRunId: null,
        monitorNextCheckAt: input.monitorNextCheckAt ?? null,
        responsibleUserId: "responsible-user",
        issueNumber: input.activePauseHold ? 2 : 1,
        identifier: `${issuePrefix}-${input.activePauseHold ? 2 : 1}`,
        startedAt: input.status === "in_progress" ? now : null,
      },
    ]);

    if (input.activePauseHold) {
      await db.insert(issueTreeHolds).values({
        companyId,
        rootIssueId,
        mode: "pause",
        status: "active",
        reason: "pause recovery subtree",
        releasePolicy: { strategy: "manual" },
      });
    }

    return { companyId, agentId, runId, wakeupRequestId, issueId, rootIssueId };
  }

  async function seedInReviewParticipantRunFixture(input?: {
    wakeReason?: string;
    retryReason?: string | null;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const issueId = randomUUID();
    const stageId = randomUUID();
    const now = new Date("2026-03-19T00:00:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const wakeReason = input?.wakeReason ?? "execution_review_requested";

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexReviewer",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: wakeReason,
      payload: {
        issueId,
        executionStage: { stageId, stageType: "review" },
        ...(input?.retryReason ? { retryReason: input.retryReason } : {}),
      },
      status: "queued",
      runId,
      requestedAt: now,
      updatedAt: now,
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason,
        executionStage: { stageId, stageType: "review" },
        ...(input?.retryReason ? { retryReason: input.retryReason } : {}),
      },
      updatedAt: now,
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Review participant stayed pending",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: agentId,
      assigneeUserId: null,
      executionRunId: runId,
      executionAgentNameKey: "codexreviewer",
      executionLockedAt: now,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId, userId: null },
        returnAssignee: { type: "agent", agentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });

    return { companyId, agentId, runId, wakeupRequestId, issueId, stageId };
  }

  async function seedAssignedTodoNoRunFixture(input?: {
    agentStatus?: "paused" | "idle" | "running";
    adapterType?: string;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: input?.agentStatus ?? "idle",
      adapterType: input?.adapterType ?? "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Assigned todo work that never received a heartbeat",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      assigneeUserId: null,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });

    return { companyId, agentId, issueId };
  }

  async function seedIdleTimerAgentFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          intervalSec: 60,
          wakeOnDemand: true,
          skipTimerWhenNoActionableWork: true,
        },
      },
      permissions: {},
    });

    return { companyId, agentId };
  }

  async function expectStrandedRecoveryArtifacts(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    runId: string;
    previousStatus: "todo" | "in_progress";
    // "unknown" is what the recovery artifact description shows when the
    // failed source run carried no retryReason in its contextSnapshot — i.e.
    // the very first failure (BLO-1498 short-circuit case), not a retry.
    retryReason: "assignment_recovery" | "issue_continuation_needed" | "unknown";
    cause?: "stranded_assigned_issue" | "process_lost";
  }) {
    const expectedCause = input.cause ?? "stranded_assigned_issue";
    const action = await waitForValue(async () =>
      db.select().from(issueRecoveryActions).where(
        and(
          eq(issueRecoveryActions.companyId, input.companyId),
          eq(issueRecoveryActions.sourceIssueId, input.issueId),
          eq(issueRecoveryActions.status, "active"),
        ),
      ).then((rows) => rows[0] ?? null),
    );
    if (!action) throw new Error("Expected source-scoped stranded recovery action to be created");

    expect(action).toMatchObject({
      companyId: input.companyId,
      sourceIssueId: input.issueId,
      recoveryIssueId: null,
      kind: "stranded_assigned_issue",
      status: "active",
      ownerType: "agent",
      ownerAgentId: input.agentId,
      previousOwnerAgentId: input.agentId,
      returnOwnerAgentId: input.agentId,
      cause: expectedCause,
    });

    expect(action.evidence).toMatchObject({
      sourceIssueId: input.issueId,
      previousStatus: input.previousStatus,
      latestRunId: input.runId,
      recoveryCause: expectedCause,
      retryReason: input.retryReason === "unknown" ? null : input.retryReason,
    });

    const recoveryIssueRows = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, input.companyId),
          eq(issues.originKind, "stranded_issue_recovery"),
          eq(issues.originId, input.issueId),
        ),
      );
    expect(recoveryIssueRows).toHaveLength(0);

    const wakeups = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, input.agentId));
    const recoveryWakeup = wakeups.find((wakeup) => {
      const payload = wakeup.payload as Record<string, unknown> | null;
      return payload?.issueId === input.issueId &&
        payload?.sourceIssueId === input.issueId &&
        payload?.strandedRunId === input.runId &&
        payload?.recoveryActionId === action.id;
    });
    expect(recoveryWakeup).toMatchObject({
      companyId: input.companyId,
      reason: "source_scoped_recovery_action",
      source: "assignment",
      payload: expect.objectContaining({
        modelProfile: "cheap",
        allowDeliverableWork: false,
        allowDocumentUpdates: false,
        resumeRequiresNormalModel: true,
      }),
    });

    const recoveryRun = recoveryWakeup?.runId
      ? await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, recoveryWakeup.runId))
        .then((rows) => rows[0] ?? null)
      : null;
    expect(recoveryRun?.contextSnapshot).toMatchObject({
      issueId: input.issueId,
      taskId: input.issueId,
      source: "issue_recovery_action",
      recoveryActionId: action.id,
      sourceIssueId: input.issueId,
      strandedRunId: input.runId,
      modelProfile: "cheap",
      allowDeliverableWork: false,
      allowDocumentUpdates: false,
      resumeRequiresNormalModel: true,
    });

    return action;
  }

  async function expectSourceScopedStrandedRecoveryAction(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    runId: string;
    previousStatus: "todo" | "in_progress" | "in_review";
    retryReason?: "assignment_recovery" | "issue_continuation_needed" | "execution_review_participant_recovery" | null;
    cause?: string;
    kind?: string;
    previousOwnerAgentId?: string | null;
    returnOwnerAgentId?: string | null;
  }) {
    const action = await waitForValue(async () =>
      db.select().from(issueRecoveryActions).where(
        and(
          eq(issueRecoveryActions.companyId, input.companyId),
          eq(issueRecoveryActions.sourceIssueId, input.issueId),
        ),
      ).then((rows) => rows[0] ?? null),
    );
    if (!action) throw new Error("Expected source-scoped stranded recovery action to be created");

    expect(action).toMatchObject({
      companyId: input.companyId,
      sourceIssueId: input.issueId,
      recoveryIssueId: null,
      kind: input.kind ?? "stranded_assigned_issue",
      status: "active",
      ownerType: "agent",
      ownerAgentId: input.agentId,
      previousOwnerAgentId: input.previousOwnerAgentId ?? input.agentId,
      returnOwnerAgentId: input.returnOwnerAgentId ?? input.agentId,
      cause: input.cause ?? "stranded_assigned_issue",
      attemptCount: 1,
      // BLO-18996: owner-wake recovery actions now carry a wake budget so a named owner
      // who cannot discharge the action stops being re-woken forever. Only the causes
      // that never wake an owner (provider-quota waits, manual-repair holds) stay null.
      maxAttempts: defaultRecoveryActionMaxAttempts,
    });

    expect(action.evidence).toMatchObject({
      sourceIssueId: input.issueId,
      previousStatus: input.previousStatus,
      latestRunId: input.runId,
      retryReason: input.retryReason ?? null,
      recoveryCause: input.cause ?? "stranded_assigned_issue",
    });
    if (input.cause === "execution_review_participant_recovery") {
      expect(action.nextAction).toContain("failed review participant path");
    } else if (input.cause === "process_lost") {
      expect(action.nextAction).toContain("Retry the original assignee from durable progress");
    } else {
      expect(action.nextAction).toContain(
        input.kind === "missing_disposition" ? "valid issue disposition" : "Restore a live execution path",
      );
    }

    const recoveryIssueRows = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, input.companyId),
          eq(issues.originKind, "stranded_issue_recovery"),
          eq(issues.originId, input.issueId),
        ),
      );
    expect(recoveryIssueRows).toHaveLength(0);

    const recoveryWakeup = await waitForValue(async () => {
      const wakeups = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.agentId, input.agentId));
      return wakeups.find((wakeup) => {
        const payload = wakeup.payload as Record<string, unknown> | null;
        return payload?.issueId === input.issueId &&
          payload?.sourceIssueId === input.issueId &&
          payload?.strandedRunId === input.runId &&
          payload?.recoveryActionId === action.id;
      }) ?? null;
    });
    expect(recoveryWakeup).toMatchObject({
      companyId: input.companyId,
      reason: "source_scoped_recovery_action",
      source: "assignment",
      payload: expect.objectContaining({
        modelProfile: "cheap",
        allowDeliverableWork: false,
        allowDocumentUpdates: false,
        resumeRequiresNormalModel: true,
      }),
    });

    const recoveryRun = recoveryWakeup?.runId
      ? await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, recoveryWakeup.runId))
        .then((rows) => rows[0] ?? null)
      : null;
    expect(recoveryRun?.contextSnapshot).toMatchObject({
      issueId: input.issueId,
      taskId: input.issueId,
      source: "issue_recovery_action",
      recoveryActionId: action.id,
      sourceIssueId: input.issueId,
      strandedRunId: input.runId,
      modelProfile: "cheap",
      allowDeliverableWork: false,
      allowDocumentUpdates: false,
      resumeRequiresNormalModel: true,
    });
    await waitForHeartbeatIdle(db);

    const sourceIssue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, input.issueId))
      .then((rows) => rows[0] ?? null);
    expect(sourceIssue?.status).toBe("blocked");

    return action;
  }

  async function sourceBlockerIssueIds(companyId: string, sourceIssueId: string) {
    return db
      .select({ blockerIssueId: issueRelations.issueId })
      .from(issueRelations)
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.relatedIssueId, sourceIssueId),
          eq(issueRelations.type, "blocks"),
        ),
      )
      .then((rows) => rows.map((row) => row.blockerIssueId));
  }

  async function seedQueuedIssueRunFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const issueId = randomUUID();
    const now = new Date("2026-03-19T00:00:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });

    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      status: "queued",
      runId,
      requestedAt: now,
      updatedAt: now,
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_assigned",
      },
      updatedAt: now,
      createdAt: now,
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Retry transient Codex failure without blocking",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      startedAt: now,
    });

    return { companyId, agentId, runId, wakeupRequestId, issueId };
  }

  it("uses the persisted stage-exit cancellation rather than a successful adapter result", async () => {
    const { agentId, runId, wakeupRequestId } = await seedQueuedIssueRunFixture();
    mockAdapterExecute.mockImplementationOnce(async (ctx: { runId: string }) => {
      await db
        .update(heartbeatRuns)
        .set({
          resultJson: {
            pipelineStageExitCancellationRequestedAt: "2026-03-19T00:05:00.000Z",
          },
        })
        .where(eq(heartbeatRuns.id, ctx.runId));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "The adapter completed after its pipeline stage exited.",
        provider: "test",
        model: "test-model",
        resultJson: { summary: "stale success" },
      };
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    await heartbeat.resumeQueuedRuns();
    const run = await waitForRunToSettle(heartbeat, runId, 5_000);

    expect(run).toMatchObject({
      status: "cancelled",
      errorCode: "pipeline_stage_exited",
      resultJson: expect.objectContaining({ stopReason: "cancelled" }),
    });
    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("cancelled");
    const agent = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0] ?? null);
    expect(agent?.status).toBe("idle");
    const taskSessions = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId));
    expect(taskSessions).toHaveLength(0);
    const followUps = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(followUps).toHaveLength(1);
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    expect(events).toContainEqual(expect.objectContaining({
      eventType: "lifecycle",
      level: "warn",
      payload: expect.objectContaining({
        status: "cancelled",
        errorCode: "pipeline_stage_exited",
      }),
    }));
  });

  it("uses the persisted stage-exit cancellation in the adapter-error terminal path", async () => {
    const { agentId, runId, wakeupRequestId } = await seedQueuedIssueRunFixture();
    mockAdapterExecute.mockImplementationOnce(async (ctx: { runId: string }) => {
      await db
        .update(heartbeatRuns)
        .set({
          resultJson: {
            pipelineStageExitCancellationRequestedAt: "2026-03-19T00:05:00.000Z",
          },
        })
        .where(eq(heartbeatRuns.id, ctx.runId));
      throw new Error("adapter exploded after pipeline retirement");
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    await heartbeat.resumeQueuedRuns();
    const run = await waitForRunToSettle(heartbeat, runId, 5_000);

    expect(run).toMatchObject({ status: "cancelled", errorCode: "pipeline_stage_exited" });
    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("cancelled");
    const agent = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0] ?? null);
    expect(agent?.status).toBe("idle");
    const taskSessions = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId));
    expect(taskSessions).toHaveLength(0);
    const retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries).toHaveLength(0);
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    expect(events).toContainEqual(expect.objectContaining({
      eventType: "lifecycle",
      level: "warn",
      payload: expect.objectContaining({ errorCode: "pipeline_stage_exited" }),
    }));
    expect(events.some((event) => event.eventType === "error" && event.message.includes("adapter exploded"))).toBe(false);
  });

  it("uses the persisted stage-exit cancellation in the setup-error terminal path", async () => {
    __resetMetricsForTest();
    const { companyId, agentId, runId, wakeupRequestId } = await seedQueuedIssueRunFixture();
    const svc = secretService(db);
    const secret = await svc.create(companyId, {
      name: `stage-exit-unbound-${randomUUID()}`,
      provider: "local_encrypted",
      value: "test-only-unbound-value",
    });
    await db
      .update(agents)
      .set({
        adapterConfig: {
          env: {
            STAGE_EXIT_UNBOUND: { type: "secret_ref", secretId: secret.id, version: "latest" },
          },
        },
      })
      .where(eq(agents.id, agentId));
    await db
      .update(heartbeatRuns)
      .set({
        resultJson: {
          pipelineStageExitCancellationRequestedAt: "2026-03-19T00:05:00.000Z",
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    await heartbeat.resumeQueuedRuns();
    const run = await waitForRunToSettle(heartbeat, runId, 5_000);

    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(run).toMatchObject({ status: "cancelled", errorCode: "pipeline_stage_exited" });
    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("cancelled");
    const agent = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0] ?? null);
    expect(agent?.status).toBe("idle");
    const taskSessions = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId));
    expect(taskSessions).toHaveLength(0);
    const retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries).toHaveLength(0);
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    expect(events).toContainEqual(expect.objectContaining({
      eventType: "lifecycle",
      level: "warn",
      payload: expect.objectContaining({ errorCode: "pipeline_stage_exited" }),
    }));
    // BLO-28648: the setup path increments the failure counter, but a stage-exit
    // race turns this terminalization into a cancellation. No failure sample may
    // be emitted for it, matching the liveness path.
    const { body: metrics } = await renderMetrics();
    expect(metrics).not.toContain(`${HEARTBEAT_RUN_FAILED_METRIC}{`);
    __resetMetricsForTest();
  });

  it("uses the persisted stage-exit cancellation in external-lifecycle recovery", async () => {
    const jobName = "agent-opencode-stage-exit";
    const headSha = "075a9aeff53a229199ab0583e916f33c22459983";
    const { companyId, agentId, runId, wakeupRequestId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      externalRunId: jobName,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: `pr_review:Blockcast/paperclip:916:${headSha}`,
        githubRepoFullName: "Blockcast/paperclip",
        githubPrNumber: 916,
        githubHeadSha: headSha,
      },
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    await db
      .update(heartbeatRuns)
      .set({
        resultJson: {
          pipelineStageExitCancellationRequestedAt: "2026-03-19T00:05:00.000Z",
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result).toEqual({ reaped: 0, runIds: [] });
    const run = await heartbeat.getRun(runId);
    expect(run).toMatchObject({ status: "cancelled", errorCode: "pipeline_stage_exited" });
    const retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries).toHaveLength(0);
    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("cancelled");
    const agent = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0] ?? null);
    expect(agent?.status).toBe("idle");
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    expect(events).toContainEqual(expect.objectContaining({
      eventType: "lifecycle",
      level: "warn",
      payload: expect.objectContaining({
        persistedStatus: "cancelled",
        persistedErrorCode: "pipeline_stage_exited",
      }),
    }));
    const handoffWakeups = await db
      .select()
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.agentId, agentId),
        eq(agentWakeupRequests.reason, "finish_successful_run_handoff"),
      ));
    expect(handoffWakeups).toHaveLength(0);
  });

  it("keeps a local run active when the recorded pid is still alive", async () => {
    const child = spawnAliveProcess();
    childProcesses.add(child);
    expect(child.pid).toBeTypeOf("number");

    const { runId, wakeupRequestId } = await seedRunFixture({
      processPid: child.pid ?? null,
      includeIssue: false,
    });

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(0);

    const run = await heartbeat.getRun(runId);
    expect(run?.status).toBe("running");
    expect(run?.errorCode).toBe("process_detached");
    expect(run?.error).toContain(String(child.pid));

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("claimed");
  });

  it("does not announce agent.run.started when it flags a detached process on a running run (BLO-55110)", async () => {
    const child = spawnAliveProcess();
    childProcesses.add(child);
    const { runId } = await seedRunFixture({ processPid: child.pid ?? null, includeIssue: false });
    const startedEvents = () =>
      emittedPluginEvents.filter((event) => event.eventType === "agent.run.started" && event.entityId === runId);

    await heartbeat.reapOrphanedRuns();
    expect((await heartbeat.getRun(runId))?.errorCode).toBe("process_detached");
    await drainOutbox();
    expect(startedEvents()).toHaveLength(0);

    // Activity clears the warning, so the next sweep flags the run again.
    await heartbeat.reportRunActivity(runId);
    expect((await heartbeat.getRun(runId))?.errorCode).toBeNull();
    // BLO-55494: clearing the warning renews updatedAt, and the BLO-55216 owner
    // shield skips a local run younger than PRELAUNCH_OWNER_STALE_MS (2 min).
    // Age the stamp past it, as an orphaned run's would be by the next sweep.
    await db
      .update(heartbeatRuns)
      .set({ updatedAt: new Date(Date.now() - 3 * 60 * 1000) })
      .where(eq(heartbeatRuns.id, runId));
    await heartbeat.reapOrphanedRuns();
    expect((await heartbeat.getRun(runId))?.errorCode).toBe("process_detached");
    await drainOutbox();
    expect(startedEvents()).toHaveLength(0);
  });

  it("deduplicates concurrent process_lost reaps of the same local run", async () => {
    const { runId, wakeupRequestId } = await seedRunFixture({
      processPid: 999_999_999,
      includeIssue: false,
    });
    const jobStatusGate = createDeferred<null>();
    let jobStatusCalls = 0;
    mockListAgentJobRunStatuses
      .mockImplementationOnce(async () => {
        jobStatusCalls += 1;
        return jobStatusGate.promise;
      })
      .mockImplementationOnce(async () => {
        jobStatusCalls += 1;
        return jobStatusGate.promise;
      });

    const firstReap = heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    const secondReap = heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(await waitForValue(async () => jobStatusCalls >= 2 ? jobStatusCalls : null)).toBe(2);
    jobStatusGate.resolve(null);

    const results = await Promise.all([firstReap, secondReap]);
    expect(results.reduce((sum, result) => sum + result.reaped, 0)).toBe(1);
    expect(results.flatMap((result) => result.runIds)).toEqual([runId]);

    const run = await heartbeat.getRun(runId);
    expect(run?.status).toBe("failed");
    expect(run?.errorCode).toBe("process_lost");

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("failed");

    const runEvents = await db
      .select()
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId));
    expect(
      runEvents.filter((event) =>
        event.eventType === "lifecycle" &&
        event.level === "error" &&
        event.message.includes("Process lost"),
      ),
    ).toHaveLength(1);
  });

  it("skips generic timer wakes without invoking an adapter when no assigned work is actionable", async () => {
    const { companyId, agentId } = await seedIdleTimerAgentFixture();
    const heartbeat = createHeartbeat();

    const run = await heartbeat.wakeup(agentId, {
      source: "timer",
      triggerDetail: "system",
      reason: "heartbeat_timer",
      requestedByActorType: "system",
      requestedByActorId: "heartbeat_scheduler",
      contextSnapshot: {
        source: "scheduler",
        reason: "interval_elapsed",
        now: "2026-03-19T00:00:00.000Z",
      },
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const requests = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      companyId,
      source: "timer",
      reason: "heartbeat.timer.no_actionable_work",
      status: "skipped",
      error: null,
    });

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(0);
  });

  it("reaps a no-progress external run against its original deadline after a service restart", async () => {
    const stale = new Date(Date.now() - 46 * 60 * 1000);
    const jobName = "agent-opencode-original-deadline";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      includeIssue: false,
      externalRunId: jobName,
      lastOutputAt: stale,
    });
    await db
      .update(heartbeatRuns)
      .set({ startedAt: stale, lastUsefulActionAt: null })
      .where(eq(heartbeatRuns.id, runId));
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName, jobUid: "original-deadline-uid" });
    mockListAgentJobRunStatuses.mockResolvedValueOnce(new Map([[runId, {
      phase: "active",
      name: jobName,
      uid: "original-deadline-uid",
    }]]));

    const restartedHeartbeat = createHeartbeat();
    const result = await restartedHeartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).toContain(runId);
    expect(await restartedHeartbeat.getRun(runId)).toMatchObject({
      status: "failed",
      errorCode: "external_lifecycle_stale_killed",
    });
    expect(mockDeleteAgentJobsForRun).toHaveBeenCalledWith({
      runId,
      agentId,
      name: jobName,
      uid: "original-deadline-uid",
    });
  });

  it("keeps a long-running external Job when durable useful progress is recent", async () => {
    const stale = new Date(Date.now() - 46 * 60 * 1000);
    const recentProgress = new Date(Date.now() - 60 * 1000);
    const jobName = "agent-opencode-recent-progress";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      includeIssue: false,
      externalRunId: jobName,
      lastOutputAt: stale,
    });
    await db
      .update(heartbeatRuns)
      .set({ startedAt: stale, lastUsefulActionAt: recentProgress })
      .where(eq(heartbeatRuns.id, runId));
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName, jobUid: "recent-progress-uid" });
    mockListAgentJobRunStatuses.mockResolvedValueOnce(new Map([[runId, {
      phase: "active",
      name: jobName,
      uid: "recent-progress-uid",
    }]]));

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).not.toContain(runId);
    expect((await heartbeat.getRun(runId))?.status).toBe("running");
    expect(mockDeleteAgentJobsForRun).not.toHaveBeenCalled();
  });

  it("keeps a running external Job whose useful-action stamp is stale but whose output is fresh (BLO-20775)", async () => {
    // BLO-20775. Scope honestly: this is a CHARACTERIZATION test of the selection
    // expression in externalLifecycleRecentRefTime, not a reproduction of a
    // production incident. It manufactures the divergent stamp state directly,
    // because no production writer produces it on a running row — flushOutputProgress
    // writes lastOutputAt and lastUsefulActionAt to the same value in a single
    // .set(), which the coupling guard below pins. An earlier revision of this test
    // claimed "a live run was killed"; that claim was not substantiated and has
    // been withdrawn.
    //
    // What it is worth: the divergent state is real on TERMINAL rows (the
    // terminal-path classifyAndPersistRunLiveness stamps lastUsefulActionAt to an
    // often-hours-old evidence time while lastOutputAt stays fresh). But no
    // currently reachable transition carries such a row back to `running` on THIS
    // path. An earlier revision of this comment cited the unguarded
    // setRunStatus(id, "running") in reapOrphanedRuns; that write sits behind
    // processPidAlive → isTrackedLocalChildProcessAdapter (SESSIONED_LOCAL_ADAPTERS),
    // while externalLifecycleRecentRefTime is only reached under hasExternalLifecycle
    // (claude_k8s / opencode_k8s). The sets are disjoint, so that race cannot
    // manufacture this row here — it applies to the adapter-agnostic dispatcher slot
    // gate instead, which is covered separately in
    // heartbeat-dispatch-priority-sort.test.ts. That claim is withdrawn.
    //
    // So this test is deliberately FUTURE-PROOFING, not a reachable-race repro: it
    // pins that if the two stamps are ever decoupled — or an external-lifecycle
    // transition that preserves terminal stamps is ever added — such a row is still
    // NOT force-killed. That outcome is what matters, since isHardStale gates a
    // destructive Job delete.
    //
    // The test above passes under both the old and new code (a fresh
    // lastUsefulActionAt wins either way); only this direction distinguishes them.
    const stale = new Date(Date.now() - 46 * 60 * 1000);
    const freshOutput = new Date(Date.now() - 60 * 1000);
    const jobName = "agent-opencode-fresh-output-stale-action";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      includeIssue: false,
      externalRunId: jobName,
      lastOutputAt: freshOutput,
    });
    // Every lifecycle stamp except lastOutputAt is past the 45-min hard-stale
    // ceiling, so only taking the max over all of them keeps this run alive.
    await db
      .update(heartbeatRuns)
      .set({ startedAt: stale, createdAt: stale, lastUsefulActionAt: stale })
      .where(eq(heartbeatRuns.id, runId));
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({
      companyId,
      agentId,
      runId,
      jobName,
      jobUid: "fresh-output-stale-action-uid",
    });
    mockListAgentJobRunStatuses.mockResolvedValueOnce(new Map([[runId, {
      phase: "active",
      name: jobName,
      uid: "fresh-output-stale-action-uid",
    }]]));

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    // REGRESSION GUARD: under the old priority chain this run was reaped with
    // errorCode "external_lifecycle_stale_killed" and its Job deleted — verified by
    // reverting the source change with this test in place.
    expect(result.runIds).not.toContain(runId);
    expect((await heartbeat.getRun(runId))?.status).toBe("running");
    expect(mockDeleteAgentJobsForRun).not.toHaveBeenCalled();
  });

  it("couples lastOutputAt and lastUsefulActionAt on the live output path (BLO-20775 coupling guard)", async () => {
    // BLO-20775. This is the guard the two characterization tests above depend on,
    // and it runs through the REAL producer rather than a manufactured row.
    //
    // Why it exists: `last_output_at` and `last_useful_action_at` are separate
    // nullable columns, and their names invite the reading that output advances one
    // and concrete action advances the other independently. Today that is NOT how a
    // running run behaves — flushOutputProgress writes BOTH from the same
    // pendingOutputProgress.at in a single .set(), so on a live row they are always
    // equal. That coupling is the entire reason a stale-useful/fresh-output row is
    // unreachable on the normal running path, and until now nothing asserted it.
    //
    // If someone later decouples the stamps — a reasonable change, since it is what
    // the column names already imply, and it would make lastUsefulActionAt mean what
    // run-liveness.ts computes — this test goes red and points at the two selection
    // sites (externalLifecycleRecentRefTime and the dispatcher slot gate) that must
    // stay max-based for that decoupling to be safe. Those sites are already
    // max-based, so the decoupling is safe to make; this test is the tripwire that
    // makes the dependency visible instead of implicit.
    //
    // Read INSIDE the adapter callback, while the run is still `running`: the
    // terminal path (classifyAndPersistRunLiveness) rewrites lastUsefulActionAt on
    // finalize — often to an older evidence timestamp or to null — so reading after
    // the run settles would observe the terminal write, not the output write.
    const { runId: coupledRunId } = await seedQueuedIssueRunFixture();
    let observed: { lastOutputAt: Date | null; lastUsefulActionAt: Date | null } | null = null;
    mockAdapterExecute.mockImplementationOnce(
      async (ctx: {
        runId: string;
        onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
      }) => {
        await ctx.onLog("stdout", "streamed adapter output chunk\n");
        observed = await db
          .select({
            lastOutputAt: heartbeatRuns.lastOutputAt,
            lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
          })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, ctx.runId))
          .then((rows) => rows[0] ?? null);
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          errorMessage: null,
          resultJson: { exitCode: 0 },
          provider: "test",
          model: "test-model",
        };
      },
    );
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    await heartbeat.resumeQueuedRuns();
    await waitForRunToSettle(heartbeat, coupledRunId, 5_000);

    const flushed = observed as { lastOutputAt: Date | null; lastUsefulActionAt: Date | null } | null;
    expect(flushed).not.toBeNull();
    // The flush happened at all (the fixture starts both columns null).
    expect(flushed?.lastOutputAt).toBeInstanceOf(Date);
    expect(flushed?.lastUsefulActionAt).toBeInstanceOf(Date);
    // THE INVARIANT: streamed output advances both stamps to the identical value.
    expect(flushed?.lastUsefulActionAt?.getTime()).toBe(flushed?.lastOutputAt?.getTime());
  });

  it("does not re-adopt an external Job after its PR gate closes", async () => {
    const jobName = "agent-opencode-closed-pr";
    const jobUid = "closed-pr-uid";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      externalRunId: jobName,
      contextSnapshot: {
        wakeReason: "github_pr_review_requested",
        reviewKind: "pr_review",
        githubRepoFullName: "Blockcast/paperclip",
        githubPrNumber: 847,
      },
    });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName, jobUid });
    mockListManagedAgentJobs.mockResolvedValueOnce([{
      phase: "active",
      reason: null,
      message: null,
      runId,
      agentId,
      name: jobName,
      uid: jobUid,
      createdAt: new Date(),
    }]);
    mockGithubGetPullRequestGate.mockResolvedValueOnce({ state: "closed", merged: false });

    const resumed = await heartbeat.resumeRunningExternalRuntimeRuns();

    expect(resumed).toBe(0);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await heartbeat.getRun(runId)).toMatchObject({
      status: "cancelled",
      errorCode: "external_gate_terminal",
    });
    expect(mockDeleteAgentJobsForRun).toHaveBeenCalledWith({ runId, agentId, name: jobName, uid: jobUid });
  });

  async function seedLiveReattach(jobRead: "active" | "succeeded" | "failed" | "missing", podLogPath?: string) {
    const jobName = "agent-claude-live-reattach";
    const jobUid = "live-reattach-uid";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "claude_k8s",
      agentStatus: "running",
      externalRunId: jobName,
    });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName, jobUid });
    // Stale progress: a recent stamp would let the flush throttle hide a refusal's output.
    const quiet = new Date(Date.now() - 10 * 60_000);
    await db
      .update(heartbeatRuns)
      .set({ lastOutputAt: quiet, lastUsefulActionAt: quiet })
      .where(eq(heartbeatRuns.id, runId));
    const job = {
      phase: "active" as const,
      reason: null,
      message: null,
      runId,
      agentId,
      name: jobName,
      uid: jobUid,
      createdAt: new Date(),
      podLogPath,
    };
    onTestFinished(() => {
      mockListManagedAgentJobs.mockReset();
      mockReadAgentJobRunStatusByName.mockReset();
    });
    mockListManagedAgentJobs.mockResolvedValue([job]);
    mockReadAgentJobRunStatusByName.mockResolvedValue(
      jobRead === "failed"
        ? null
        : jobRead === "missing"
          ? { phase: "missing", reason: "NotFound", name: jobName }
          : { ...job, phase: jobRead },
    );
    return runId;
  }

  function refuseOnce(errorCode: string) {
    mockAdapterExecute.mockImplementationOnce(async (ctx) => {
      await ctx.onLog("stderr", "[paperclip] pre-Job call failed: transient API fault\n");
      return { exitCode: null, signal: null, timedOut: false, errorCode, errorMessage: "transient API fault" };
    });
  }

  it.each([
    ["k8s_concurrency_guard_unreachable", "active"],
    ["k8s_agent_workspace_pvc_failed", "active"],
    ["k8s_prompt_secret_create_failed", "active"],
    ["k8s_env_secret_create_failed", "active"],
    ["k8s_mcp_config_secret_create_failed", "active"],
    ["k8s_shared_docs_secret_create_failed", "active"],
    ["k8s_prompt_bundle_secret_create_failed", "active"],
    ["k8s_pod_log_unlink_pending", "active"],
    ["k8s_env_secret_create_failed", "failed"],
    ["k8s_concurrent_run_blocked", "failed"],
    ["k8s_job_create_failed", "active"],
  ] as const)(
    "keeps a reattached run running, backed off and without progress, when %s hits and the Job read is %s",
    async (errorCode, jobRead) => {
      const runId = await seedLiveReattach(jobRead);
      refuseOnce(errorCode);
      const before = await heartbeat.getRun(runId);

      await heartbeat.__test_executeRunForTesting(runId);

      expect(await heartbeat.getRun(runId)).toMatchObject({
        status: "running",
        lastOutputAt: before!.lastOutputAt,
        lastUsefulActionAt: before!.lastUsefulActionAt,
      });
      expect(await heartbeat.resumeRunningExternalRuntimeRuns()).toBe(0);

      const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
      onTestFinished(() => later.mockRestore());
      expect(await heartbeat.resumeRunningExternalRuntimeRuns()).toBe(1);
      later.mockRestore();

      expect(await waitForRunToSettle(heartbeat, runId)).toMatchObject({ status: "succeeded" });
      expect(mockAdapterExecute).toHaveBeenCalledTimes(2);
    },
  );

  // A DB error on a setup write that runs before the reattach reads its reservation.
  async function failSetupWrite(runId: string) {
    await db.execute(sql.raw(`
      create function fail_setup() returns trigger language plpgsql as $$ begin
        raise exception 'injected setup write failure';
      end $$;
      create trigger fail_setup before insert on heartbeat_run_events
        for each row when (new.run_id = '${runId}' and new.message = 'run setup started') execute function fail_setup();
    `));
    onTestFinished(async () => {
      await db.execute(sql.raw("drop function if exists fail_setup() cascade"));
    });
  }

  function throwOnce() {
    mockAdapterExecute.mockImplementationOnce(async (ctx) => {
      await ctx.onLog("stderr", "[paperclip] adapter blew up\n");
      throw new Error("adapter blew up");
    });
  }

  async function reattachWithFailure(runId: string, failure: "a setup write fails" | "the adapter throws") {
    if (failure === "the adapter throws") throwOnce();
    else await failSetupWrite(runId);
    expect(await heartbeat.resumeRunningExternalRuntimeRuns()).toBe(1);
    await heartbeat.drainInFlightExecutions(10_000);
  }

  it.each([
    ["a setup write fails", "active"],
    ["a setup write fails", "failed"],
    ["the adapter throws", "active"],
    ["the adapter throws", "failed"],
  ] as const)("keeps a reattached run running when %s and the Job read is %s", async (failure, jobRead) => {
    const runId = await seedLiveReattach(jobRead);
    const before = await heartbeat.getRun(runId);

    await reattachWithFailure(runId, failure);

    expect(await heartbeat.getRun(runId)).toMatchObject({
      status: "running",
      errorCode: null,
      lastOutputAt: before!.lastOutputAt,
      lastUsefulActionAt: before!.lastUsefulActionAt,
    });
    expect(await heartbeat.resumeRunningExternalRuntimeRuns()).toBe(0);
  });

  it.each([
    ["a setup write fails", "setup_failed"],
    ["the adapter throws", "adapter_failed"],
  ] as const)("still fails a reattach when %s and the Job is gone", async (failure, errorCode) => {
    const runId = await seedLiveReattach("missing");

    await reattachWithFailure(runId, failure);

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "failed", errorCode });
  });

  it("keeps a reattached run running when a step after a refusal fails", async () => {
    const runId = await seedLiveReattach("active");
    refuseOnce("k8s_env_secret_create_failed");
    mockReadAgentJobRunStatusByName.mockRejectedValueOnce(new Error("later step failed"));

    await heartbeat.__test_executeRunForTesting(runId);

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "running", errorCode: null });
  });

  it("keeps a reattached run running while its adapter plugin is not loaded", async () => {
    const runId = await seedLiveReattach("active");
    const { getServerAdapter } = await import("../adapters/index.ts");
    const loaded = vi.mocked(getServerAdapter).getMockImplementation()!;
    onTestFinished(() => void vi.mocked(getServerAdapter).mockImplementation(loaded));
    vi.mocked(getServerAdapter).mockImplementation(
      () => ({ type: "process", supportsLocalAgentJwt: false, execute: mockAdapterExecute }) as never,
    );

    await heartbeat.__test_executeRunForTesting(runId);

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "running", errorCode: null });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  });

  it("keeps the Job's own progress when a reattach throws and the Job cannot be read", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "reattach-throw-log-"));
    onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
    const podLogPath = path.join(dir, "run.pod.ndjson");
    await fs.writeFile(podLogPath, "{}\n");
    const wroteAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 30_000);
    await fs.utimes(podLogPath, wroteAt, wroteAt);
    const runId = await seedLiveReattach("failed", podLogPath);

    await reattachWithFailure(runId, "the adapter throws");

    expect(await heartbeat.getRun(runId)).toMatchObject({
      status: "running",
      lastOutputAt: wroteAt,
      lastUsefulActionAt: wroteAt,
    });
  });

  it("records why a reattach keeps failing once per cause", async () => {
    const runId = await seedLiveReattach("active");

    for (let attempt = 0; attempt < 2; attempt += 1) {
      throwOnce();
      await heartbeat.__test_executeRunForTesting(runId);
    }

    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    expect(events.map((event) => event.message).filter((message) => message?.startsWith("reattach failed"))).toEqual([
      "reattach failed, will retry: adapter blew up",
    ]);
  });

  it("follows a replacement Job launched after the reattach pass read the reservation", async () => {
    const runId = await seedLiveReattach("active");
    const job = await mockReadAgentJobRunStatusByName("agent-claude-live-reattach");
    mockReadAgentJobRunStatusByName.mockResolvedValue({ ...job, uid: "replacement-uid" });
    await db.execute(sql.raw(`
      create function replace_job() returns trigger language plpgsql as $$ begin
        update external_runtime_reservations set job_uid = 'replacement-uid' where run_id = new.run_id;
        return new;
      end $$;
      create trigger replace_job after insert on heartbeat_run_events
        for each row when (new.run_id = '${runId}' and new.message = 'run setup started') execute function replace_job();
    `));
    onTestFinished(async () => {
      await db.execute(sql.raw("drop function if exists replace_job() cascade"));
    });

    await reattachWithFailure(runId, "the adapter throws");

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "running", errorCode: null });
  });

  it("follows a replacement Job when setup fails before the reservation is read again", async () => {
    const runId = await seedLiveReattach("active");
    const job = await mockReadAgentJobRunStatusByName("agent-claude-live-reattach");
    mockReadAgentJobRunStatusByName.mockResolvedValue({ ...job, uid: "replacement-uid" });
    // Without a Job list the pass reads the Job by name, after it has read the reservation.
    mockListManagedAgentJobs.mockResolvedValue([{ ...job, uid: "replacement-uid" }]).mockResolvedValueOnce(null);
    mockReadAgentJobRunStatusByName.mockImplementationOnce(async () => {
      await db.execute(sql.raw(
        `update external_runtime_reservations set job_uid = 'replacement-uid' where run_id = '${runId}'`,
      ));
      return job;
    });

    await reattachWithFailure(runId, "a setup write fails");

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "running", errorCode: null });
  });

  it("still leaves the run running when recording the reattach failure fails", async () => {
    const runId = await seedLiveReattach("active");
    const rename = (from: string, to: string) => db.execute(sql.raw(`alter table if exists ${from} rename to ${to}`));
    onTestFinished(async () => void (await rename("instance_settings_hidden", "instance_settings")));
    mockAdapterExecute.mockImplementationOnce(async () => {
      await rename("instance_settings", "instance_settings_hidden");
      throw new Error("adapter blew up");
    });

    await heartbeat.__test_executeRunForTesting(runId);

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "running", errorCode: null });
  });

  it.each([
    ["an adapter's own failure", { exitCode: 1, errorMessage: "the agent failed" }],
    ["an empty result's failure", { exitCode: 0, errorMessage: null }],
  ])("records %s when finalizing it throws twice", async (_name, result) => {
    const runId = await seedLiveReattach("succeeded");
    mockListManagedAgentJobs.mockResolvedValue([
      { ...(await mockReadAgentJobRunStatusByName("agent-claude-live-reattach")), phase: "active" },
    ]);
    mockAdapterExecute.mockImplementationOnce(async () => ({ ...result, signal: null, timedOut: false }));
    await db.execute(sql.raw(`
      create sequence fail_finalize_count;
      create function fail_finalize() returns trigger language plpgsql as $$ begin
        if nextval('fail_finalize_count') <= 2 then raise exception 'injected finalize failure'; end if;
        return new;
      end $$;
      create trigger fail_finalize before update on heartbeat_runs
        for each row when (new.id = '${runId}' and new.status = 'failed') execute function fail_finalize();
    `));
    onTestFinished(async () => {
      await db.execute(sql.raw("drop function fail_finalize() cascade; drop sequence fail_finalize_count"));
    });

    await heartbeat.__test_executeRunForTesting(runId);

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "failed" });
  });

  it("keeps a reattached run running when its worktree claim is refused", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "reattach-claim-log-"));
    onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
    const podLogPath = path.join(dir, "run.pod.ndjson");
    await fs.writeFile(podLogPath, "{}\n");
    const wroteAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 30_000);
    await fs.utimes(podLogPath, wroteAt, wroteAt);
    const runId = await seedLiveReattach("active", podLogPath);
    // One unreadable read short of the limit, which would fail the run.
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: sql`${heartbeatRuns.contextSnapshot} || '{"paperclipWorktreeUnreadableAttempt":7}'::jsonb` })
      .where(eq(heartbeatRuns.id, runId));
    const stalled = vi.spyOn(fs, "realpath").mockRejectedValue(Object.assign(new Error("stale"), { code: "ESTALE" }));
    onTestFinished(() => stalled.mockRestore());

    await heartbeat.__test_executeRunForTesting(runId);

    expect(await heartbeat.getRun(runId)).toMatchObject({
      status: "running",
      externalRunId: "agent-claude-live-reattach",
      errorCode: null,
      lastOutputAt: wroteAt,
      lastUsefulActionAt: wroteAt,
    });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await heartbeat.resumeRunningExternalRuntimeRuns()).toBe(0);
    stalled.mockRestore();
  });

  it("cleans up a run cancelled while its reattach claim was being refused", async () => {
    const runId = await seedLiveReattach("active");
    const cancelled = vi.spyOn(fs, "realpath").mockImplementation((async () => {
      await db
        .update(heartbeatRuns)
        .set({ status: "cancelled", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, runId));
      throw Object.assign(new Error("stale"), { code: "ESTALE" });
    }) as typeof fs.realpath);
    onTestFinished(() => cancelled.mockRestore());

    await heartbeat.__test_executeRunForTesting(runId);

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "cancelled" });
    expect(mockReleaseRuntimeServicesForRun).toHaveBeenCalledWith(runId);
    cancelled.mockRestore();
  });

  it("stamps a K8s run's workspace before its reservation release drops the worktree claims", async () => {
    const runId = await seedLiveReattach("active");
    const { companyId } = (await heartbeat.getRun(runId))!;
    const [project] = await db.insert(projects).values({ companyId, name: "Stamp", status: "active" }).returning();
    const [workspace] = await db
      .insert(executionWorkspaces)
      .values({
        companyId,
        projectId: project!.id,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        providerType: "git_worktree",
        name: "stamp",
        cleanupEligibleAt: new Date(0),
      })
      .returning();
    // The run's own writes replace its snapshot, so pin the workspace id on every one of them.
    await db.execute(sql.raw(`
      create function pin_workspace() returns trigger language plpgsql as $$ begin
        new.context_snapshot = coalesce(new.context_snapshot, '{}') || '{"executionWorkspaceId":"${workspace!.id}"}';
        return new;
      end $$;
      create trigger pin_workspace before update on heartbeat_runs
        for each row when (new.id = '${runId}') execute function pin_workspace();
    `));
    onTestFinished(async () => {
      await db.execute(sql.raw("drop function pin_workspace() cascade"));
    });
    let stampAtRelease: Date | null | undefined;
    const activeJob = await mockReadAgentJobRunStatusByName("agent-claude-live-reattach");
    mockReadAgentJobRunStatusByName.mockImplementation(async () => {
      const run = (await heartbeat.getRun(runId))!;
      if (run.status === "running") return activeJob;
      const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace!.id));
      stampAtRelease ??= row!.cleanupEligibleAt;
      return { phase: "missing", reason: "NotFound", name: "agent-claude-live-reattach" };
    });

    await heartbeat.__test_executeRunForTesting(runId);

    expect(stampAtRelease!.getTime()).toBeGreaterThan(Date.now());
  });

  it("takes a refused reattach's progress from the Job's own transcript file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "reattach-pod-log-"));
    onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
    const podLogPath = path.join(dir, "run.pod.ndjson");
    await fs.writeFile(podLogPath, "{}\n");
    const wroteAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 30_000);
    await fs.utimes(podLogPath, wroteAt, wroteAt);
    const runId = await seedLiveReattach("active", podLogPath);
    refuseOnce("k8s_env_secret_create_failed");

    await heartbeat.__test_executeRunForTesting(runId);

    expect(await heartbeat.getRun(runId)).toMatchObject({
      status: "running",
      lastOutputAt: wroteAt,
      lastUsefulActionAt: wroteAt,
    });
  });

  it("leaves a refused reattach whose Job succeeded for the reaper to record", async () => {
    const runId = await seedLiveReattach("succeeded");
    refuseOnce("k8s_env_secret_create_failed");

    await heartbeat.__test_executeRunForTesting(runId);

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "running", errorCode: null });
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
    // The Job may still be using them, so the refused invocation keeps its services.
    expect(mockReleaseRuntimeServicesForRun).not.toHaveBeenCalledWith(runId);

    const { companyId, agentId } = (await heartbeat.getRun(runId))!;
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    mockListManagedAgentJobs.mockResolvedValue([await mockReadAgentJobRunStatusByName("agent-claude-live-reattach")]);
    await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "succeeded" });
    expect(mockReleaseRuntimeServicesForRun).toHaveBeenCalledWith(runId);
  });

  it.each([
    ["keeps", "refused", "active", false],
    ["revokes", "refused", "missing", true],
    ["keeps", "thrown", "active", false],
    ["revokes", "thrown", "missing", true],
  ] as const)("%s the run's gateway tokens when a %s reattach's Job is %s", async (_verb, how, jobRead, revoked) => {
    const runId = await seedLiveReattach(jobRead);
    const { companyId, agentId } = (await heartbeat.getRun(runId))!;
    const [profile] = await db.insert(toolProfiles).values({ companyId, profileKey: "reattach", name: "reattach" }).returning();
    const [gateway] = await db
      .insert(toolMcpGateways)
      .values({ companyId, agentId, profileId: profile!.id, name: "reattach", slug: `reattach-${runId}` })
      .returning();
    await db.insert(toolMcpGatewayTokens).values({
      companyId,
      gatewayId: gateway!.id,
      name: "original launch",
      tokenPrefix: "reattach",
      tokenHash: runId,
      subjectType: "heartbeat_run",
      subjectId: runId,
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });
    if (how === "thrown") throwOnce();
    else refuseOnce("k8s_env_secret_create_failed");

    await heartbeat.__test_executeRunForTesting(runId);

    const [token] = await db.select().from(toolMcpGatewayTokens).where(eq(toolMcpGatewayTokens.subjectId, runId));
    expect(token!.revokedAt !== null).toBe(revoked);
    // gateways restrict the profile delete, which the shared company cleanup does not order
    await db.delete(toolMcpGateways).where(eq(toolMcpGateways.id, gateway!.id));
  });

  it("never waits more than two minutes between refused reattaches", async () => {
    const runId = await seedLiveReattach("active");
    // Uncapped, the third refusal would wait four minutes.
    for (let refusal = 0; refusal < 3; refusal += 1) {
      refuseOnce("k8s_env_secret_create_failed");
      await heartbeat.__test_executeRunForTesting(runId);
    }

    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000 + 1_000);
    onTestFinished(() => later.mockRestore());
    expect(await heartbeat.resumeRunningExternalRuntimeRuns()).toBe(1);
    later.mockRestore();

    expect(await waitForRunToSettle(heartbeat, runId)).toMatchObject({ status: "succeeded" });
  });

  it("still finalizes a refused reattach whose Job is gone", async () => {
    const runId = await seedLiveReattach("missing");
    refuseOnce("k8s_env_secret_create_failed");

    await heartbeat.__test_executeRunForTesting(runId);

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "failed", errorCode: "k8s_env_secret_create_failed" });
  });

  // What rearmExternalRuntimeReservationForRetry leaves behind between a throttle and its replacement.
  const rearmReservation = (runId: string) =>
    db.execute(sql.raw(`
      update external_runtime_reservations
      set state = 'launching', expected_job_name = null, job_name = null, job_uid = null, launched_at = null,
        launching_at = now(), updated_at = now()
      where run_id = '${runId}'
    `));

  it.each(["refused", "thrown"] as const)(
    "keeps a %s reattach running while the reservation is re-armed for a replacement",
    async (how) => {
      const runId = await seedLiveReattach("missing");
      mockAdapterExecute.mockImplementationOnce(async () => {
        await rearmReservation(runId);
        if (how === "thrown") throw new Error("adapter blew up");
        return { exitCode: null, signal: null, timedOut: false, errorCode: "k8s_env_secret_create_failed" };
      });

      await heartbeat.__test_executeRunForTesting(runId);

      expect(await heartbeat.getRun(runId)).toMatchObject({ status: "running", errorCode: null });
    },
  );

  it("keeps a refused reattach running when the reservation was re-armed before setup read it", async () => {
    const runId = await seedLiveReattach("active");
    const job = await mockReadAgentJobRunStatusByName("agent-claude-live-reattach");
    mockReadAgentJobRunStatusByName.mockResolvedValue({ phase: "missing", reason: "NotFound", name: job.name });
    // Without a Job list the pass reads the Job by name, after it has read the reservation.
    mockListManagedAgentJobs.mockResolvedValueOnce(null);
    mockReadAgentJobRunStatusByName.mockImplementationOnce(async () => {
      await rearmReservation(runId);
      return job;
    });
    refuseOnce("k8s_concurrent_run_blocked");

    expect(await heartbeat.resumeRunningExternalRuntimeRuns()).toBe(1);
    await heartbeat.drainInFlightExecutions(10_000);

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "running", errorCode: null });
  });

  it("follows a replacement Job launched after setup when the adapter refuses", async () => {
    const runId = await seedLiveReattach("active");
    const job = await mockReadAgentJobRunStatusByName("agent-claude-live-reattach");
    mockReadAgentJobRunStatusByName.mockResolvedValue({ ...job, uid: "replacement-uid" });
    mockAdapterExecute.mockImplementationOnce(async () => {
      await db.execute(sql.raw(
        `update external_runtime_reservations set job_uid = 'replacement-uid' where run_id = '${runId}'`,
      ));
      return { exitCode: null, signal: null, timedOut: false, errorCode: "k8s_concurrent_run_blocked" };
    });

    await heartbeat.__test_executeRunForTesting(runId);

    expect(await heartbeat.getRun(runId)).toMatchObject({ status: "running", errorCode: null });
  });

  it("fails the run and keeps its retry when jsonb rejects the adapter payload", async () => {
    const runId = await seedLiveReattach("succeeded");
    mockAdapterExecute.mockImplementationOnce(async () => ({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "adapter_failed",
      errorMessage: "upstream 503",
      errorFamily: "transient_upstream",
      resultJson: { result: "nul \u0000 byte" },
    }));

    await heartbeat.__test_executeRunForTesting(runId);

    expect(await heartbeat.getRun(runId)).toMatchObject({
      status: "failed",
      errorCode: "adapter_failed",
      resultJson: { errorFamily: "transient_upstream" },
    });
    const retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries).toMatchObject([{ status: "scheduled_retry" }]);
  });

  it("keeps a timed-out run's retry when its finalize write throws", async () => {
    const runId = await seedLiveReattach("succeeded");
    mockAdapterExecute.mockImplementationOnce(async () => ({
      exitCode: null,
      signal: null,
      timedOut: true,
      errorMessage: "Timed out",
      errorFamily: "transient_upstream",
    }));
    await db.execute(sql.raw(`
      create function fail_finalize() returns trigger language plpgsql as $$ begin
        raise exception 'injected finalize failure';
      end $$;
      create trigger fail_finalize before update on heartbeat_runs
        for each row when (new.id = '${runId}' and new.status = 'timed_out') execute function fail_finalize();
    `));
    onTestFinished(async () => {
      await db.execute(sql.raw("drop function fail_finalize() cascade"));
    });

    await heartbeat.__test_executeRunForTesting(runId);

    expect(await heartbeat.getRun(runId)).toMatchObject({
      status: "failed",
      errorCode: "timeout",
      resultJson: { stopReason: "timeout", timeoutFired: true },
    });
    const retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries).toMatchObject([{ status: "scheduled_retry" }]);
  });

  // Two throws reach the payload-less inner write, three reach the outer one.
  it.each([1, 2, 3])("keeps an override's retry when %i finalize write(s) throw", async (throws) => {
    const runId = await seedLiveReattach("succeeded");
    // A wake that requires an issue comment, so the comment retry competes for the issue.
    const { contextSnapshot } = (await heartbeat.getRun(runId))!;
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: { ...(contextSnapshot as object), wakeReason: "issue_assigned" } })
      .where(eq(heartbeatRuns.id, runId));
    mockAdapterExecute.mockImplementationOnce(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      retryNotBefore: new Date(Date.now() + 60 * 60_000).toISOString(),
      // Spent tokens keep this out of the in-run throttle retry; the cap text still fails it.
      usage: { inputTokens: 10, outputTokens: 10 },
      resultJson: { result: "You're out of extra usage \u00b7 resets in 1h" },
    }));
    await db.execute(sql.raw(`
      create sequence fail_finalize_count;
      create function fail_finalize() returns trigger language plpgsql as $$ begin
        if nextval('fail_finalize_count') <= ${throws} then raise exception 'injected finalize failure'; end if;
        return new;
      end $$;
      create trigger fail_finalize before update on heartbeat_runs
        for each row when (new.id = '${runId}' and new.status = 'failed') execute function fail_finalize();
    `));
    onTestFinished(async () => {
      await db.execute(sql.raw("drop function fail_finalize() cascade; drop sequence fail_finalize_count"));
    });

    await heartbeat.__test_executeRunForTesting(runId);

    const failed = await heartbeat.getRun(runId);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "rate_limit_exhausted",
      resultJson: { errorFamily: "rate_limit_exhausted", retryNotBefore: expect.any(String) },
    });
    const retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries).toMatchObject([{ status: "scheduled_retry" }]);
    expect(retries[0]!.scheduledRetryAt!.getTime())
      .toBeGreaterThanOrEqual(Date.parse(failed!.resultJson!.retryNotBefore as string));
  });

  it("keeps the adapter's family and retry time when persisting runtime services throws", async () => {
    const runId = await seedLiveReattach("succeeded");
    const retryNotBefore = new Date(Date.now() + 60 * 60_000).toISOString();
    mockAdapterExecute.mockImplementationOnce(async () => ({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "claude_transient_upstream",
      errorMessage: "upstream overloaded",
      errorFamily: "transient_upstream",
      retryNotBefore,
      runtimeServices: [{ id: randomUUID(), serviceName: "web" }],
    }));
    await db.execute(sql.raw(`
      create function fail_services() returns trigger language plpgsql as $$ begin
        raise exception 'injected runtime service failure';
      end $$;
      create trigger fail_services before insert on workspace_runtime_services
        for each row execute function fail_services();
    `));
    onTestFinished(async () => {
      await db.execute(sql.raw("drop function fail_services() cascade"));
    });

    await heartbeat.__test_executeRunForTesting(runId);

    const failed = await heartbeat.getRun(runId);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "claude_transient_upstream",
      error: expect.stringContaining("injected runtime service failure"),
      resultJson: { errorFamily: "transient_upstream", retryNotBefore },
    });
    const retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries).toMatchObject([{ status: "scheduled_retry" }]);
    expect(retries[0]!.scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(Date.parse(retryNotBefore));
  });

  it.each(["reserved", "launching"] as const)(
    "keeps a six-minute-old pre-adapter run while its %s reservation still owns launch",
    async (state) => {
      // Workspace realization and preRun hooks execute after the run/slot claim
      // but before adapter.invoke. A setup that crosses the five-minute run-row
      // grace must not lose its still-active reservation just before it launches.
      const reservedAt = new Date(Date.now() - 6 * 60 * 1000);
      const { companyId, agentId, runId } = await seedRunFixture({
        adapterType: "opencode_k8s",
        processPid: null,
        processGroupId: null,
        includeIssue: false,
        lastOutputAt: null,
      });
      const reservation = await seedPrelaunchReservation({
        companyId,
        agentId,
        runId,
        state,
        reservedAt,
      });

      const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

      expect(result.runIds).not.toContain(runId);
      const run = await heartbeat.getRun(runId);
      expect(run?.status).toBe("running");
      expect(run?.errorCode).toBeNull();
      const persistedReservation = await db
        .select()
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.id, reservation.id))
        .then((rows) => rows[0]);
      expect(persistedReservation?.releasedAt).toBeNull();
    },
  );

  it("still reaps a pre-adapter run whose reservation-only launch ownership is older than the bounded grace", async () => {
    const reservedAt = new Date(Date.now() - 16 * 60 * 1000);
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
    });
    await seedPrelaunchReservation({
      companyId,
      agentId,
      runId,
      state: "reserved",
      reservedAt,
    });

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).toContain(runId);
    const run = await heartbeat.getRun(runId);
    expect(run?.status).toBe("failed");
    expect(run?.errorCode).toBe("process_lost");
  });

  it("keeps a past-grace pre-adapter run whose executor is still in-process (BLO-33820)", async () => {
    // The reservation shield above is measured from reservedAt and needs no
    // liveness evidence, so a run whose workspace/preRun preparation crosses
    // 15 min was reaped alive with `preAdapterJobLiveness: "unknown"` -- there
    // is no Job yet for the alive-only guard to observe. In-process ownership
    // is the only liveness signal available before Job creation.
    const reservedAt = new Date(Date.now() - 16 * 60 * 1000);
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
    });
    const reservation = await seedPrelaunchReservation({
      companyId,
      agentId,
      runId,
      state: "reserved",
      reservedAt,
    });
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).not.toContain(runId);
    const run = await heartbeat.getRun(runId);
    expect(run?.status).toBe("running");
    expect(run?.errorCode).toBeNull();
    const persistedReservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.id, reservation.id))
      .then((rows) => rows[0]);
    expect(persistedReservation?.releasedAt).toBeNull();
  });

  // BLO-54719: with replicas=2 the reaper on worker B cannot see worker A's
  // process-local activeRunExecutions. A's renewal stamp is the cross-process
  // liveness signal; the module-level Set is shared by every service instance
  // in one process, so "worker B" is simulated by untracking after A renews.
  it("does not reap another worker's in-flight pre-launch run past 15m while its owner renews (BLO-54719)", async () => {
    const reservedAt = new Date(Date.now() - 16 * 60 * 1000);
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
    });
    await seedPrelaunchReservation({ companyId, agentId, runId, state: "launching", reservedAt });
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId); // worker A owns it
    await heartbeat.renewPrelaunchReservationOwnership();
    heartbeat.__test_unsafelyUntrackActiveRunExecution(runId); // worker B's view

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).not.toContain(runId);
    expect((await heartbeat.getRun(runId))?.status).toBe("running");
  });

  it("reaps another worker's pre-launch run once its ownership heartbeat is stale (BLO-54719)", async () => {
    const reservedAt = new Date(Date.now() - 16 * 60 * 1000);
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
    });
    const reservation = await seedPrelaunchReservation({ companyId, agentId, runId, state: "launching", reservedAt });
    // Owner last renewed 3 min ago, then died: past PRELAUNCH_OWNER_STALE_MS.
    await db
      .update(externalRuntimeReservations)
      .set({ updatedAt: new Date(Date.now() - 3 * 60 * 1000) })
      .where(eq(externalRuntimeReservations.id, reservation.id));

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).toContain(runId);
    expect((await heartbeat.getRun(runId))?.errorCode).toBe("process_lost");
  });

  // BLO-55216: same two-worker simulation for a LOCAL-adapter run. Its pid lives
  // in worker A's namespace, so on worker B it reads dead, and the start-lock
  // sweep passes no staleThresholdMs. Only A's updatedAt renewal shields it.
  it("does not reap another worker's live local run while its owner renews (BLO-55216)", async () => {
    const { runId } = await seedRunFixture({ processPid: 999_999_999, includeIssue: false });
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId); // worker A owns it
    await heartbeat.renewPrelaunchReservationOwnership();
    heartbeat.__test_unsafelyUntrackActiveRunExecution(runId); // worker B's view

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).not.toContain(runId);
    expect((await heartbeat.getRun(runId))?.status).toBe("running");
  });

  it("reaps another worker's local run once its owner's renewal is stale (BLO-55216)", async () => {
    const { runId } = await seedRunFixture({ processPid: 999_999_999, includeIssue: false });
    // Owner last renewed 3 min ago, then died: past PRELAUNCH_OWNER_STALE_MS.
    await db
      .update(heartbeatRuns)
      .set({ updatedAt: new Date(Date.now() - 3 * 60 * 1000) })
      .where(eq(heartbeatRuns.id, runId));

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).toContain(runId);
    expect((await heartbeat.getRun(runId))?.errorCode).toBe("process_lost");
  });

  it("does not renew a pre-launch reservation past the hard ceiling (BLO-54719)", async () => {
    const reservedAt = new Date(Date.now() - 46 * 60 * 1000);
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
    });
    const reservation = await seedPrelaunchReservation({ companyId, agentId, runId, state: "launching", reservedAt });
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId);
    await heartbeat.renewPrelaunchReservationOwnership();
    heartbeat.__test_unsafelyUntrackActiveRunExecution(runId);

    const [row] = await db
      .select({ updatedAt: externalRuntimeReservations.updatedAt })
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.id, reservation.id));
    expect(row.updatedAt.getTime()).toBe(reservation.updatedAt.getTime());
  });

  it("reaps an in-process pre-adapter run past the hard ceiling (BLO-33820 wedge bound)", async () => {
    const reservedAt = new Date(Date.now() - 46 * 60 * 1000);
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
    });
    await seedPrelaunchReservation({
      companyId,
      agentId,
      runId,
      state: "reserved",
      reservedAt,
    });
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).toContain(runId);
    expect((await heartbeat.getRun(runId))?.errorCode).toBe("process_lost");
  });

  // BLO-33385: a pre-adapter process_lost destroys a ONE-SHOT issue wake
  // (issue_comment_mentioned, missing_issue_comment, ...). Nothing redelivers
  // those, so before this fix the issue was released and stranded. Only
  // PR-review runs were retried; these two pin the widened gate and the
  // BLO-7913 boundary it must not cross.
  it("retries an issue-scoped pre-adapter process_lost exactly once so the one-shot wake survives (BLO-33385)", async () => {
    const { agentId, runId, issueId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      processPid: null,
      processGroupId: null,
      lastOutputAt: null,
      // Deliberately NOT a pr_review context: this is the shape that got no
      // retry before the fix.
      contextSnapshot: { wakeReason: "issue_comment_mentioned" },
    });

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    expect(result.runIds).toContain(runId);

    const lostRun = await heartbeat.getRun(runId);
    expect(lostRun?.status).toBe("failed");
    expect(lostRun?.errorCode).toBe("process_lost");
    expect(lostRun?.error).toContain("retrying once");
    // The parent carries the spent budget, so a second loss on the retry
    // chain fails the `< 1` bound and stays terminal.
    expect(lostRun?.processLossRetryCount).toBe(1);

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    const retryRuns = runs.filter((row) => row.retryOfRunId === runId);
    expect(retryRuns).toHaveLength(1);
    expect(["queued", "running"]).toContain(retryRuns[0]?.status);
    expect(retryRuns[0]?.processLossRetryCount).toBe(1);
    expect(retryRuns[0]?.contextSnapshot).toMatchObject({
      wakeReason: "process_lost_retry",
      retryOfRunId: runId,
      issueId,
    });

    // The retry is the SINGLE continuation for this issue: promotion is
    // suppressed, so no second runnable path is created beside it.
    expect(runs).toHaveLength(2);
  });

  it("releases context and sibling issue locks when the orphan reaper adopts a retry that owns no lock (BLO-21525)", async () => {
    const { companyId, agentId, runId, issueId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      processPid: null,
      processGroupId: null,
      lastOutputAt: null,
      contextSnapshot: { wakeReason: "issue_comment_mentioned" },
    });
    const { siblingIssueId, retryRunId } = await seedAdoptedRetryAndSiblingLock({ companyId, agentId, runId });

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    expect(result.runIds).toContain(runId);

    // Adopted, not duplicated.
    const retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries.map((row) => row.id)).toEqual([retryRunId]);

    await expectIssueLockReleased(issueId);
    await expectIssueLockReleased(siblingIssueId);
  });

  it("leaves a pre-adapter process_lost with no issue id terminal, with no retry (BLO-7913 non-regression)", async () => {
    // Timer/maintenance runs self-redeliver, so retrying them only leaks.
    const { agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
      contextSnapshot: { wakeReason: "heartbeat_timer" },
    });

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    expect(result.runIds).toContain(runId);

    const lostRun = await heartbeat.getRun(runId);
    expect(lostRun?.status).toBe("failed");
    expect(lostRun?.errorCode).toBe("process_lost");
    expect(lostRun?.error).not.toContain("retrying once");
    expect(lostRun?.processLossRetryCount ?? 0).toBe(0);

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs.filter((row) => row.retryOfRunId === runId)).toHaveLength(0);
    expect(runs).toHaveLength(1);
  });

  it(
    "leaves a pre-adapter process_lost monitor dispatch terminal while a future monitor wake remains (BLO-33385 review)",
    async () => {
      // The widened pre-adapter gate must not swallow `issue_monitor_due`: that
      // wake is redelivered by the monitor, so a retry here would race the
      // scheduled redelivery and produce two continuations for one issue. The
      // sibling test above covers the same wake reason on a NON-external adapter,
      // which never reaches this branch -- `opencode_k8s` is what makes it
      // pre-adapter, and is the shape the review flagged as unguarded.
      const { companyId, agentId, runId, issueId } = await seedRunFixture({
        adapterType: "opencode_k8s",
        agentStatus: "idle",
        processPid: null,
        processGroupId: null,
        lastOutputAt: null,
        contextSnapshot: { wakeReason: "issue_monitor_due" },
      });
      await db
        .update(issues)
        .set({ monitorNextCheckAt: new Date("2099-03-19T00:00:00.000Z") })
        .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));

      const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
      expect(result.runIds).toContain(runId);

      const lostRun = await heartbeat.getRun(runId);
      expect(lostRun?.status).toBe("failed");
      expect(lostRun?.errorCode).toBe("process_lost");
      expect(lostRun?.error).not.toContain("retrying once");
      expect(lostRun?.processLossRetryCount ?? 0).toBe(0);

      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
      expect(runs.filter((row) => row.retryOfRunId === runId)).toHaveLength(0);
      expect(runs).toHaveLength(1);

      // The wake that survives is the monitor's own, untouched by the reap.
      const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((r) => r[0]);
      expect(issue?.monitorNextCheckAt?.toISOString()).toBe("2099-03-19T00:00:00.000Z");
    },
  );

  it("immediately reaps a fresh exact-missing Job and records that adapter invocation started", async () => {
    const jobName = "agent-opencode-restart-missing";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      externalRunId: jobName,
      lastOutputAt: new Date(),
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    const reservation = await seedLaunchedReservation({
      companyId,
      agentId,
      runId,
      jobName,
    });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).toContain(runId);
    const finalizedRun = await heartbeat.getRun(runId);
    expect(finalizedRun).toMatchObject({
      status: "failed",
      errorCode: "job_missing",
      resultJson: {
        externalLifecycleRecovery: expect.objectContaining({ adapterInvocationStarted: true }),
      },
    });
    expect(finalizedRun && shouldScheduleAutomaticRunRetry(finalizedRun)).toBe(false);
    const persistedReservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.id, reservation.id))
      .then((rows) => rows[0]);
    expect(persistedReservation).toMatchObject({
      state: "released",
      releaseReason: "job_missing",
    });
  });

  it("settles a shared start-lock sweep that promotes a deferred wake for an idle external agent (BLO-35940)", async () => {
    // The shared sweep finalizes this run and promotes the deferred wake, which
    // dispatches the now-idle agent through `withAgentStartLock` and awaits it.
    // That dispatch's own start-lock reap used to join the sweep awaiting it,
    // so neither promise ever settled and every later start queued behind them.
    const jobName = "agent-opencode-shared-sweep-promote";
    const { companyId, agentId, runId, issueId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      processPid: null,
      processGroupId: null,
      includeIssue: true,
      externalRunId: jobName,
      lastOutputAt: new Date(),
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    const wakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "timer",
      status: "deferred_issue_execution",
      payload: { issueId },
    });
    mockListManagedAgentJobs.mockImplementation(async () => []);
    mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
      name === jobName ? { phase: "missing" as const, reason: "NotFound" as const, name } : null,
    );
    // Pods observable and none belong to the run: quiescence is proven, so the
    // successor is promoted rather than held (see the BLO-21460 tests).
    mockListManagedAgentPods.mockImplementation(async () => []);
    // The run the promoted dispatch launches reaps too, once released. It is
    // detached and outlives the sweep, so it must coalesce like any caller.
    let releaseLaunchedRun!: () => void;
    const launchedRunGate = new Promise<void>((resolve) => {
      releaseLaunchedRun = resolve;
    });
    let launchedRunReap: string | undefined;
    mockAdapterExecute.mockImplementationOnce(async () => {
      await launchedRunGate;
      launchedRunReap = await heartbeat.reapOrphanedRunsForStartLock();
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, provider: "test", model: "test-model" };
    });

    try {
      // Entered holding a start lock, as the reap phase of a dispatch is.
      const sweep = withAgentStartLock(randomUUID(), () => heartbeat.reapOrphanedRunsForStartLock(), {
        onCoalesced: () => "coalesced" as const,
      });
      const outcome = await Promise.race([
        sweep.then(() => "settled" as const),
        new Promise<"deadlocked">((resolve) => setTimeout(() => resolve("deadlocked"), SHARED_SWEEP_SETTLE_BOUND_MS).unref()),
      ]);

      expect(outcome).toBe("settled");
      expect(await heartbeat.getRun(runId)).toMatchObject({ status: "failed", errorCode: "job_missing" });
      // Without these the test could pass by never reaching the nested reap:
      // the wake was promoted, and the promoted dispatch ran its own sweep.
      const wake = await db
        .select({ status: agentWakeupRequests.status })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeId))
        .then((rows) => rows[0]);
      expect(wake?.status).not.toBe("deferred_issue_execution");
      expect(mockListManagedAgentJobs).toHaveBeenCalledTimes(2);

      releaseLaunchedRun();
      await vi.waitFor(() => expect(launchedRunReap).toBeDefined(), { timeout: SHARED_SWEEP_SETTLE_BOUND_MS });
      expect(launchedRunReap).not.toBe("nested");
    } finally {
      releaseLaunchedRun();
      mockListManagedAgentJobs.mockImplementation(async () => null);
      mockReadAgentJobRunStatusByName.mockImplementation(async () => null);
      mockListManagedAgentPods.mockImplementation(async () => null);
    }
  });

  it("records an external-finalizer failure immediately after the terminal claim", async () => {
    __resetMetricsForTest();
    const jobName = "agent-opencode-missing-metric";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      externalRunId: jobName,
      lastOutputAt: new Date(),
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });

    const originalUpdate = db.update.bind(db);
    const updateSpy = vi.spyOn(db, "update").mockImplementation(((table) => {
      if (table === agentWakeupRequests) throw new Error("wakeup persistence unavailable");
      return originalUpdate(table);
    }) as typeof db.update);

    try {
      await expect(
        heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true }),
      ).rejects.toThrow("wakeup persistence unavailable");
      // BLO-70509: the verdict records what was observed, not null/null.
      expect(await heartbeat.getRun(runId)).toMatchObject({
        status: "failed",
        errorCode: "job_missing",
        resultJson: expect.objectContaining({
          externalLifecycleRecovery: expect.objectContaining({
            jobReason: "job_missing:exact_not_found",
            jobMessage: expect.stringContaining(`"jobName":"${jobName}"`),
          }),
        }),
      });
      const { body: metrics } = await renderMetrics();
      expect(metrics.split("\n")).toContain(
        // BLO-17953 A1f: agent_id is retained for EVERY error code (roster-bounded),
        // so job_missing now carries real agent attribution. issue_id stays "none" —
        // it is the unbounded label and remains gated on k8s_pod_schedule_failed.
        `paperclip_heartbeat_run_failed_total{agent_id="${agentId}",issue_id="none",adapter="opencode_k8s",error_code="job_missing",invocation_source="other",isolation_mode="unknown"} 1`,
      );
    } finally {
      updateSpy.mockRestore();
      __resetMetricsForTest();
    }
  });

  it("recovers terminal ownership and side effects after connection failures", async () => {
    __resetMetricsForTest();
    const jobName = "agent-opencode-ambiguous-terminal-claim";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      externalRunId: jobName,
      lastOutputAt: new Date(),
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    mockListManagedAgentJobs.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValue({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });
    setHeartbeatRunRuntimeStatus({
      companyId,
      issueId: null,
      agentId,
      runId,
      phase: "run_activity",
      message: "Waiting for external lifecycle reconciliation",
    });
    const liveEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
      liveEvents.push(event);
    });

    const originalUpdate = db.update.bind(db);
    const originalSelect = db.select.bind(db);
    let injectAmbiguousResponse = true;
    let injectOwnershipReadFailure = true;
    const updateSpy = vi.spyOn(db, "update").mockImplementation(((table) => {
      const updateBuilder = originalUpdate(table);
      if (table !== heartbeatRuns) return updateBuilder;

      const originalSet = updateBuilder.set.bind(updateBuilder);
      updateBuilder.set = ((values: Record<string, unknown>) => {
        const setBuilder = originalSet(values);
        const recovery = (values.resultJson as { externalLifecycleRecovery?: unknown } | undefined)
          ?.externalLifecycleRecovery as { terminalClaimToken?: unknown } | undefined;
        if (!recovery?.terminalClaimToken) return setBuilder;

        const originalWhere = setBuilder.where.bind(setBuilder);
        setBuilder.where = ((condition: Parameters<typeof originalWhere>[0]) => {
          const whereBuilder = originalWhere(condition);
          const originalReturning = whereBuilder.returning.bind(whereBuilder);
          whereBuilder.returning = ((...args: Parameters<typeof originalReturning>) => {
            const query = originalReturning(...args);
            const originalThen = query.then.bind(query);
            query.then = (async (...thenArgs: Parameters<typeof originalThen>) => {
              const rows = await originalThen(...thenArgs);
              if (injectAmbiguousResponse) {
                injectAmbiguousResponse = false;
                throw Object.assign(new Error("connection lost after commit"), { code: "08006" });
              }
              return rows;
            }) as typeof query.then;
            return query;
          }) as typeof whereBuilder.returning;
          return whereBuilder;
        }) as typeof setBuilder.where;
        return setBuilder;
      }) as typeof updateBuilder.set;
      return updateBuilder;
    }) as typeof db.update);
    const selectSpy = vi
      .spyOn(db, "select")
      .mockImplementation(((...args: Parameters<typeof db.select>) => {
        if (!injectAmbiguousResponse && injectOwnershipReadFailure) {
          injectOwnershipReadFailure = false;
          throw Object.assign(new Error("connection unavailable during ownership read"), {
            code: "08006",
          });
        }
        return originalSelect(...args);
      }) as typeof db.select);

    const sample =
      // BLO-17953 A1f: agent_id retained for every error code; issue_id still gated.
      `paperclip_heartbeat_run_failed_total{agent_id="${agentId}",issue_id="none",adapter="opencode_k8s",error_code="job_missing",invocation_source="other",isolation_mode="unknown"} 1`;
    try {
      const firstPass = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
      expect(firstPass.runIds).toContain(runId);
      expect(await heartbeat.getRun(runId)).toMatchObject({
        status: "failed",
        errorCode: "job_missing",
      });
      expect((await renderMetrics()).body.split("\n")).toContain(sample);
      expect(getHeartbeatRunRuntimeStatus(runId)).toBeNull();
      await drainOutbox();
      expect(
        liveEvents.filter(
          (event) => event.type === "heartbeat.run.status" && event.payload.runId === runId,
        ),
      ).toHaveLength(1);
      expect(
        emittedPluginEvents.filter(
          (event) => event.eventType === "agent.run.failed" && event.entityId === runId,
        ),
      ).toHaveLength(1);

      await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
      expect((await renderMetrics()).body.split("\n")).toContain(sample);
      await drainOutbox();
      expect(
        liveEvents.filter(
          (event) => event.type === "heartbeat.run.status" && event.payload.runId === runId,
        ),
      ).toHaveLength(1);
      expect(
        emittedPluginEvents.filter(
          (event) => event.eventType === "agent.run.failed" && event.entityId === runId,
        ),
      ).toHaveLength(1);
    } finally {
      unsubscribe();
      clearHeartbeatRunRuntimeStatus(runId);
      selectSpy.mockRestore();
      updateSpy.mockRestore();
      __resetMetricsForTest();
    }
  });

  it("preserves an exact-head GitHub review when its external Job disappears", async () => {
    const jobName = "agent-opencode-review-posted";
    const headSha = "075a9aeff53a229199ab0583e916f33c22459983";
    const { companyId, agentId, runId, issueId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      externalRunId: jobName,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: `pr_review:blockcast/onprem-k8s:1648:${headSha}`,
        githubRepoFullName: "Blockcast/onprem-k8s",
        githubPrNumber: 1648,
        githubHeadSha: headSha,
      },
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    await db
      .update(heartbeatRuns)
      .set({
        resultJson: {
          summary: `Posted the consolidated Ally review on #1648 at ${headSha}.`,
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    mockGithubHasReviewerEvidenceForPr.mockResolvedValueOnce({ found: true, via: "review" });
    await db.insert(issueComments).values({
      companyId,
      issueId,
      authorAgentId: agentId,
      createdByRunId: runId,
      body: "Submitted GitHub review 4781882116 and recorded the terminal outcome.",
    });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).toContain(runId);
    expect(mockGithubHasReviewerEvidenceForPr).toHaveBeenCalledWith({
      repoFullName: "Blockcast/onprem-k8s",
      prNumber: 1648,
      headSha,
    });
    expect(mockGithubHasReviewerEvidenceForPr).toHaveBeenCalledTimes(1);
    expect(await heartbeat.getRun(runId)).toMatchObject({
      status: "succeeded",
      errorCode: null,
      resultJson: expect.objectContaining({
        externalLifecycleRecovery: expect.objectContaining({
          reason: "job_missing_recorded_outcome_preserved",
        }),
      }),
    });
    const retries = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries).toHaveLength(0);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments.filter((comment) => comment.body.includes("Submitted GitHub review 4781882116")))
      .toHaveLength(1);
    expect(comments.map((comment) => comment.body)).toContain(SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_BODY);
    const dispositionWakeups = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(dispositionWakeups.some((wakeup) => wakeup.reason === "finish_successful_run_handoff"))
      .toBe(true);
  });

  it("does not preserve a local review claim without trusted-App GitHub evidence", async () => {
    const jobName = "agent-opencode-untrusted-review-claim";
    const headSha = "075a9aeff53a229199ab0583e916f33c22459983";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      externalRunId: jobName,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: `pr_review:blockcast/onprem-k8s:1648:${headSha}`,
        githubRepoFullName: "Blockcast/onprem-k8s",
        githubPrNumber: 1648,
        githubHeadSha: headSha,
      },
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    await db
      .update(heartbeatRuns)
      .set({ resultJson: { summary: `Posted the consolidated Ally review on #1648 at ${headSha}.` } })
      .where(eq(heartbeatRuns.id, runId));
    mockGithubHasReviewerEvidenceForPr.mockResolvedValueOnce({ found: false });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });
    const previousGateContext = process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
    process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = "review/ally-complete";

    let result: Awaited<ReturnType<typeof heartbeat.reapOrphanedRuns>>;
    try {
      result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    } finally {
      if (previousGateContext === undefined) {
        delete process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
      } else {
        process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = previousGateContext;
      }
    }

    expect(result.runIds).toContain(runId);
    expect(mockGithubHasReviewerEvidenceForPr).toHaveBeenCalledWith({
      repoFullName: "Blockcast/onprem-k8s",
      prNumber: 1648,
      headSha,
    });
    expect(await heartbeat.getRun(runId)).toMatchObject({
      status: "failed",
      errorCode: "job_missing",
      resultJson: {
        externalLifecycleRecovery: expect.objectContaining({ adapterInvocationStarted: true }),
      },
    });
    const retries = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries.some((retry) =>
      (retry.contextSnapshot as Record<string, unknown> | null)?.source === "issue.continuation_recovery"
    )).toBe(false);
    expect(retries.every((retry) =>
      (retry.contextSnapshot as Record<string, unknown> | null)?.allowDeliverableWork === false
    )).toBe(true);
    const gateDeliveries = await db
      .select()
      .from(githubCommitStatusDeliveries)
      .where(eq(githubCommitStatusDeliveries.sourceRunId, runId));
    expect(gateDeliveries).toHaveLength(1);
    expect(gateDeliveries[0]).toMatchObject({
      context: "review/ally-complete",
      repoFullName: "Blockcast/onprem-k8s",
      sha: headSha,
      state: "failure",
      status: "queued",
    });
  });

  it("tells the linked Paperclip issue when a reviewer run ends without a confirmed review (BLO-33589)", async () => {
    // The commit status is the ONLY place this outcome was ever written. On
    // Blockcast/libmmt#444 that status said "ended ambiguously and was not
    // replayed" at 2026-09-12T20:02:59Z and nothing in Paperclip ever learned
    // it: no wake, no comment, no retry. The requesting agent had already ended
    // its run believing it handed off, so the PR read as ordinary reviewer
    // latency for 10h06m while four sibling PRs were reviewed in 5-10 minutes.
    //
    // Asserted on the Paperclip side (issue comment + wake) rather than on the
    // GitHub status fixture, which is what the existing test above covers.
    const jobName = "agent-opencode-ambiguous-review-notifies-issue";
    const headSha = "ae43eed59d9a2fb0c21fe1b1dad7b013a9d02668";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      externalRunId: jobName,
      // No issue on the reviewer run itself: a PR-review wake for an external
      // repo is not bound to a Paperclip issue, which is exactly the `!issue`
      // finalizer branch #444 took.
      includeIssue: false,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: `pr_review:Blockcast/libmmt:444:${headSha}`,
        githubRepoFullName: "Blockcast/libmmt",
        githubPrNumber: 444,
        githubPrUrl: "https://github.com/Blockcast/libmmt/pull/444",
        githubHeadSha: headSha,
      },
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    await db
      .update(heartbeatRuns)
      .set({ resultJson: { summary: `Posted the consolidated Ally review on #444 at ${headSha}.` } })
      .where(eq(heartbeatRuns.id, runId));

    // The requesting side: a separate issue owned by a separate agent, linked
    // to the PR by its `pull_request` work product, parked `in_review` waiting
    // for exactly this review.
    const authorAgentId = randomUUID();
    const authorIssueId = randomUUID();
    await db.insert(agents).values({
      id: authorAgentId,
      companyId,
      name: "PlayersEngineer",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: authorIssueId,
      companyId,
      title: "BLO-32722 layer ownership carries media",
      status: "in_review",
      priority: "high",
      assigneeAgentId: authorAgentId,
      responsibleUserId: "responsible-user",
      issueNumber: 444,
      identifier: "TAUTHOR-444",
    });
    await db.insert(issueWorkProducts).values({
      companyId,
      issueId: authorIssueId,
      type: "pull_request",
      provider: "github",
      externalId: "Blockcast/libmmt#444",
      title: "BLO-32722 layer ownership carries media",
      url: "https://github.com/Blockcast/libmmt/pull/444",
      status: "ready_for_review",
    });

    mockGithubHasReviewerEvidenceForPr.mockResolvedValueOnce({ found: false });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });
    const previousGateContext = process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
    process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = "review/ally-complete";
    try {
      await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    } finally {
      if (previousGateContext === undefined) {
        delete process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
      } else {
        process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = previousGateContext;
      }
    }

    const [comments, wakeups, gateDeliveries] = await Promise.all([
      db.select().from(issueComments).where(eq(issueComments.issueId, authorIssueId)),
      db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, authorAgentId)),
      db
        .select()
        .from(githubCommitStatusDeliveries)
        .where(eq(githubCommitStatusDeliveries.sourceRunId, runId)),
    ]);

    // The GitHub half still happens — this adds a reader, it does not move one.
    expect(gateDeliveries).toHaveLength(1);
    expect(gateDeliveries[0]).toMatchObject({ sha: headSha, state: "failure" });

    const notice = comments.filter((comment) =>
      comment.body.includes("Ally review did not land on")
    );
    expect(notice).toHaveLength(1);
    expect(notice[0]?.authorType).toBe("system");
    expect(notice[0]?.body).toContain("Blockcast/libmmt#444");
    expect(notice[0]?.body).toContain(headSha);
    // The terminal fact itself, in words, not just a link to a red check.
    expect(notice[0]?.body).toContain("No review was posted by that run");
    // BLO-34699: and NOT a claim about the queue, which this notice never read.
    // "none is coming for this head — a terminal outcome, not reviewer latency"
    // was measured false on Blockcast/pim-multicast-gateway#3237 at the moment
    // it was written, with a queued reviewer run for that exact head 4.67h old.
    expect(notice[0]?.body).not.toContain("none is coming");
    expect(notice[0]?.body).not.toContain("not reviewer latency");
    // BLO-37268: and it must not prescribe the destructive remedy. Measured on
    // Blockcast/multicast#778: the notice fired twice telling the assignee to
    // push a new head; the review it declared absent landed on that exact head
    // 72 minutes after the second notice, and a push would have voided it plus
    // 10/10 green required contexts. (PEN-4663: the pending markers used to be
    // counted here too. They are not a cost of a push -- see below.)
    // Regex, not substring: master's own replacement wording was "pushing a new
    // head voids any at-head attestation and is the last resort" — the same
    // destructive advice one inflection apart, which toContain("push a new
    // head") passes on. Mutation-tested: that wording trips this and not the
    // substring form.
    expect(notice[0]?.body).not.toMatch(/push(?:ing)? a new head/i);
    // The band that lets a reader tell a dead review from a slow one (BLO-34410).
    // Pattern, not literal: this asserts that a band IS named, not that it is
    // forever 4h11m. BLO-34410 invites re-measurement, and a re-measure should
    // not turn a correct notice into a red test.
    expect(notice[0]?.body).toMatch(/p50 of ~\d+h\d+m/);
    // ...and the two things a push actually costs, named.
    expect(notice[0]?.body).toContain("still in flight");
    expect(notice[0]?.body).toContain("green required-check set");
    // PEN-4663: it must NOT name a third cost that does not exist. A new head
    // does not void a pending review-request marker: the marker request wakes
    // under `github_pr_review_requested`, which buildPrReviewerWakeIdempotencyKey
    // keys to the GitHub COMMENT ID, not the head -- only `github_pr_synchronized`
    // is head-scoped (PEN-2865). Regex and not substring, and two of them, so the
    // clause cannot come back by paraphrase: #2980 caught this exact wording
    // propagating into a `gateSignals` doc-string, which is how PEN-4663 was found.
    expect(notice[0]?.body).not.toMatch(/voids every pending review-request marker/i);
    expect(notice[0]?.body).not.toMatch(/marker[^.]{0,60}at the old head/i);
    // The support that replaced it must be the honest one: a push DOES wake the
    // reviewer, so the warning argues from cost rather than from ineffectiveness.
    // Asserted positively, because dropping the clause and leaving a bare
    // prohibition would satisfy the negatives above while losing the reason.
    expect(notice[0]?.body).toMatch(/argument from cost, not from ineffectiveness/i);
    expect(notice[0]?.body).toMatch(/push DOES wake the reviewer/i);
    // The fix must not strip the notice's useful content: run id, head, PR URL.
    expect(notice[0]?.body).toContain(runId);
    expect(notice[0]?.body).toContain("https://github.com/Blockcast/libmmt/pull/444");

    // The comment is the durable artifact; the wake is what actually reaches an
    // agent. `in_review` is excluded from inbox-lite by design, so without this
    // the issue would sit exactly as silently as it did on #444.
    const gateWakes = wakeups.filter((wakeup) => wakeup.reason === "github_pr_review_gate_failed");
    expect(gateWakes).toHaveLength(1);
    expect(gateWakes[0]?.payload).toMatchObject({
      issueId: authorIssueId,
      repoFullName: "Blockcast/libmmt",
      prNumber: 444,
      headSha,
      prReviewGateFailureReason: "non_retryable_external_lifecycle",
      reviewerRunId: runId,
    });
  });

  it.each([
    { name: "PR already merged", suppressed: true, prState: "closed", merged: true, evidenceAtNotice: false },
    { name: "PR closed unmerged", suppressed: true, prState: "closed", merged: false, evidenceAtNotice: false },
    { name: "clean review already at head", suppressed: true, prState: "open", merged: false, evidenceAtNotice: true },
    { name: "open PR, no review at head", suppressed: false, prState: "open", merged: false, evidenceAtNotice: false },
  ])("re-reads the artifact before the failed-gate notice: $name (BLO-36049)", async (c) => {
    // Measured on Blockcast/paperclip#1375: the notice landed 2h20m after the
    // PR merged and ~1d21h after the clean at-head review it implied was
    // missing. The notifier reported its own run and never re-read the PR.
    const jobName = `agent-opencode-gate-notice-${c.prState}-${c.merged}-${c.evidenceAtNotice}`;
    const headSha = "1375aa5e4e5092fc66f689e5ba1ec7cf45e66250";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      externalRunId: jobName,
      includeIssue: false,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: `pr_review:Blockcast/libmmt:1375:${headSha}`,
        githubRepoFullName: "Blockcast/libmmt",
        githubPrNumber: 1375,
        githubPrUrl: "https://github.com/Blockcast/libmmt/pull/1375",
        githubHeadSha: headSha,
      },
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    const authorAgentId = randomUUID();
    const authorIssueId = randomUUID();
    await db.insert(agents).values({
      id: authorAgentId,
      companyId,
      name: "PlayersEngineer",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: authorIssueId,
      companyId,
      title: "gate notice owner",
      status: "in_review",
      priority: "high",
      assigneeAgentId: authorAgentId,
      issueNumber: 1375,
      identifier: "TAUTHOR-1375",
    });
    await db.insert(issueWorkProducts).values({
      companyId,
      issueId: authorIssueId,
      type: "pull_request",
      provider: "github",
      externalId: "Blockcast/libmmt#1375",
      title: "gate notice owner",
      url: "https://github.com/Blockcast/libmmt/pull/1375",
      status: "ready_for_review",
    });

    // The completion path must still see NO evidence, so the failure really is
    // queued and the notifier really is reached — otherwise "no notice" below
    // would pass vacuously. Evidence flips only once the notifier's own PR read
    // has happened, i.e. a review that landed between the run and the notice.
    let notifierReadPr = false;
    mockGithubGetPullRequestGate.mockImplementation(async () => {
      notifierReadPr = true;
      return { state: c.prState, merged: c.merged };
    });
    mockGithubHasReviewerEvidenceForPr.mockImplementation(async () =>
      c.evidenceAtNotice && notifierReadPr ? { found: true, via: "review" } : { found: false }
    );
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({ phase: "missing", reason: "NotFound", name: jobName });
    const previousGateContext = process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
    process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = "review/ally-complete";
    try {
      await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    } finally {
      if (previousGateContext === undefined) delete process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
      else process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = previousGateContext;
      mockGithubGetPullRequestGate.mockResolvedValue({ state: "open", merged: false });
      mockGithubHasReviewerEvidenceForPr.mockResolvedValue({ found: false });
    }

    const [comments, wakeups, gateDeliveries] = await Promise.all([
      db.select().from(issueComments).where(eq(issueComments.issueId, authorIssueId)),
      db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, authorAgentId)),
      db.select().from(githubCommitStatusDeliveries).where(eq(githubCommitStatusDeliveries.sourceRunId, runId)),
    ]);
    expect(gateDeliveries).toHaveLength(1);
    expect(notifierReadPr).toBe(true);
    const notice = comments.filter((comment) => comment.body.includes("Ally review did not land on"));
    const gateWakes = wakeups.filter((wakeup) => wakeup.reason === "github_pr_review_gate_failed");
    expect(notice).toHaveLength(c.suppressed ? 0 : 1);
    expect(gateWakes).toHaveLength(c.suppressed ? 0 : 1);
    if (!c.suppressed) {
      // AC4: the status is only queued here; the notice must not claim it was set.
      expect(notice[0]?.body).not.toMatch(/set to `failure`/);
      expect(notice[0]?.body).toContain("is queued for that commit");
    }
  });

  it("notifies only the issue the PR owns, not every issue its body mentions (BLO-37225)", async () => {
    // A PR work product row is written for EVERY issue the PR references
    // anywhere — the row is evidence about the PR, not a wake. The notifier read
    // that join as the link set, so one failed reviewer run fanned this notice
    // out to every BLO id in the PR body. Measured on Blockcast/paperclip#2062:
    // 7 issues across 2 lanes, ~10 notices each over 91 minutes, and the worst
    // recipient was an issue whose only appearance in the body was a sentence
    // saying the PR deliberately does not touch it.
    //
    // Shape matters: the webhook writes the SAME resolved owning set onto every
    // fanned-out row, so a mention row is not distinguishable by a missing or
    // empty field — only by comparing that set against the issue holding it.
    const jobName = "agent-opencode-ambiguous-review-owner-only";
    const headSha = "c41b8f6a2d7e5093b1ac4f8e2d6b70915ce3a842";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      externalRunId: jobName,
      includeIssue: false,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: `pr_review:Blockcast/libmmt:448:${headSha}`,
        githubRepoFullName: "Blockcast/libmmt",
        githubPrNumber: 448,
        githubHeadSha: headSha,
      },
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });

    const ownerAgentId = randomUUID();
    await db.insert(agents).values({
      id: ownerAgentId,
      companyId,
      name: "PlayersEngineerOwnerOnly",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    // A owns the PR; B and C are the provenance-citation / "not touched"
    // recipients. All three are wakeable (assigned, live status) so the
    // assertion below cannot pass for the incidental reason that B and C had
    // nowhere for a wake to land.
    const seeded = [
      { identifier: "TOWNER-448", issueNumber: 448 },
      { identifier: "TMENTION-449", issueNumber: 449 },
      { identifier: "TMENTION-450", issueNumber: 450 },
    ].map((row) => ({ ...row, id: randomUUID() }));
    for (const row of seeded) {
      await db.insert(issues).values({
        id: row.id,
        companyId,
        title: `${row.identifier} review-gate fanout`,
        status: "in_review",
        priority: "high",
        assigneeAgentId: ownerAgentId,
        responsibleUserId: "responsible-user",
        issueNumber: row.issueNumber,
        identifier: row.identifier,
      });
      await db.insert(issueWorkProducts).values({
        companyId,
        issueId: row.id,
        type: "pull_request",
        provider: "github",
        externalId: "Blockcast/libmmt#448",
        title: "TOWNER-448 review-gate fanout",
        url: "https://github.com/Blockcast/libmmt/pull/448",
        status: "ready_for_review",
        // Same owning set on every row — exactly what the webhook writes.
        metadata: { owningIdentifiers: ["TOWNER-448"] },
      });
    }

    mockGithubHasReviewerEvidenceForPr.mockResolvedValueOnce({ found: false });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });
    const previousGateContext = process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
    process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = "review/ally-complete";
    try {
      await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    } finally {
      if (previousGateContext === undefined) {
        delete process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
      } else {
        process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = previousGateContext;
      }
    }

    const [comments, wakeups] = await Promise.all([
      db.select().from(issueComments).where(
        inArray(issueComments.issueId, seeded.map((row) => row.id)),
      ),
      db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, ownerAgentId)),
    ]);
    const notices = comments.filter((comment) =>
      comment.body.includes("Ally review did not land on")
    );
    // The owner still gets it, unchanged — narrowing the recipient set must not
    // cost the notice BLO-33589 added.
    expect(notices.map((comment) => comment.issueId)).toEqual([seeded[0]!.id]);
    // Control: the per-(run, issue) idempotency guard is untouched.
    expect(notices[0]?.idempotencyKey).toBe(`pr_review_gate_failed:${runId}:${seeded[0]!.id}`);
    const gateWakes = wakeups.filter((wakeup) => wakeup.reason === "github_pr_review_gate_failed");
    expect(gateWakes).toHaveLength(1);
    expect(gateWakes[0]?.payload).toMatchObject({ issueId: seeded[0]!.id, prNumber: 448 });

    // Re-finalizing the same run is still a no-op on the owner, so the fix did
    // not trade a fanout for a duplicate.
    await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    const after = await db.select().from(issueComments).where(
      inArray(issueComments.issueId, seeded.map((row) => row.id)),
    );
    expect(
      after.filter((comment) => comment.body.includes("Ally review did not land on")),
    ).toHaveLength(1);
  });

  it("notifies nobody when the PR's recorded owning set is empty (BLO-37225)", async () => {
    // `owningIdentifiers: []` is authoritative -- no tier named an owner, so the
    // webhook already dropped the author wake (`no_owning_reference`) while still
    // writing a row per mentioned issue. Every row here is a mention; the
    // notifier chooses silence rather than falling back to the mention set.
    const jobName = "agent-opencode-ambiguous-review-empty-owners";
    const headSha = "5d02e9b7c1a84f36e0b9d2c7a5f18e4b3c6d9a01";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      externalRunId: jobName,
      includeIssue: false,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: `pr_review:Blockcast/libmmt:451:${headSha}`,
        githubRepoFullName: "Blockcast/libmmt",
        githubPrNumber: 451,
        githubHeadSha: headSha,
      },
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });

    const ownerAgentId = randomUUID();
    await db.insert(agents).values({
      id: ownerAgentId,
      companyId,
      name: "PlayersEngineerEmptyOwners",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    // Assigned and live, so an empty result cannot come from nowhere to land.
    const seeded = [
      { identifier: "TEMPTY-452", issueNumber: 452 },
      { identifier: "TEMPTY-453", issueNumber: 453 },
    ].map((row) => ({ ...row, id: randomUUID() }));
    for (const row of seeded) {
      await db.insert(issues).values({
        id: row.id,
        companyId,
        title: `${row.identifier} review-gate empty owners`,
        status: "in_review",
        priority: "high",
        assigneeAgentId: ownerAgentId,
        responsibleUserId: "responsible-user",
        issueNumber: row.issueNumber,
        identifier: row.identifier,
      });
      await db.insert(issueWorkProducts).values({
        companyId,
        issueId: row.id,
        type: "pull_request",
        provider: "github",
        externalId: "Blockcast/libmmt#451",
        title: "review-gate empty owners",
        url: "https://github.com/Blockcast/libmmt/pull/451",
        status: "ready_for_review",
        metadata: { owningIdentifiers: [] },
      });
    }

    mockGithubHasReviewerEvidenceForPr.mockResolvedValueOnce({ found: false });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });
    const infoSpy = vi.spyOn(logger, "info");
    let infoCalls: unknown[][] = [];
    const previousGateContext = process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
    process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = "review/ally-complete";
    try {
      await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    } finally {
      infoCalls = infoSpy.mock.calls.slice();
      infoSpy.mockRestore();
      if (previousGateContext === undefined) {
        delete process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
      } else {
        process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = previousGateContext;
      }
    }

    // Positive control: the notifier ran and filtered both rows out, rather than
    // never being reached or throwing (its caller swallows errors).
    expect(infoCalls).toContainEqual([
      expect.objectContaining({ runId, prNumber: 451, mentionRowCount: 2 }),
      "failed PR-review gate has no linked Paperclip issue in the reviewer run's company to notify",
    ]);
    const [comments, wakeups] = await Promise.all([
      db.select().from(issueComments).where(
        inArray(issueComments.issueId, seeded.map((row) => row.id)),
      ),
      db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, ownerAgentId)),
    ]);
    expect(comments.filter((comment) => comment.body.includes("Ally review did not land on"))).toEqual([]);
    expect(wakeups.filter((wakeup) => wakeup.reason === "github_pr_review_gate_failed")).toEqual([]);
  });

  it("does not enqueue a second wake when another finalizer already claimed the notice (BLO-33589)", async () => {
    // Concurrent finalization of ONE reviewer run. The wake used to be gated on
    // a read of `agentWakeupRequests` by idempotency key — check-then-act, on a
    // table with no unique index on that column, so both racers saw no row and
    // both enqueued. The claim is now the system comment, whose partial unique
    // index on (issue_id, idempotency_key) lets Postgres pick one winner.
    //
    // This drives the LOSER: the winner's comment is already committed under
    // the shared key when the terminalizer runs, so `addComment` comes back
    // `deduplicated` and the wake must not fire. Under the old code the wake
    // row is absent at that point and it fires — the duplicate this closes.
    const jobName = "agent-opencode-ambiguous-review-concurrent-claim";
    const headSha = "bb1d4a7c0f2e46318a5c9d0e7b3f81624ad5e909";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      externalRunId: jobName,
      includeIssue: false,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: `pr_review:Blockcast/libmmt:446:${headSha}`,
        githubRepoFullName: "Blockcast/libmmt",
        githubPrNumber: 446,
        githubHeadSha: headSha,
      },
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });

    const authorAgentId = randomUUID();
    const authorIssueId = randomUUID();
    await db.insert(agents).values({
      id: authorAgentId,
      companyId,
      name: "PlayersEngineerConcurrent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: authorIssueId,
      companyId,
      title: "BLO-33589 concurrent finalization",
      status: "in_review",
      priority: "high",
      assigneeAgentId: authorAgentId,
      responsibleUserId: "responsible-user",
      issueNumber: 446,
      identifier: "TAUTHOR-446",
    });
    await db.insert(issueWorkProducts).values({
      companyId,
      issueId: authorIssueId,
      type: "pull_request",
      provider: "github",
      externalId: "Blockcast/libmmt#446",
      title: "BLO-33589 concurrent finalization",
      url: "https://github.com/Blockcast/libmmt/pull/446",
      status: "ready_for_review",
    });
    // The race winner, committed before this finalizer reaches the claim.
    await db.insert(issueComments).values({
      companyId,
      issueId: authorIssueId,
      authorType: "system",
      idempotencyKey: `pr_review_gate_failed:${runId}:${authorIssueId}`,
      body: "## Ally review did not land on `Blockcast/libmmt#446`",
    });

    mockGithubHasReviewerEvidenceForPr.mockResolvedValueOnce({ found: false });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });
    const previousGateContext = process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
    process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = "review/ally-complete";
    try {
      await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    } finally {
      if (previousGateContext === undefined) {
        delete process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
      } else {
        process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = previousGateContext;
      }
    }

    const [comments, wakeups] = await Promise.all([
      db.select().from(issueComments).where(eq(issueComments.issueId, authorIssueId)),
      db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, authorAgentId)),
    ]);
    // One notice, from the winner — the loser neither posts nor wakes.
    expect(
      comments.filter((comment) => comment.body.includes("Ally review did not land on")),
    ).toHaveLength(1);
    expect(
      wakeups.filter((wakeup) => wakeup.reason === "github_pr_review_gate_failed"),
    ).toHaveLength(0);
  });

  it.each(["pr_review_output_missing", "pr_review_verification_unavailable"])(
    "terminalizes the PR gate for non-retryable %s after adapter invocation",
    async (errorCode) => {
      const headSha = "075a9aeff53a229199ab0583e916f33c22459983";
      mockAdapterExecute.mockResolvedValueOnce({
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorCode,
        errorMessage: "Review evidence could not be confirmed",
        resultJson: { externalLifecycleRecovery: { adapterInvocationStarted: true } },
        provider: "test",
        model: "test-model",
      });
      const { runId, issueId } = await seedQueuedIssueRunFixture();
      await db.update(heartbeatRuns).set({
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "github_pr_review_requested",
          reviewKind: "pr_review",
          taskKey: `pr_review:Blockcast/paperclip:1048:${headSha}`,
          githubRepoFullName: "Blockcast/paperclip",
          githubPrNumber: 1048,
          githubHeadSha: headSha,
        },
      }).where(eq(heartbeatRuns.id, runId));
      const previousGateContext = process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
      process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = "review/ally-complete";

      try {
        await heartbeat.resumeQueuedRuns();
        expect(await waitForRunToSettle(heartbeat, runId, 8_000)).toMatchObject({
          status: "failed",
          errorCode,
        });
      } finally {
        if (previousGateContext === undefined) {
          delete process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
        } else {
          process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = previousGateContext;
        }
      }

      const [gateDeliveries, issue] = await Promise.all([
        db.select().from(githubCommitStatusDeliveries).where(
          eq(githubCommitStatusDeliveries.sourceRunId, runId),
        ),
        db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null),
      ]);
      expect(gateDeliveries).toHaveLength(1);
      expect(gateDeliveries[0]).toMatchObject({
        context: "review/ally-complete",
        sha: headSha,
        state: "failure",
      });
      expect(issue?.status).toBe("blocked");
    },
  );

  async function recoverClaimedReviewWithUnavailableVerification(kind: "result" | "throw") {
    const jobName = `agent-opencode-review-verification-${kind}`;
    const headSha = "075a9aeff53a229199ab0583e916f33c22459983";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      externalRunId: jobName,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: `pr_review:blockcast/onprem-k8s:1648:${headSha}`,
        githubRepoFullName: "Blockcast/onprem-k8s",
        githubPrNumber: 1648,
        githubHeadSha: headSha,
      },
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    await db
      .update(heartbeatRuns)
      .set({ resultJson: { summary: `Posted the consolidated Ally review on #1648 at ${headSha}.` } })
      .where(eq(heartbeatRuns.id, runId));
    if (kind === "throw") {
      mockGithubHasReviewerEvidenceForPr.mockRejectedValueOnce(new Error("GitHub unavailable"));
    } else {
      mockGithubHasReviewerEvidenceForPr.mockResolvedValueOnce({ error: "reviews_http_503" });
    }
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });

    await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    return heartbeat.getRun(runId);
  }

  it("keeps a missing-Job review claim fail-closed when GitHub returns an error", async () => {
    await expect(recoverClaimedReviewWithUnavailableVerification("result")).resolves.toMatchObject({
      status: "failed",
      errorCode: "job_missing",
      resultJson: {
        externalLifecycleRecovery: expect.objectContaining({
          adapterInvocationStarted: true,
          prReviewErrorCode: "pr_review_verification_unavailable",
          prReviewErrorMessage: expect.stringContaining("reviews_http_503"),
        }),
      },
    });
  });

  it("keeps a missing-Job review claim fail-closed when GitHub verification throws", async () => {
    await expect(recoverClaimedReviewWithUnavailableVerification("throw")).resolves.toMatchObject({
      status: "failed",
      errorCode: "job_missing",
      resultJson: {
        externalLifecycleRecovery: expect.objectContaining({
          adapterInvocationStarted: true,
          prReviewErrorCode: "pr_review_verification_unavailable",
          prReviewErrorMessage: expect.stringContaining("verification_threw"),
        }),
      },
    });
  });

  it("does not replay a missing-Job PR review when a request comment is not outcome evidence", async () => {
    const jobName = "agent-opencode-review-lost";
    const headSha = "075a9aeff53a229199ab0583e916f33c22459983";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      externalRunId: jobName,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: `pr_review:blockcast/onprem-k8s:1648:${headSha}`,
        githubRepoFullName: "Blockcast/onprem-k8s",
        githubPrNumber: 1648,
        githubHeadSha: headSha,
      },
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    await db
      .update(heartbeatRuns)
      .set({ resultJson: { summary: `@ally review exact head ${headSha}` } })
      .where(eq(heartbeatRuns.id, runId));
    mockGithubHasReviewerEvidenceForPr.mockResolvedValueOnce({ found: false });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).toContain(runId);
    expect(mockGithubHasReviewerEvidenceForPr).toHaveBeenCalledWith({
      repoFullName: "Blockcast/onprem-k8s",
      prNumber: 1648,
      headSha,
    });
    // BLO-28920: a miss at the wake's pinned head is now re-checked once against
    // the PR's live head (`headSha: null` reuses the callee's own resolution).
    // Both passes miss here, so this test's subject — a run's own summary is not
    // outcome evidence — is unchanged; only the call count is.
    expect(mockGithubHasReviewerEvidenceForPr).toHaveBeenCalledWith({
      repoFullName: "Blockcast/onprem-k8s",
      prNumber: 1648,
      headSha: null,
    });
    expect(mockGithubHasReviewerEvidenceForPr).toHaveBeenCalledTimes(2);
    expect(await heartbeat.getRun(runId)).toMatchObject({
      status: "failed",
      errorCode: "job_missing",
      resultJson: {
        externalLifecycleRecovery: expect.objectContaining({
          adapterInvocationStarted: true,
          prReviewErrorCode: "pr_review_output_missing",
        }),
      },
    });
    const retries = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries.some((retry) =>
      (retry.contextSnapshot as Record<string, unknown> | null)?.source === "issue.continuation_recovery"
    )).toBe(false);
    expect(retries.every((retry) =>
      (retry.contextSnapshot as Record<string, unknown> | null)?.allowDeliverableWork === false
    )).toBe(true);
  });

  it("does not treat generic run artifacts as a completed missing-Job outcome", async () => {
    const jobName = "agent-opencode-progress-only";
    const { companyId, agentId, runId, issueId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      externalRunId: jobName,
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    await db.insert(issueComments).values({
      companyId,
      issueId,
      authorAgentId: agentId,
      createdByRunId: runId,
      body: "Progress update written before the lifecycle Job disappeared.",
    });
    const documentId = randomUUID();
    const revisionId = randomUUID();
    await db.insert(documents).values({
      id: documentId,
      companyId,
      title: "Incomplete recovery notes",
      format: "markdown",
      latestBody: "# Incomplete recovery notes",
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
      createdByAgentId: agentId,
      updatedByAgentId: agentId,
    });
    await db.insert(documentRevisions).values({
      id: revisionId,
      companyId,
      documentId,
      revisionNumber: 1,
      title: "Incomplete recovery notes",
      format: "markdown",
      body: "# Incomplete recovery notes",
      createdByAgentId: agentId,
      createdByRunId: runId,
    });
    await db.insert(issueDocuments).values({
      companyId,
      issueId,
      documentId,
      key: "progress",
    });
    await db.insert(issueWorkProducts).values({
      companyId,
      issueId,
      type: "report",
      provider: "test",
      externalId: "incomplete-recovery-notes",
      title: "Incomplete recovery notes",
      status: "draft",
      createdByRunId: runId,
    });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).toContain(runId);
    expect(mockGithubHasReviewerEvidenceForPr).not.toHaveBeenCalled();
    expect(await heartbeat.getRun(runId)).toMatchObject({
      status: "failed",
      errorCode: "job_missing",
    });
    const handoffWakeups = await db
      .select()
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.agentId, agentId),
        eq(agentWakeupRequests.reason, "finish_successful_run_handoff"),
      ));
    expect(handoffWakeups).toHaveLength(0);
  });

  // PEN-2421: agent Jobs set `ttlSecondsAfterFinished`, so a Job is
  // correctly garbage-collected minutes after a *successful* agent exits. If the
  // adapter owner died before finalizing, this sweep then finds no Job and used
  // to record `job_missing` over a run that had succeeded -- corrupting run
  // statistics and rescheduling already-delivered work. The agent's own terminal
  // result survives on the shared data PVC and is now consulted.
  describe("TTL-collected Job with a surviving terminal result artifact", () => {
    async function withPodLogArtifact(
      input: { companyId: string; agentId: string; runId: string; isolationKey?: string },
      lines: string[],
    ) {
      const base = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pod-log-"));
      const dir = input.isolationKey
        ? path.join(base, input.companyId, input.agentId, "isolated", input.isolationKey)
        : path.join(base, input.companyId, input.agentId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, `${input.runId}.pod.ndjson`), lines.join("\n"), "utf-8");
      const previous = process.env.RUN_LOG_BASE_PATH;
      process.env.RUN_LOG_BASE_PATH = base;
      return () => {
        if (previous === undefined) delete process.env.RUN_LOG_BASE_PATH;
        else process.env.RUN_LOG_BASE_PATH = previous;
      };
    }

    async function reapVanishedJob(jobName: string) {
      mockListManagedAgentJobs.mockResolvedValueOnce([]);
      mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
        phase: "missing",
        reason: "NotFound",
        name: jobName,
      });
      return heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    }

    async function seedVanishedRun(jobName: string) {
      const fixture = await seedRunFixture({
        adapterType: "claude_k8s",
        agentStatus: "idle",
        externalRunId: jobName,
      });
      await seedAdapterInvokeEvent(fixture);
      await seedLaunchedReservation({ ...fixture, jobName });
      return fixture;
    }

    it("preserves a successful outcome recovered from the run's own output artifact", async () => {
      const jobName = "agent-claude-ttl-collected-success";
      const fixture = await seedVanishedRun(jobName);
      // Deliberately the same generic progress artifact the neighbouring
      // "does not treat generic run artifacts" case uses: on its own it must not
      // rescue the run. What is different here is the authoritative terminal
      // verdict below -- and it is also what makes the run "productive" enough
      // for the existing corrective handoff to be relevant.
      await db.insert(issueComments).values({
        companyId: fixture.companyId,
        issueId: fixture.issueId,
        authorAgentId: fixture.agentId,
        createdByRunId: fixture.runId,
        body: "Progress update written before the lifecycle Job was TTL-collected.",
      });
      const restoreEnv = await withPodLogArtifact(fixture, [
        JSON.stringify({ type: "system", subtype: "init" }),
        JSON.stringify({ type: "assistant", message: { content: "working" } }),
        JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 119 }),
      ]);
      try {
        const result = await reapVanishedJob(jobName);

        expect(result.runIds).toContain(fixture.runId);
        const run = await heartbeat.getRun(fixture.runId);
        expect(run).toMatchObject({ status: "succeeded", errorCode: null });
        expect(
          (run?.resultJson as Record<string, any> | null)?.externalLifecycleRecovery,
        ).toMatchObject({
          reason: "job_missing_recorded_outcome_preserved",
          recoveredFrom: "pod_terminal_result",
          recoveredResultSubtype: "success",
        });
        // The run succeeded but may never have written its issue disposition, so
        // the existing status-only corrective wake must still fire.
        const handoffWakeups = await db
          .select()
          .from(agentWakeupRequests)
          .where(and(
            eq(agentWakeupRequests.agentId, fixture.agentId),
            eq(agentWakeupRequests.reason, "finish_successful_run_handoff"),
          ));
        expect(handoffWakeups).toHaveLength(1);
      } finally {
        restoreEnv();
      }
    });

    it("recovers the artifact written under the isolated-run layout", async () => {
      const jobName = "agent-claude-ttl-collected-isolated";
      const fixture = await seedVanishedRun(jobName);
      const restoreEnv = await withPodLogArtifact(
        { ...fixture, isolationKey: "issue-1234" },
        [JSON.stringify({ type: "result", subtype: "success", is_error: false })],
      );
      try {
        await reapVanishedJob(jobName);
        expect(await heartbeat.getRun(fixture.runId)).toMatchObject({
          status: "succeeded",
          errorCode: null,
        });
      } finally {
        restoreEnv();
      }
    });

    it("keeps the run failed when the artifact reports an error", async () => {
      const jobName = "agent-claude-ttl-collected-error";
      const fixture = await seedVanishedRun(jobName);
      const restoreEnv = await withPodLogArtifact(fixture, [
        JSON.stringify({ type: "result", subtype: "success", is_error: true }),
      ]);
      try {
        await reapVanishedJob(jobName);
        expect(await heartbeat.getRun(fixture.runId)).toMatchObject({
          status: "failed",
          errorCode: "job_missing",
        });
      } finally {
        restoreEnv();
      }
    });

    it("keeps the run failed when the artifact was truncated before its result event", async () => {
      const jobName = "agent-claude-ttl-collected-truncated";
      const fixture = await seedVanishedRun(jobName);
      const restoreEnv = await withPodLogArtifact(fixture, [
        JSON.stringify({ type: "system", subtype: "init" }),
        JSON.stringify({ type: "assistant", message: { content: "killed mid-run" } }),
      ]);
      try {
        await reapVanishedJob(jobName);
        expect(await heartbeat.getRun(fixture.runId)).toMatchObject({
          status: "failed",
          errorCode: "job_missing",
        });
      } finally {
        restoreEnv();
      }
    });
  });

  it("keeps a fresh ownerless run when the exact Job lookup is inconclusive", async () => {
    const jobName = "agent-opencode-inventory-inconclusive";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      externalRunId: jobName,
      lastOutputAt: new Date(),
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce(null);

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).not.toContain(runId);
    expect((await heartbeat.getRun(runId))?.status).toBe("running");
  });

  // The owner of a finished run is often the other replica: its adapter has
  // deleted the Job and is still writing the result, and only the `updatedAt`
  // stamp it renews is visible from here.
  it("keeps a fresh exact-missing Job while a peer replica's stamp shows a live owner", async () => {
    const jobName = "agent-opencode-peer-finalizing";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      externalRunId: jobName,
      lastOutputAt: new Date(),
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId);
    await heartbeat.renewPrelaunchReservationOwnership();
    heartbeat.__test_unsafelyUntrackActiveRunExecution(runId);
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).not.toContain(runId);
    expect((await heartbeat.getRun(runId))?.status).toBe("running");
  });

  // Claim-to-launch can exceed the stale window. The sweep loaded its Job list
  // before the Job existed, so only the launch time says the run is not silent.
  it("does not reap a just-launched run that spent longer than the stale window preparing", async () => {
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId, createdAt: new Date() });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result.runIds).not.toContain(runId);
    expect((await heartbeat.getRun(runId))?.status).toBe("running");
  });

  it("keeps a fresh exact-missing Job while the local adapter owner may still finalize it", async () => {
    const jobName = "agent-opencode-owner-finalizing";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      externalRunId: jobName,
      lastOutputAt: new Date(),
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId);
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });

    const freshResult = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(freshResult.runIds).not.toContain(runId);
    expect((await heartbeat.getRun(runId))?.status).toBe("running");

    await db
      .update(heartbeatRuns)
      .set({ lastOutputAt: new Date(Date.now() - 16 * 60 * 1000) })
      .where(eq(heartbeatRuns.id, runId));
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: jobName,
    });

    const staleResult = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(staleResult.runIds).toContain(runId);
    expect(await heartbeat.getRun(runId)).toMatchObject({
      status: "failed",
      errorCode: "job_missing",
    });
  });

  it("records not_confirmed, the active phase fallback and silence when the Job lookup fails (BLO-70509)", async () => {
    const jobName = "agent-opencode-lookup-unconfirmed";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      externalRunId: jobName,
      lastOutputAt: new Date(Date.now() - 16 * 60 * 1000),
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId });
    await seedLaunchedReservation({ companyId, agentId, runId, jobName });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    // The lookup swallows its own error and returns null (k8s-job-liveness.ts).
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce(null);

    await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    const recovery = (await heartbeat.getRun(runId))?.resultJson as {
      externalLifecycleRecovery?: { jobReason?: string; jobMessage?: string };
    };
    expect(recovery.externalLifecycleRecovery?.jobReason).toBe("job_missing:not_confirmed");
    const observed = JSON.parse(recovery.externalLifecycleRecovery?.jobMessage ?? "{}");
    expect(observed).toMatchObject({ jobName, lookup: "not_confirmed", lastPhase: "active" });
    expect(observed.silentForMs).toBeGreaterThanOrEqual(15 * 60 * 1000);
  });

  it("releases an old prelaunch reservation left behind by a terminal run so the next queued run can start", async () => {
    const reservedAt = new Date(Date.now() - 16 * 60 * 1000);
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      runStatus: "interrupted",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
    });
    const reservation = await seedPrelaunchReservation({
      companyId,
      agentId,
      runId,
      state: "launching",
      isolationMode: "shared",
      reservedAt,
    });
    const queuedRunId = randomUUID();
    const queuedWakeupRequestId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: queuedWakeupRequestId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: {},
      status: "queued",
      runId: queuedRunId,
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: queuedWakeupRequestId,
      contextSnapshot: {},
    });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);

    await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    const releasedReservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.id, reservation.id))
      .then((rows) => rows[0]);
    expect(releasedReservation).toMatchObject({
      state: "released",
      releaseReason: "terminal_prelaunch_orphan",
    });
    expect(releasedReservation?.releasedAt).not.toBeNull();

    await heartbeat.resumeQueuedRuns();
    const settledRun = await waitForRunToSettle(heartbeat, queuedRunId, 5_000);
    expect(settledRun?.status).toBe("succeeded");
  });

  it("does not release an old prelaunch reservation while its heartbeat run is non-terminal", async () => {
    const reservedAt = new Date(Date.now() - 16 * 60 * 1000);
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      runStatus: "queued",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
    });
    const reservation = await seedPrelaunchReservation({
      companyId,
      agentId,
      runId,
      state: "launching",
      isolationMode: "shared",
      reservedAt,
    });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);

    await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect((await heartbeat.getRun(runId))?.status).toBe("queued");
    const persistedReservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.id, reservation.id))
      .then((rows) => rows[0]);
    expect(persistedReservation?.state).toBe("launching");
    expect(persistedReservation?.releasedAt).toBeNull();
  });

  // BLO-19148: the pair below replaces an earlier case that asserted an
  // `expectedJobName`-only reservation was never even *selected* by the reclaim
  // sweep (#740, "does not treat expected Job ownership as a terminal prelaunch
  // orphan"). That exclusion predated the exact `readAgentJobRunStatusByName`
  // verification #831 added to the loop body, and it leaked a slot forever: the
  // migration-0128 trigger does not fire on `interrupted`, so a SIGTERM landing
  // between `onMeta` (which persists `expectedJobName`) and
  // `createNamespacedJob` left a row no selection branch could see. The guard
  // the old case was really buying — "a live Job keeps its slot" — is now the
  // second test here, asserted against the Job rather than against the name
  // column.
  it("releases an expectedJobName-only reservation whose Job never existed and whose run was interrupted", async () => {
    const reservedAt = new Date(Date.now() - 16 * 60 * 1000);
    const expectedJobName = "agent-opencode-expected-job";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      runStatus: "interrupted",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
    });
    const reservation = await seedPrelaunchReservation({
      companyId,
      agentId,
      runId,
      state: "launching",
      isolationMode: "shared",
      expectedJobName,
      reservedAt,
    });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValue({
      phase: "missing",
      reason: "NotFound",
      name: expectedJobName,
    });

    await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    const persistedReservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.id, reservation.id))
      .then((rows) => rows[0]);
    expect(persistedReservation).toMatchObject({
      state: "released",
      releaseReason: "terminal_prelaunch_orphan",
    });
    expect(persistedReservation?.releasedAt).not.toBeNull();
    expect(mockReadAgentJobRunStatusByName).toHaveBeenCalledWith(expectedJobName);
  });

  it("keeps an expectedJobName-only reservation whose expected Job is still active", async () => {
    const reservedAt = new Date(Date.now() - 16 * 60 * 1000);
    const expectedJobName = "agent-opencode-live-job";
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      runStatus: "interrupted",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
    });
    const reservation = await seedPrelaunchReservation({
      companyId,
      agentId,
      runId,
      state: "launching",
      isolationMode: "shared",
      expectedJobName,
      reservedAt,
    });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);
    mockReadAgentJobRunStatusByName.mockResolvedValue({
      phase: "active",
      name: expectedJobName,
    });

    await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    const persistedReservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.id, reservation.id))
      .then((rows) => rows[0]);
    expect(persistedReservation?.state).toBe("launching");
    expect(persistedReservation?.releasedAt).toBeNull();
  });

  it("keeps a recent shared prelaunch reservation while terminal execution teardown may still be unwinding", async () => {
    const reservedAt = new Date(Date.now() - 60 * 1000);
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "idle",
      runStatus: "failed",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      lastOutputAt: null,
    });
    const reservation = await seedPrelaunchReservation({
      companyId,
      agentId,
      runId,
      state: "launching",
      isolationMode: "shared",
      reservedAt,
    });
    mockListManagedAgentJobs.mockResolvedValueOnce([]);

    await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    const persistedReservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.id, reservation.id))
      .then((rows) => rows[0]);
    expect(persistedReservation?.state).toBe("launching");
    expect(persistedReservation?.releasedAt).toBeNull();
  });

  it("queues exactly one retry when the recorded local pid is dead", async () => {
    const { agentId, runId, issueId } = await seedRunFixture({
      agentStatus: "idle",
      processPid: 999_999_999,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: "pr_review:paperclipai/paperclip:123",
        modelProfile: "cheap",
        allowDeliverableWork: false,
        allowDocumentUpdates: false,
        resumeRequiresNormalModel: true,
      },
    });

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    expect(result.reaped).toBe(1);
    expect(result.runIds).toEqual([runId]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);

    const failedRun = runs.find((row) => row.id === runId);
    const retryRuns = runs.filter((row) => row.retryOfRunId === runId);
    expect(retryRuns).toHaveLength(1);
    const retryRun = retryRuns[0];
    expect(failedRun?.status).toBe("failed");
    expect(failedRun?.errorCode).toBe("process_lost");
    expect(failedRun?.livenessState).toBe("failed");
    expect(failedRun?.livenessReason).toContain("process_lost");
    expect(failedRun?.resultJson).toMatchObject({
      stopReason: "process_lost",
      timeoutConfigured: false,
      timeoutFired: false,
    });
    expect(["queued", "running"]).toContain(retryRun?.status);
    expect(retryRun?.retryOfRunId).toBe(runId);
    expect(retryRun?.processLossRetryCount).toBe(1);
    expect(retryRun?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");

    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.executionRunId).toBeNull();
    expect(issue?.checkoutRunId).toBeNull();
  });

  it("does not mint process_lost or repoint work after a persisted pipeline-stage exit", async () => {
    const { agentId, runId, issueId, wakeupRequestId } = await seedRunFixture({
      agentStatus: "idle",
      processPid: 999_999_999,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: "pr_review:paperclipai/paperclip:916",
      },
    });
    await db
      .update(heartbeatRuns)
      .set({
        resultJson: {
          pipelineStageExitCancellationRequestedAt: "2026-03-19T00:05:00.000Z",
        },
      })
      .where(eq(heartbeatRuns.id, runId));

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result).toEqual({ reaped: 0, runIds: [] });
    const run = await heartbeat.getRun(runId);
    expect(run).toMatchObject({
      status: "cancelled",
      errorCode: "pipeline_stage_exited",
      resultJson: expect.objectContaining({ stopReason: "cancelled" }),
    });
    const retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries).toHaveLength(0);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.executionRunId).toBeNull();
    expect(issue?.checkoutRunId).toBeNull();
    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("cancelled");
    const agent = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0] ?? null);
    expect(agent?.status).toBe("idle");
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    expect(events.some((event) =>
      event.level === "error" &&
      event.message.includes("Process lost")
    )).toBe(false);
  });

  it("requires the source issue to remain open before process-loss recovery can create a retry", async () => {
    const { companyId, runId, issueId } = await seedRunFixture({
      agentStatus: "idle",
      processPid: 999_999_999,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: "pr_review:paperclipai/paperclip:916",
      },
    });
    await db
      .update(issues)
      .set({
        status: "cancelled",
        cancelledAt: new Date("2026-03-19T00:05:00.000Z"),
      })
      .where(eq(issues.id, issueId));

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

    expect(result).toEqual({ reaped: 1, runIds: [runId] });
    const retries = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, runId)));
    expect(retries).toHaveLength(0);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue).toMatchObject({ status: "cancelled", executionRunId: null, checkoutRunId: null });
  });

  it("restores one lost monitor dispatch before escalating a second process loss", async () => {
    const { companyId, agentId, runId, issueId } = await seedRunFixture({
      adapterType: "openclaw_gateway",
      agentStatus: "idle",
      processPid: null,
      processGroupId: null,
      contextSnapshot: {
        wakeReason: "issue_monitor_due",
        nextCheckAt: "2026-03-19T00:00:00.000Z",
      },
    });
    const heartbeat = createHeartbeat();

    const firstLoss = await heartbeat.reapOrphanedRuns();
    expect(firstLoss).toEqual({ reaped: 1, runIds: [runId] });

    const firstRetry = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, runId)))
      .then((rows) => rows[0] ?? null);
    expect(firstRetry).toMatchObject({ processLossRetryCount: 1 });
    expect(firstRetry?.contextSnapshot).toMatchObject({
      wakeReason: "process_lost_retry",
      retryReason: "issue_continuation_needed",
      retryOfRunId: runId,
    });

    const secondAttempt = await seedRunFixture({
      adapterType: "openclaw_gateway",
      agentStatus: "idle",
      processPid: null,
      processGroupId: null,
      processLossRetryCount: 1,
      contextSnapshot: {
        wakeReason: "process_lost_retry",
        retryReason: "issue_continuation_needed",
        retryOfRunId: runId,
      },
    });

    const secondLoss = await heartbeat.reapOrphanedRuns();
    expect(secondLoss).toEqual({ reaped: 1, runIds: [secondAttempt.runId] });

    const secondAttemptRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, secondAttempt.agentId));
    expect(secondAttemptRuns.find((run) => run.id === secondAttempt.runId)).toMatchObject({
      id: secondAttempt.runId,
      status: "failed",
      errorCode: "process_lost",
      processLossRetryCount: 1,
    });
    expect(secondAttemptRuns.some((run) => run.processLossRetryCount > 1)).toBe(false);

    const issue = await waitForValue(async () =>
      db.select().from(issues).where(eq(issues.id, secondAttempt.issueId)).then((rows) => {
        const row = rows[0] ?? null;
        return row?.status === "blocked" ? row : null;
      })
    );
    expect(issue?.monitorNextCheckAt).toBeNull();

    await expectSourceScopedStrandedRecoveryAction({
      companyId: secondAttempt.companyId,
      agentId: secondAttempt.agentId,
      issueId: secondAttempt.issueId,
      runId: secondAttempt.runId,
      previousStatus: "in_progress",
      retryReason: "issue_continuation_needed",
      cause: "process_lost",
    });
  });

  // PEN-1990: the bypass marker records why ITS OWN run was minted, so it must
  // not ride a carried-forward snapshot onto the run that replaces a dead one.
  // This is the `process_lost` carry specifically because it is the reachable
  // one: process loss is routine on this fleet, and a run minted *because* its
  // predecessor overran its heartbeat budget is an agent already burning
  // wall-clock, so the two correlate rather than being independent.
  //
  // A propagated marker breaks both properties the marker exists to provide —
  // its count stops being a count of filter activations, and its `targetRunId`
  // points at a run unrelated to the retry. It also breaks the reconciliation
  // with the enqueue log: a propagated marker has no `outcome: "queued"` line
  // at all, so the two counts can now differ in BOTH directions and an
  // operator differencing them is back to the unattributable discrepancy this
  // instrument was added to remove.
  it("drops the interval-overrun bypass marker when carrying a snapshot onto a process-loss retry", async () => {
    const { companyId, runId } = await seedRunFixture({
      adapterType: "openclaw_gateway",
      agentStatus: "idle",
      processPid: null,
      processGroupId: null,
      contextSnapshot: {
        wakeReason: "issue_monitor_due",
        nextCheckAt: "2026-03-19T00:00:00.000Z",
        [STALLED_COALESCE_BYPASS_SNAPSHOT_KEY]: {
          targetRunId: "00000000-0000-4000-8000-00000000dead",
          targetStartedAt: "2026-03-18T22:00:00.000Z",
          targetAgeMs: 7_200_000,
          budgetMs: 5_400_000,
          intervalSec: 3600,
        },
      },
    });
    const heartbeat = createHeartbeat();

    expect(await heartbeat.reapOrphanedRuns()).toEqual({ reaped: 1, runIds: [runId] });

    const retry = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, runId)))
      .then((rows) => rows[0] ?? null);
    expect(retry).not.toBeNull();
    expect(retry?.contextSnapshot).not.toHaveProperty(STALLED_COALESCE_BYPASS_SNAPSHOT_KEY);
    // Carrying the snapshot forward is the whole point of the retry builder, so
    // a strip that took the work-describing keys with it would be a regression
    // rather than a fix. `nextCheckAt` is the carried key that has no other
    // source on the retry — asserting only the two keys the builder overwrites
    // would pass against a strip that emptied the snapshot.
    expect(retry?.contextSnapshot).toMatchObject({
      wakeReason: "process_lost_retry",
      retryReason: "issue_continuation_needed",
      retryOfRunId: runId,
      nextCheckAt: "2026-03-19T00:00:00.000Z",
    });
    // The marker still belongs to the run it was actually stamped on: the strip
    // copies rather than deleting in place, so it must not have reached back
    // through `parseObject` (which casts, not copies) onto the source row.
    const source = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(source?.contextSnapshot).toHaveProperty(STALLED_COALESCE_BYPASS_SNAPSHOT_KEY);
  });

  // PEN-5958: the defer stamps record a workspace conflict THIS run lost. A
  // successor has never attempted the bind, so inheriting them gates it on a
  // backoff it never earned, prices its first real conflict at the
  // predecessor's attempt number, and — via `paperclipK8sIsolationWaitKey` plus
  // a `RetryAt` that `liveIsolationWaiters` cannot tell from a fresh re-stamp —
  // parks it in the oldest-first waiter queue for a key it never raced, where
  // it refuses younger arrivals the bind as `elder_waiter`.
  //
  // Asserted on the same `process_lost` carry as the bypass marker above: all
  // three `carryRetryContextSnapshot` sites share one strip, and this is the
  // reachable one. Both deferral writers stamp onto the run's own snapshot, so
  // a predecessor that died while deferred is exactly this fixture.
  it("drops both defer-backoff stamp pairs when carrying a snapshot onto a process-loss retry", async () => {
    const deferStampKeys = [
      "paperclipK8sIsolationRetryAttempt",
      "paperclipK8sIsolationRetryAt",
      "paperclipK8sIsolationWaitKey",
      "paperclipBranchClaimRetryAttempt",
      "paperclipBranchClaimRetryAt",
    ];
    const { companyId, runId } = await seedRunFixture({
      adapterType: "openclaw_gateway",
      agentStatus: "idle",
      processPid: null,
      processGroupId: null,
      contextSnapshot: {
        wakeReason: "issue_monitor_due",
        nextCheckAt: "2026-03-19T00:00:00.000Z",
        paperclipK8sIsolationRetryAttempt: 7,
        paperclipK8sIsolationRetryAt: "2026-03-19T00:05:00.000Z",
        paperclipK8sIsolationWaitKey: "workspace-tree:project-primary:9f258778",
        paperclipBranchClaimRetryAttempt: 4,
        paperclipBranchClaimRetryAt: "2026-03-19T00:04:00.000Z",
      },
    });
    const heartbeat = createHeartbeat();

    expect(await heartbeat.reapOrphanedRuns()).toEqual({ reaped: 1, runIds: [runId] });

    const retry = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, runId)))
      .then((rows) => rows[0] ?? null);
    expect(retry).not.toBeNull();
    for (const key of deferStampKeys) {
      expect(retry?.contextSnapshot).not.toHaveProperty(key);
    }
    // Same guard as the bypass case: a strip that emptied the snapshot would
    // satisfy every assertion above. `nextCheckAt` is the carried key with no
    // other source on the retry.
    expect(retry?.contextSnapshot).toMatchObject({
      wakeReason: "process_lost_retry",
      nextCheckAt: "2026-03-19T00:00:00.000Z",
    });
    // The stamps still belong to the run that actually lost the conflict — the
    // strip copies rather than deleting in place.
    const source = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    for (const key of deferStampKeys) {
      expect(source?.contextSnapshot).toHaveProperty(key);
    }
  });

  // PEN-3582 (carried from Ally's non-blocking review 2 on PR #2003).
  //
  // PR #2003 guarded three `startNextQueuedRunForAgent` call sites so one
  // agent's rejecting dispatch could not abandon the batch around it. Two got
  // discriminators; this one — the post-reap dispatch inside
  // `for (const { run } of activeRuns)` — did not. Unguarded, the rejection
  // escaped `reapOrphanedRuns` entirely: every orphan behind the failing one
  // went unreaped, still holding its environment leases and issue lock, and
  // even the run being reaped lost the `appendRunEvent` that sits AFTER the
  // dispatch call — after its terminal status had already been persisted, so
  // the row went terminal with no lifecycle event explaining why.
  //
  // Vacuous-pass hazard, the same one that applied to the sibling test:
  // `startNextQueuedRunForAgent` returns `[]` early on several screens (the
  // api-tier fence, scheduling suppression, `dispatchStopped`) before reaching
  // anything observable from out here, so "dispatch succeeded" and "dispatch
  // was never attempted" look identical to an outcome assertion. The injection
  // hook is therefore also the attempt record: `beforeQueuedDispatchPassForTest`
  // fires inside the per-agent start lock, past all three screens, so an agent
  // in `attemptedAgentIds` is evidence its dispatch really ran rather than an
  // assumption that it did.
  it("reaps every orphan when one agent's post-reap dispatch rejects", async () => {
    // Two orphans on two agents. `seedRunFixture` mints a fresh company+agent
    // per call, so these are independent loop iterations of the same pass.
    const first = await seedRunFixture({
      agentStatus: "idle",
      processPid: 999_999_999,
      includeIssue: false,
    });
    const second = await seedRunFixture({
      agentStatus: "idle",
      processPid: 999_999_998,
      includeIssue: false,
    });
    const orphanAgentIds = new Set([first.agentId, second.agentId]);

    // Fail whichever agent the pass reaches FIRST rather than naming one: the
    // reap's row order is not pinned by this fixture, and pinning the failure
    // to a specific agent would make the test pass vacuously on every run where
    // that agent happened to sort last (there would then be no iteration behind
    // it for the abort to destroy).
    const attemptedAgentIds: string[] = [];
    let failedAgentId: string | null = null;
    const heartbeat = createHeartbeat({
      beforeQueuedDispatchPassForTest: ({ agentId }) => {
        // Other suites' agents can share the embedded database; scope both the
        // injection and the attempt record to this fixture's two agents.
        if (!orphanAgentIds.has(agentId)) return;
        attemptedAgentIds.push(agentId);
        if (failedAgentId !== null) return;
        failedAgentId = agentId;
        throw new Error("injected post-reap dispatch failure");
      },
    });

    // Resolves rather than rejecting, and that asymmetry with `resumeQueuedRuns`
    // is deliberate: this site sits MID-chain in the periodic tick, so
    // rethrowing would skip `promoteDueScheduledRetries` and `resumeQueuedRuns`
    // for the whole tick and discard the reap summary with them.
    const result = await heartbeat.reapOrphanedRuns();

    // The injection really bit, so nothing below is passing against a
    // failure-free pass.
    expect(failedAgentId).not.toBeNull();
    const survivingAgentId = failedAgentId === first.agentId ? second.agentId : first.agentId;
    const failedRunId = failedAgentId === first.agentId ? first.runId : second.runId;

    // The discriminator: the orphan behind the throwing one was still reaped.
    // Unguarded, `reapOrphanedRuns` rejects and the pass never gets here.
    expect(result.runIds).toEqual(expect.arrayContaining([first.runId, second.runId]));
    // PEN-3810 (carried from Ally's non-blocking review 3 on PR #2234):
    // `toBe(2)` was unscoped against the shared embedded database while the
    // injection hook above is deliberately scoped to `orphanAgentIds` for
    // exactly that reason. Latent rather than broken today — prior cases reap
    // their own orphans to terminal, so they do not recount — but it fails the
    // day a case above seeds an orphan without reaping it, for a reason
    // unrelated to what this assertion tests. The `arrayContaining` check above
    // already carries the real signal (WHICH runs were reaped), so the lower
    // bound gives up nothing this case depends on.
    expect(result.reaped).toBeGreaterThanOrEqual(2);

    // ...and its dispatch was genuinely ATTEMPTED, not skipped by one of the
    // early `return []` screens. Without this, a guard that silently stopped
    // dispatching after the first failure would still satisfy the reap counts
    // above.
    expect(attemptedAgentIds).toContain(survivingAgentId);

    // The failing run's own post-dispatch `appendRunEvent` still ran. This is
    // the second harm in the unguarded shape and it is invisible to the reap
    // counts: the throw landed between the terminal write and this event.
    const events = await db
      .select()
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, failedRunId));
    expect(events.filter((event) => event.eventType === "lifecycle")).not.toHaveLength(0);

    // Both rows reached a terminal status, so "reaped" is not merely a counter
    // the pass incremented on its way out.
    for (const runId of [first.runId, second.runId]) {
      expect(await heartbeat.getRun(runId)).toMatchObject({
        status: "failed",
        errorCode: "process_lost",
      });
    }
  });

  it("does not retry a lost monitor dispatch while another monitor wake remains scheduled", async () => {
    const { companyId, runId, issueId } = await seedRunFixture({
      adapterType: "openclaw_gateway",
      agentStatus: "idle",
      processPid: null,
      processGroupId: null,
      contextSnapshot: {
        wakeReason: "issue_monitor_due",
      },
    });
    await db
      .update(issues)
      .set({ monitorNextCheckAt: new Date("2099-03-19T00:00:00.000Z") })
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));

    const heartbeat = createHeartbeat();
    const result = await heartbeat.reapOrphanedRuns();

    expect(result).toEqual({ reaped: 1, runIds: [runId] });
    const retries = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, runId)));
    expect(retries).toHaveLength(0);
  });

  async function withTempPaperclipHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-hot-restart-"));
    const previousHome = process.env.PAPERCLIP_HOME;
    process.env.PAPERCLIP_HOME = home;
    try {
      return await fn(home);
    } finally {
      if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousHome;
      await fs.rm(home, { recursive: true, force: true });
    }
  }

  it("captures a hot-restart shutdown snapshot without interrupting running runs", async () => {
    const child = spawnAliveProcess();
    childProcesses.add(child);
    expect(child.pid).toBeGreaterThan(0);
    const { runId, wakeupRequestId } = await seedRunFixture({
      agentStatus: "running",
      processPid: child.pid ?? null,
      processGroupId: null,
    });

    await withTempPaperclipHome(async () => {
      await writeHotRestartIntent({
        previousServerPid: process.pid,
        previousServerVersion: "old-version",
        requestedAt: new Date("2026-03-19T00:05:00.000Z"),
      });
      const heartbeat = createHeartbeat();

      const result = await heartbeat.prepareHotRestartShutdown(
        "SIGTERM",
        new Date("2026-03-19T00:06:00.000Z"),
      );

      expect(result).toEqual({
        mode: "hot_restart",
        skipDrain: true,
        activeRunIds: [runId],
      });
      expect(isPidAlive(child.pid)).toBe(true);
      const run = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      expect(run).toMatchObject({
        status: "running",
        errorCode: null,
      });
      const wakeup = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId))
        .then((rows) => rows[0] ?? null);
      expect(wakeup?.status).toBe("claimed");
      const intent = await readHotRestartIntent();
      expect(intent?.shutdownSnapshot).toMatchObject({
        capturedAt: "2026-03-19T00:06:00.000Z",
        signal: "SIGTERM",
        activeRuns: [
          {
            runId,
            adapterType: "codex_local",
            status: "running",
            processPid: child.pid,
          },
        ],
      });
    });
  });

  it("reports adopted hot-restart runs before startup reap can mark them process_lost", async () => {
    const child = spawnAliveProcess();
    childProcesses.add(child);
    expect(child.pid).toBeGreaterThan(0);
    const { runId } = await seedRunFixture({
      agentStatus: "running",
      processPid: child.pid ?? null,
      processGroupId: null,
    });

    await withTempPaperclipHome(async (home) => {
      const heartbeat = createHeartbeat();
      await writeHotRestartIntent({
        previousServerPid: process.pid,
        previousServerVersion: "old-version",
        requestedAt: new Date("2026-03-19T00:05:00.000Z"),
      });
      await heartbeat.prepareHotRestartShutdown(
        "SIGTERM",
        new Date("2026-03-19T00:06:00.000Z"),
      );

      const adoption = await heartbeat.reconcileHotRestartAdoption(
        new Date("2026-03-19T00:07:00.000Z"),
      );
      expect(adoption).toMatchObject({
        mode: "reported",
        adoptedRunIds: [runId],
        finalizedWhileDownRunIds: [],
        lostRunIds: [],
        skippedRunIds: [],
      });

      const report = JSON.parse(
        await fs.readFile(resolveHotRestartReportPath(home), "utf8"),
      ) as Record<string, unknown>;
      expect(report).toMatchObject({
        previousServerPid: process.pid,
        newServerPid: process.pid,
        previousServerVersion: "old-version",
        adoptedRunIds: [runId],
        finalizedWhileDownRunIds: [],
        lostRunIds: [],
      });
      expect(typeof report.newServerVersion).toBe("string");

      const reap = await heartbeat.reapOrphanedRuns();
      expect(reap).toEqual({ reaped: 0, runIds: [] });
      const adopted = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      expect(adopted?.status).toBe("running");
      expect(adopted?.errorCode).not.toBe("process_lost");
      expect(adopted?.resultJson).toMatchObject({
        hotRestart: {
          adopted: true,
          adoptedAt: "2026-03-19T00:07:00.000Z",
          previousServerPid: process.pid,
          newServerPid: process.pid,
          previousServerVersion: "old-version",
          processPid: child.pid,
        },
      });
    });
  });

  it.skipIf(process.platform === "win32")("keeps process-group-only hot-restart adoptions out of process_lost reaping", async () => {
    const orphan = await spawnOrphanedProcessGroup();
    cleanupPids.add(orphan.descendantPid);
    expect(isPidAlive(orphan.descendantPid)).toBe(true);
    const { runId } = await seedRunFixture({
      agentStatus: "running",
      processPid: orphan.processPid,
      processGroupId: orphan.processGroupId,
    });

    await withTempPaperclipHome(async () => {
      const heartbeat = createHeartbeat();
      await writeHotRestartIntent({
        previousServerPid: process.pid,
        previousServerVersion: "old-version",
        requestedAt: new Date("2026-03-19T00:05:00.000Z"),
      });
      await heartbeat.prepareHotRestartShutdown(
        "SIGTERM",
        new Date("2026-03-19T00:06:00.000Z"),
      );

      const adoption = await heartbeat.reconcileHotRestartAdoption(
        new Date("2026-03-19T00:07:00.000Z"),
      );
      expect(adoption).toMatchObject({
        mode: "reported",
        adoptedRunIds: [runId],
        finalizedWhileDownRunIds: [],
        lostRunIds: [],
        skippedRunIds: [],
      });

      const reap = await heartbeat.reapOrphanedRuns();
      expect(reap).toEqual({ reaped: 0, runIds: [] });
      expect(isPidAlive(orphan.descendantPid)).toBe(true);
      const adopted = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      expect(adopted?.status).toBe("running");
      expect(adopted?.errorCode).not.toBe("process_lost");
      expect(adopted?.resultJson).toMatchObject({
        hotRestart: {
          adopted: true,
          processPid: orphan.processPid,
          processGroupId: orphan.processGroupId,
        },
      });
    });
  });

  it("interrupts running runs on graceful shutdown and queues restart recovery without recording a failure", async () => {
    const { agentId, runId, issueId, wakeupRequestId } = await seedRunFixture({
      agentStatus: "running",
      contextSnapshot: {
        modelProfile: "cheap",
        allowDeliverableWork: false,
        allowDocumentUpdates: false,
        resumeRequiresNormalModel: true,
      },
    });
    const heartbeat = createHeartbeat();
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

    const result = await heartbeat.drainRunningRunsForShutdown(
      "SIGTERM",
      new Date("2026-03-19T00:06:00.000Z"),
    );
    expect(result.interrupted).toBe(1);
    expect(result.interruptedRunIds).toEqual([runId]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);

    const interruptedRun = runs.find((row) => row.id === runId);
    const retryRun = runs.find((row) => row.retryOfRunId === runId);
    expect(interruptedRun).toMatchObject({
      status: "interrupted",
      errorCode: "server_shutdown_interrupted",
      signal: "SIGTERM",
      livenessState: "needs_followup",
    });
    expect(interruptedRun?.resultJson).toMatchObject({
      stopReason: "interrupted",
      timeoutConfigured: false,
      timeoutFired: false,
    });
    expect(retryRun).toMatchObject({
      status: "queued",
      retryOfRunId: runId,
      processLossRetryCount: 1,
    });
    expect(retryRun?.contextSnapshot as Record<string, unknown>).toMatchObject({
      retryReason: "process_lost",
      retryOfRunId: runId,
    });
    expect(retryRun?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("cancelled");

    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.checkoutRunId).toBeNull();
    expect(issue?.executionRunId).toBeNull();
  });

  it("releases context and sibling issue locks when graceful shutdown adopts a retry that owns no lock (BLO-21525)", async () => {
    const { companyId, agentId, runId, issueId } = await seedRunFixture({ agentStatus: "running" });
    const { siblingIssueId, retryRunId } = await seedAdoptedRetryAndSiblingLock({ companyId, agentId, runId });
    const heartbeat = createHeartbeat();
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

    const result = await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date("2026-03-19T00:06:00.000Z"));
    expect(result.interruptedRunIds).toEqual([runId]);
    expect(result.retryRunIds).toEqual([retryRunId]);

    await expectIssueLockReleased(issueId);
    await expectIssueLockReleased(siblingIssueId);
  });

  it("suppresses shutdown process-loss recovery when pipeline stage exit already won", async () => {
    const { agentId, runId, issueId, wakeupRequestId } = await seedRunFixture({
      agentStatus: "idle",
    });
    await db
      .update(heartbeatRuns)
      .set({
        resultJson: {
          pipelineStageExitCancellationRequestedAt: "2026-03-19T00:05:00.000Z",
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

    const result = await heartbeat.drainRunningRunsForShutdown(
      "SIGTERM",
      new Date("2026-03-19T00:06:00.000Z"),
    );

    expect(result).toEqual({ interrupted: 0, interruptedRunIds: [], retryRunIds: [] });
    const run = await heartbeat.getRun(runId);
    expect(run).toMatchObject({
      status: "cancelled",
      errorCode: "pipeline_stage_exited",
      resultJson: expect.objectContaining({ stopReason: "cancelled" }),
    });
    const retries = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries).toHaveLength(0);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.executionRunId).toBeNull();
    expect(issue?.checkoutRunId).toBeNull();
    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("cancelled");
    const agent = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0] ?? null);
    expect(agent?.status).toBe("idle");
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    expect(events).toContainEqual(expect.objectContaining({
      eventType: "lifecycle",
      level: "warn",
      payload: expect.objectContaining({ errorCode: "pipeline_stage_exited" }),
    }));
  });

  it("does not overwrite a run that is no longer running during graceful shutdown drain", async () => {
    const { runId, wakeupRequestId } = await seedRunFixture({
      agentStatus: "running",
    });
    const heartbeat = createHeartbeat();
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

    await db
      .update(heartbeatRuns)
      .set({
        status: "succeeded",
        finishedAt: new Date("2026-03-19T00:05:30.000Z"),
        updatedAt: new Date("2026-03-19T00:05:30.000Z"),
      })
      .where(eq(heartbeatRuns.id, runId));

    const result = await heartbeat.drainRunningRunsForShutdown(
      "SIGTERM",
      new Date("2026-03-19T00:06:00.000Z"),
    );

    expect(result).toMatchObject({
      interrupted: 0,
      interruptedRunIds: [],
      retryRunIds: [],
    });
    const run = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(run).toMatchObject({
      status: "succeeded",
      errorCode: null,
      signal: null,
    });
    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("claimed");
  });

  it("does not enqueue duplicate restart recovery for the same interrupted run", async () => {
    const { agentId, runId, issueId, wakeupRequestId } = await seedRunFixture({
      agentStatus: "running",
    });
    const heartbeat = createHeartbeat();
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

    await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date("2026-03-19T00:06:00.000Z"));
    const firstRetry = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.retryOfRunId, runId)))
      .then((rows) => rows[0] ?? null);
    expect(firstRetry?.id).toBeTruthy();

    await db
      .update(heartbeatRuns)
      .set({ status: "running", finishedAt: null, updatedAt: new Date("2026-03-19T00:07:00.000Z") })
      .where(eq(heartbeatRuns.id, runId));
    await db
      .update(agentWakeupRequests)
      .set({ status: "claimed", finishedAt: null, updatedAt: new Date("2026-03-19T00:07:00.000Z") })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    await db
      .update(issues)
      .set({ checkoutRunId: runId, executionRunId: runId, updatedAt: new Date("2026-03-19T00:07:00.000Z") })
      .where(eq(issues.id, issueId));

    const secondDrain = await heartbeat.drainRunningRunsForShutdown(
      "SIGTERM",
      new Date("2026-03-19T00:08:00.000Z"),
    );
    expect(secondDrain.retryRunIds).toEqual([firstRetry?.id]);

    const retryRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.retryOfRunId, runId)));
    expect(retryRuns).toHaveLength(1);
    expect(retryRuns[0]?.id).toBe(firstRetry?.id);
  });

  it("chains a single retry when restart recovery is interrupted by a second graceful shutdown", async () => {
    const { agentId, runId, issueId } = await seedRunFixture({
      agentStatus: "running",
    });
    const heartbeat = createHeartbeat();
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

    await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date("2026-03-19T00:06:00.000Z"));
    const firstRetry = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.retryOfRunId, runId)))
      .then((rows) => rows[0] ?? null);
    expect(firstRetry?.id).toBeTruthy();

    await db
      .update(heartbeatRuns)
      .set({ status: "running", startedAt: new Date("2026-03-19T00:07:00.000Z"), updatedAt: new Date("2026-03-19T00:07:00.000Z") })
      .where(eq(heartbeatRuns.id, firstRetry!.id));
    await db
      .update(agentWakeupRequests)
      .set({ status: "claimed", claimedAt: new Date("2026-03-19T00:07:00.000Z"), updatedAt: new Date("2026-03-19T00:07:00.000Z") })
      .where(eq(agentWakeupRequests.id, firstRetry!.wakeupRequestId));
    await db
      .update(issues)
      .set({ checkoutRunId: firstRetry!.id, executionRunId: firstRetry!.id, updatedAt: new Date("2026-03-19T00:07:00.000Z") })
      .where(eq(issues.id, issueId));
    heartbeat.__test_unsafelyTrackActiveRunExecution(firstRetry!.id);

    const secondDrain = await heartbeat.drainRunningRunsForShutdown(
      "SIGTERM",
      new Date("2026-03-19T00:08:00.000Z"),
    );
    expect(secondDrain.interruptedRunIds).toEqual([firstRetry!.id]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(3);
    expect(runs.find((row) => row.id === runId)?.status).toBe("interrupted");
    expect(runs.find((row) => row.id === firstRetry!.id)?.status).toBe("interrupted");

    const originalRetries = runs.filter((row) => row.retryOfRunId === runId);
    expect(originalRetries).toHaveLength(1);
    const secondRetry = runs.find((row) => row.retryOfRunId === firstRetry!.id);
    expect(secondRetry).toMatchObject({
      status: "queued",
      processLossRetryCount: 2,
    });

    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.checkoutRunId).toBeNull();
    expect(issue?.executionRunId).toBeNull();
  });

  // BLO-49138: with replicas > 1, a `status = running` scan selected the peer
  // replica's runs too; paperclip-1's drain killed 10 live k8s Jobs on 2026-10-24.
  it("leaves a running run this worker does not own untouched on graceful shutdown (BLO-49138)", async () => {
    const { runId } = await seedRunFixture({ agentStatus: "running" });
    const heartbeat = createHeartbeat();

    const result = await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date("2026-03-19T00:06:00.000Z"));

    expect(result.interruptedRunIds).toEqual([]);
    const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0]);
    expect(run?.status).toBe("running");
    expect(run?.errorCode).toBeNull();
  });

  it("leaves this worker's own external-lifecycle run running so restart reattach keeps its Job (BLO-49138)", async () => {
    const { runId } = await seedRunFixture({ agentStatus: "running", adapterType: "claude_k8s" });
    const heartbeat = createHeartbeat();
    heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

    const result = await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date("2026-03-19T00:06:00.000Z"));

    expect(result.interruptedRunIds).toEqual([]);
    const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0]);
    expect(run?.status).toBe("running");
  });

  it("releases active environment leases when an orphaned run is reaped", async () => {
    const { runId, issueId, companyId } = await seedRunFixture({
      processPid: 999_999_999,
    });
    const { leaseId } = await seedEnvironmentLeaseFixture({
      companyId,
      runId,
      issueId,
    });
    const heartbeat = createHeartbeat();

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(1);
    expect(result.runIds).toEqual([runId]);

    const lease = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.id, leaseId))
      .then((rows) => rows[0] ?? null);
    expect(lease?.status).toBe("failed");
    expect(lease?.releasedAt).toBeTruthy();
  });

  it.skipIf(process.platform === "win32")("reaps orphaned descendant process groups when the parent pid is already gone", async () => {
    const orphan = await spawnOrphanedProcessGroup();
    cleanupPids.add(orphan.descendantPid);
    expect(isPidAlive(orphan.descendantPid)).toBe(true);

    const { agentId, runId, issueId } = await seedRunFixture({
      agentStatus: "idle",
      processPid: orphan.processPid,
      processGroupId: orphan.processGroupId,
      contextSnapshot: {
        reviewKind: "pr_review",
        taskKey: "pr_review:paperclipai/paperclip:124",
      },
    });

    const result = await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
    expect(result.reaped).toBe(1);
    expect(result.runIds).toEqual([runId]);

    expect(await waitForPidExit(orphan.descendantPid, 2_000)).toBe(true);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);

    const failedRun = runs.find((row) => row.id === runId);
    expect(failedRun?.status).toBe("failed");
    expect(failedRun?.errorCode).toBe("process_lost");
    expect(failedRun?.error).toContain("descendant process group");
    expect(failedRun?.resultJson).toMatchObject({
      stopReason: UNMANAGED_BACKGROUND_TASK_STOP_REASON,
      unmanagedBackgroundTask: {
        kind: "orphaned_process_group_cleanup",
        stopped: true,
        stopReason: UNMANAGED_BACKGROUND_TASK_STOP_REASON,
        reason: UNMANAGED_BACKGROUND_TASK_LIVENESS_REASON,
        processPid: orphan.processPid,
        processGroupId: orphan.processGroupId,
      },
    });

    const retryRun = runs.find((row) => row.id !== runId);
    expect(["queued", "running"]).toContain(retryRun?.status);

    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.executionRunId).toBeNull();
  });

  it("blocks the issue when process-loss retry is exhausted and the immediate continuation recovery also fails", async () => {
    mockAdapterExecute.mockRejectedValueOnce(new Error("continuation recovery failed"));

    const { companyId, agentId, runId, issueId } = await seedRunFixture({
      agentStatus: "idle",
      processPid: 999_999_999,
      processLossRetryCount: 1,
    });
    const resolvedBlockerId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(issues).values({
      id: resolvedBlockerId,
      companyId,
      title: "Already completed prerequisite",
      status: "done",
      priority: "medium",
      issueNumber: 2,
      identifier: `${issuePrefix}-2`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: resolvedBlockerId,
      relatedIssueId: issueId,
      type: "blocks",
    });

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(1);
    expect(result.runIds).toEqual([runId]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);
    expect(runs.find((row) => row.id === runId)?.status).toBe("failed");
    const continuationRun = runs.find((row) => row.id !== runId);
    expect(continuationRun?.contextSnapshot as Record<string, unknown> | undefined).toMatchObject({
      retryReason: "issue_continuation_needed",
      retryOfRunId: runId,
    });
    if (!continuationRun?.id) throw new Error("Expected continuation recovery run to exist");

    const settledContinuationRun = await waitForRunToSettle(heartbeat, continuationRun.id, 10_000);
    expect(settledContinuationRun?.status).toBe("failed");

    const blockedIssue = await waitForValue(
      async () => db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => {
        const issue = rows[0] ?? null;
        return issue?.status === "blocked" ? issue : null;
      }),
      10_000,
    );
    expect(blockedIssue?.status).toBe("blocked");
    expect(blockedIssue?.executionRunId).toBeNull();
    expect(blockedIssue?.checkoutRunId).toBeNull();

    const recovery = await expectStrandedRecoveryArtifacts({
      companyId,
      agentId,
      issueId,
      runId: continuationRun.id,
      previousStatus: "in_progress",
      retryReason: "issue_continuation_needed",
    });

    const blockerRelations = await db
      .select()
      .from(issueRelations)
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.relatedIssueId, issueId),
          eq(issueRelations.type, "blocks"),
        ),
      );
    expect(blockerRelations.map((relation) => relation.issueId)).toEqual([]);

    const comments = await waitForValue(async () => {
      const rows = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      return rows.length > 0 ? rows : null;
    });
    expect(comments).toHaveLength(1);
    expect(comments![0]?.body).toContain("retried continuation");
    expect(comments![0]?.body).toContain(`Recovery action: \`${recovery.id}\``);
  });

  it("blocks failed recovery work in place during immediate terminal-run cleanup", async () => {
    const sourceIssueId = randomUUID();
    const { companyId, agentId, runId, issueId } = await seedRunFixture({
      agentStatus: "idle",
      processPid: 999_999_999,
      processLossRetryCount: 1,
      runErrorCode: "process_lost",
      runError: "Authorization: Bearer sk-test-recovery-secret",
    });
    await db
      .update(issues)
      .set({
        title: "Recover stalled issue PAP-1",
        originKind: "stranded_issue_recovery",
        originId: sourceIssueId,
      })
      .where(eq(issues.id, issueId));
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Original stranded source",
      status: "blocked",
      priority: "medium",
      issueNumber: 2,
      identifier: `${issuePrefix}-2`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId,
      relatedIssueId: sourceIssueId,
      type: "blocks",
    });

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(1);
    expect(result.runIds).toEqual([runId]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("failed");

    const recoveryIssue = await waitForValue(async () =>
      db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => {
        const issue = rows[0] ?? null;
        return issue?.status === "blocked" ? issue : null;
      })
    );
    expect(recoveryIssue?.assigneeAgentId).toBe(agentId);
    expect(recoveryIssue?.originKind).toBe("stranded_issue_recovery");
    expect(recoveryIssue?.originId).toBe(sourceIssueId);
    expect(recoveryIssue?.executionRunId).toBeNull();

    const nestedRecoveries = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery"), eq(issues.originId, issueId)));
    expect(nestedRecoveries).toHaveLength(0);

    const comments = await waitForValue(async () => {
      const rows = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      return rows.length > 0 ? rows : null;
    });
    expect(comments).toHaveLength(1);
    expect(comments![0]?.body).toContain("stopped automatic stranded-work recovery");
    expect(comments![0]?.body).toContain("recovery issues do not create nested `stranded_issue_recovery` issues");
    // Failure summary surfaces the errorCode (and a redacted error message
    // when present) so the recovery agent can see WHY the original assignee
    // failed without inspecting the linked run. Secrets are still scrubbed
    // — see the explicit `not.toContain` assertion above where applicable.
    expect(comments![0]?.body).toContain("Latest retry failure:");
    expect(comments![0]?.body).not.toContain("sk-test-recovery-secret");
    await expect(sourceBlockerIssueIds(companyId, sourceIssueId)).resolves.toEqual([issueId]);
  });

  it("does not block paused-tree work when immediate continuation recovery is suppressed by the hold", async () => {
    const { companyId, agentId, runId, issueId } = await seedRunFixture({
      agentStatus: "idle",
      processPid: 999_999_999,
      processLossRetryCount: 1,
    });
    await db.insert(issueTreeHolds).values({
      companyId,
      rootIssueId: issueId,
      mode: "pause",
      status: "active",
      reason: "pause immediate recovery subtree",
      releasePolicy: { strategy: "manual" },
    });

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(1);
    expect(result.runIds).toEqual([runId]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("failed");

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");
    expect(issue?.executionRunId).toBeNull();
    // Terminal run cleanup releases the checkout lock even when paused-tree recovery is suppressed.
    expect(issue?.checkoutRunId).toBeNull();

    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  });

  it("does not treat synthetic k8s keepalive chunks as run output progress", async () => {
    const readOutputProgress = async (runId: string) =>
      db
        .select({
          lastOutputAt: heartbeatRuns.lastOutputAt,
          lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
          lastOutputSeq: heartbeatRuns.lastOutputSeq,
          lastOutputStream: heartbeatRuns.lastOutputStream,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);

    let progressBeforeKeepalive: Awaited<ReturnType<typeof readOutputProgress>> = null;
    let progressAfterKeepalive: Awaited<ReturnType<typeof readOutputProgress>> = null;

    mockAdapterExecute.mockImplementationOnce(async (ctx) => {
      progressBeforeKeepalive = await readOutputProgress(ctx.runId);
      await ctx.onLog?.(
        "stdout",
        "[paperclip] keepalive — job ac-agent-123 running (713s since last output)\n",
      );
      progressAfterKeepalive = await readOutputProgress(ctx.runId);
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Completed after a synthetic keepalive.",
        provider: "test",
        model: "test-model",
        resultJson: { result: "done" },
      };
    });

    const { runId } = await seedQueuedIssueRunFixture();

    await heartbeat.resumeQueuedRuns();
    const settledRun = await waitForRunToSettle(heartbeat, runId);

    expect(settledRun?.status).toBe("succeeded");
    expect(settledRun?.logBytes ?? 0).toBeGreaterThan(0);
    expect(progressAfterKeepalive).not.toBeNull();
    expect(progressAfterKeepalive?.lastOutputAt?.toISOString() ?? null).toBe(
      progressBeforeKeepalive?.lastOutputAt?.toISOString() ?? null,
    );
    expect(progressAfterKeepalive?.lastUsefulActionAt?.toISOString() ?? null).toBe(
      progressBeforeKeepalive?.lastUsefulActionAt?.toISOString() ?? null,
    );
    expect(progressAfterKeepalive?.lastOutputSeq).toBe(progressBeforeKeepalive?.lastOutputSeq);
    expect(progressAfterKeepalive?.lastOutputStream).toBe(progressBeforeKeepalive?.lastOutputStream);
    expect(settledRun?.stdoutExcerpt ?? "").not.toContain("[paperclip] keepalive");
  });

  it("persists useful progress while an external-lifecycle run is still active", async () => {
    let liveProgress: Date | null = null;
    mockAdapterExecute.mockImplementationOnce(async (ctx) => {
      await ctx.onLog?.("stdout", "Agent completed a repository inspection.\n");
      liveProgress = await db
        .select({ lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, ctx.runId))
        .then((rows) => rows[0]?.lastUsefulActionAt ?? null);
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Completed after reporting progress.",
        provider: "test",
        model: "test-model",
        resultJson: { result: "done" },
      };
    });

    const { runId } = await seedQueuedIssueRunFixture();
    await heartbeat.resumeQueuedRuns();
    await waitForRunToSettle(heartbeat, runId);

    expect(liveProgress).toBeInstanceOf(Date);
  });

  async function settleClaimedPrReview(
    verification:
      | { kind: "result"; value: { found: true; via: "review" | "comment" } | { found: false } | { error: string } }
      | { kind: "throw" },
  ) {
    const headSha = "075a9aeff53a229199ab0583e916f33c22459983";
    const summary = `Posted the consolidated Ally review on #1648 at ${headSha}.`;
    mockAdapterExecute.mockResolvedValueOnce({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary,
      resultJson: { summary },
      provider: "test",
      model: "test-model",
    });
    if (verification.kind === "throw") {
      mockGithubHasReviewerEvidenceForPr.mockRejectedValueOnce(new Error("GitHub unavailable"));
    } else {
      mockGithubHasReviewerEvidenceForPr.mockResolvedValueOnce(verification.value);
    }
    const { runId } = await seedQueuedIssueRunFixture();
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          reviewKind: "pr_review",
          taskKey: `pr_review:blockcast/onprem-k8s:1648:${headSha}`,
          githubRepoFullName: "Blockcast/onprem-k8s",
          githubPrNumber: 1648,
          githubHeadSha: headSha,
        },
      })
      .where(eq(heartbeatRuns.id, runId));

    await heartbeat.resumeQueuedRuns();
    const settledRun = await waitForRunToSettle(heartbeat, runId);

    return { headSha, runId, settledRun };
  }

  it("completes a claimed PR review only after trusted exact-head App evidence is found", async () => {
    const { headSha, settledRun } = await settleClaimedPrReview({
      kind: "result",
      value: { found: true, via: "comment" },
    });

    expect(mockGithubHasReviewerEvidenceForPr).toHaveBeenCalledWith({
      repoFullName: "Blockcast/onprem-k8s",
      prNumber: 1648,
      headSha,
    });
    expect(settledRun).toMatchObject({
      status: "succeeded",
      errorCode: null,
    });
  });

  it("fails a completed PR-review run whose local claim has no trusted-App evidence", async () => {
    const { headSha, settledRun } = await settleClaimedPrReview({
      kind: "result",
      value: { found: false },
    });

    expect(mockGithubHasReviewerEvidenceForPr).toHaveBeenCalledWith({
      repoFullName: "Blockcast/onprem-k8s",
      prNumber: 1648,
      headSha,
    });
    expect(settledRun).toMatchObject({
      status: "failed",
      errorCode: "pr_review_output_missing",
    });
  });

  it("classifies a GitHub evidence API error separately from missing review output", async () => {
    const { settledRun } = await settleClaimedPrReview({
      kind: "result",
      value: { error: "reviews_http_503" },
    });

    expect(settledRun).toMatchObject({
      status: "failed",
      errorCode: "pr_review_verification_unavailable",
      error: expect.stringContaining("reviews_http_503"),
    });
  });

  it("classifies a thrown GitHub evidence check separately from missing review output", async () => {
    const { settledRun } = await settleClaimedPrReview({ kind: "throw" });

    expect(settledRun).toMatchObject({
      status: "failed",
      errorCode: "pr_review_verification_unavailable",
      error: expect.stringContaining("verification_threw"),
    });
  });

  it("materializes missing opencode_k8s shared docs before adapter dispatch", async () => {
    const instructionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-k8s-docs-"));
    await fs.writeFile(
      path.join(instructionsRoot, "AGENTS.md"),
      "Read: docs/architecture-template.md\n",
      "utf8",
    );

    try {
      const { agentId, runId } = await seedQueuedIssueRunFixture();
      await db
        .update(agents)
        .set({
          adapterType: "opencode_k8s",
          adapterConfig: {
            instructionsBundleMode: "external",
            instructionsRootPath: instructionsRoot,
            instructionsFilePath: path.join(instructionsRoot, "AGENTS.md"),
            instructionsEntryFile: "AGENTS.md",
          },
        })
        .where(eq(agents.id, agentId));

      await heartbeat.resumeQueuedRuns();
      await waitForRunToSettle(heartbeat, runId);

      const adapterCall = mockAdapterExecute.mock.calls.find(([ctx]) => ctx.runId === runId)?.[0] as
        | { context?: { paperclipWorkspace?: { cwd?: unknown } } }
        | undefined;
      const workspaceCwd = adapterCall?.context?.paperclipWorkspace?.cwd;
      expect(workspaceCwd).toBeTypeOf("string");
      const materialized = await fs.readFile(
        path.join(workspaceCwd as string, "docs", "architecture-template.md"),
        "utf8",
      );
      expect(materialized).toContain("# Missing Shared Documentation: docs/architecture-template.md");
      expect(materialized).toContain("Continue the run without failing");
    } finally {
      await fs.rm(instructionsRoot, { recursive: true, force: true });
    }
  });

  // Twin of the test above, and it guards a line no other test reaches: `claude_k8s`'s
  // membership in SHARED_DOC_MATERIALIZING_ADAPTER_TYPES. Every other shared-doc test drives
  // `opencode_k8s`, so dropping `claude_k8s` back out of that set would leave the whole suite
  // green while silently restoring the defect this change exists to fix — every Penstock agent
  // is `claude_k8s`, so materialization would stop running for all of them.
  it("materializes missing claude_k8s shared docs before adapter dispatch", async () => {
    const instructionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-claude-k8s-docs-"));
    await fs.writeFile(
      path.join(instructionsRoot, "AGENTS.md"),
      "Read: docs/architecture-template.md\n",
      "utf8",
    );

    try {
      const { agentId, runId } = await seedQueuedIssueRunFixture();
      await db
        .update(agents)
        .set({
          adapterType: "claude_k8s",
          adapterConfig: {
            instructionsBundleMode: "external",
            instructionsRootPath: instructionsRoot,
            instructionsFilePath: path.join(instructionsRoot, "AGENTS.md"),
            instructionsEntryFile: "AGENTS.md",
          },
        })
        .where(eq(agents.id, agentId));

      await heartbeat.resumeQueuedRuns();
      await waitForRunToSettle(heartbeat, runId);

      const adapterCall = mockAdapterExecute.mock.calls.find(([ctx]) => ctx.runId === runId)?.[0] as
        | { context?: { paperclipWorkspace?: { cwd?: unknown } } }
        | undefined;
      const workspaceCwd = adapterCall?.context?.paperclipWorkspace?.cwd;
      expect(workspaceCwd).toBeTypeOf("string");
      const materialized = await fs.readFile(
        path.join(workspaceCwd as string, "docs", "architecture-template.md"),
        "utf8",
      );
      expect(materialized).toContain("# Missing Shared Documentation: docs/architecture-template.md");
    } finally {
      await fs.rm(instructionsRoot, { recursive: true, force: true });
    }
  });

  it("does not materialize opencode_k8s shared docs when instructions do not reference them", async () => {
    const instructionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-k8s-docs-"));
    await fs.writeFile(path.join(instructionsRoot, "AGENTS.md"), "No shared docs referenced here.\n", "utf8");

    try {
      const { agentId, runId } = await seedQueuedIssueRunFixture();
      await db
        .update(agents)
        .set({
          adapterType: "opencode_k8s",
          adapterConfig: {
            instructionsBundleMode: "external",
            instructionsRootPath: instructionsRoot,
            instructionsFilePath: path.join(instructionsRoot, "AGENTS.md"),
            instructionsEntryFile: "AGENTS.md",
          },
        })
        .where(eq(agents.id, agentId));

      await heartbeat.resumeQueuedRuns();
      await waitForRunToSettle(heartbeat, runId);

      const adapterCall = mockAdapterExecute.mock.calls.find(([ctx]) => ctx.runId === runId)?.[0] as
        | { context?: { paperclipWorkspace?: { cwd?: unknown } } }
        | undefined;
      const workspaceCwd = adapterCall?.context?.paperclipWorkspace?.cwd;
      expect(workspaceCwd).toBeTypeOf("string");
      await expect(fs.stat(path.join(workspaceCwd as string, "docs"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(instructionsRoot, { recursive: true, force: true });
    }
  });

  it("logs non-missing opencode_k8s instructions read failures", async () => {
    const instructionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-k8s-docs-"));
    await fs.mkdir(path.join(instructionsRoot, "AGENTS.md"));

    try {
      const { agentId, runId } = await seedQueuedIssueRunFixture();
      await db
        .update(agents)
        .set({
          adapterType: "opencode_k8s",
          adapterConfig: {
            instructionsBundleMode: "external",
            instructionsRootPath: instructionsRoot,
            instructionsFilePath: path.join(instructionsRoot, "AGENTS.md"),
            instructionsEntryFile: "AGENTS.md",
          },
        })
        .where(eq(agents.id, agentId));

      await heartbeat.resumeQueuedRuns();
      const settledRun = await waitForRunToSettle(heartbeat, runId);

      expect(settledRun?.stderrExcerpt ?? "").toContain(
        "Skipped external k8s shared docs materialization: failed to read instructions entry",
      );
      expect(settledRun?.stderrExcerpt ?? "").toContain("EISDIR");
    } finally {
      await fs.rm(instructionsRoot, { recursive: true, force: true });
    }
  });

  it("schedules a bounded retry for codex transient upstream failures instead of blocking the issue immediately", async () => {
    mockAdapterExecute.mockResolvedValueOnce({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "adapter_failed",
      errorFamily: "transient_upstream",
      errorMessage:
        "Error running remote compact task: We're currently experiencing high demand, which may cause temporary errors.",
      provider: "openai",
      model: "gpt-5.4",
      resultJson: {
        errorFamily: "transient_upstream",
      },
    });

    const { agentId, runId, issueId } = await seedQueuedIssueRunFixture();

    await heartbeat.resumeQueuedRuns();
    await waitForRunToSettle(heartbeat, runId);

    const runs = await waitForValue(async () => {
      const rows = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, agentId));
      return rows.length >= 2 ? rows : null;
    });
    expect(runs).toHaveLength(2);

    const failedRun = runs?.find((row) => row.id === runId);
    const retryRun = runs?.find((row) => row.id !== runId);
    expect(failedRun?.status).toBe("failed");
    expect(failedRun?.errorCode).toBe("adapter_failed");
    expect((failedRun?.resultJson as Record<string, unknown> | null)?.errorFamily).toBe("transient_upstream");
    expect(retryRun?.status).toBe("scheduled_retry");
    expect(retryRun?.scheduledRetryReason).toBe("transient_failure");
    expect(retryRun?.contextSnapshot).toMatchObject({
      codexTransientFallbackMode: "same_session",
    });
    expect(retryRun?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");

    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");
    expect(issue?.executionRunId).toBeNull();

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  });

  it("schedules bounded retries for failed accepted interaction continuation wakes", async () => {
    const { companyId, agentId, runId, wakeupRequestId, issueId } = await seedQueuedIssueRunFixture();
    const interactionId = randomUUID();

    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      createdByAgentId: agentId,
      resolvedByUserId: "responsible-user",
      resolvedAt: new Date("2026-03-19T00:00:00.000Z"),
      payload: {
        version: 1,
        prompt: "Approve the plan?",
        target: {
          type: "issue_document",
          issueId,
          key: "plan",
          revisionId: randomUUID(),
        },
      },
      result: { version: 1, outcome: "accepted" },
    });

    await db
      .update(agentWakeupRequests)
      .set({
        source: "automation",
        reason: "issue_commented",
        payload: {
          issueId,
          interactionId,
          interactionKind: "request_confirmation",
          interactionStatus: "accepted",
          mutation: "interaction",
        },
      })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    await db
      .update(heartbeatRuns)
      .set({
        invocationSource: "automation",
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "issue_commented",
          mutation: "interaction",
          interactionId,
          interactionKind: "request_confirmation",
          interactionStatus: "accepted",
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    await db
      .update(issues)
      .set({ status: "in_review" })
      .where(eq(issues.id, issueId));

    mockAdapterExecute.mockRejectedValueOnce(
      new Error('Failed to start command "codex" in "/workspace". Verify adapter command, working directory, and PATH.'),
    );

    const heartbeat = createHeartbeat();
    await heartbeat.resumeQueuedRuns();

    const runs = await waitForValue(async () => {
      const rows = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, agentId));
      return rows.length >= 2 ? rows : null;
    });
    expect(runs).toHaveLength(2);

    const failedRun = runs?.find((row) => row.id === runId);
    const retryRun = runs?.find((row) => row.id !== runId);
    expect(failedRun).toMatchObject({
      status: "failed",
      errorCode: "adapter_failed",
    });
    expect(retryRun).toMatchObject({
      status: "scheduled_retry",
      retryOfRunId: runId,
      scheduledRetryAttempt: 1,
      scheduledRetryReason: INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
    });
    expect(retryRun?.contextSnapshot).toMatchObject({
      issueId,
      interactionId,
      interactionStatus: "accepted",
      retryReason: INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
      wakeReason: INTERACTION_CONTINUATION_INFRA_WAKE_REASON,
      scheduledRetryAttempt: 1,
    });

    const wakeups = await db
      .select({
        id: agentWakeupRequests.id,
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        runId: agentWakeupRequests.runId,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeups.find((row) => row.id === wakeupRequestId)).toMatchObject({
      status: "failed",
      reason: "issue_commented",
      runId,
    });
    expect(wakeups.find((row) => row.runId === retryRun?.id)).toMatchObject({
      status: "queued",
      reason: INTERACTION_CONTINUATION_INFRA_WAKE_REASON,
      payload: expect.objectContaining({
        issueId,
        interactionId,
        retryOfRunId: runId,
        retryReason: INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
        scheduledRetryAttempt: 1,
      }),
    });

    const issue = await db
      .select({ status: issues.status, executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue).toEqual({
      status: "in_review",
      executionRunId: null,
    });

    const comments = await waitForValue(async () => {
      const rows = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      return rows.length > 0 ? rows : null;
    });
    expect(comments).toHaveLength(1);
    expect(comments?.[0]).toMatchObject({
      authorType: "system",
      createdByRunId: runId,
      body: "Agent failed to resume after approval: `adapter_failed` — retrying (attempt 1/3)",
    });

    const interaction = await waitForValue(async () => {
      const row = await db
        .select({ result: issueThreadInteractions.result })
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0] ?? null);
      const result = row?.result;
      return result && typeof result === "object" && "resumeFailure" in result ? row : null;
    });
    expect(interaction?.result).toMatchObject({
      version: 1,
      outcome: "accepted",
      resumeFailure: {
        status: "retrying",
        errorCode: "adapter_failed",
        attempt: 1,
        maxAttempts: 3,
        runId,
        retryRunId: retryRun?.id ?? null,
      },
    });
    mockAdapterExecute.mockClear();
  });

  it("escalates exhausted plan approval resume failures with a system comment and recovery action", async () => {
    const { companyId, agentId, runId, issueId } = await seedQueuedIssueRunFixture();
    const interactionId = randomUUID();

    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      createdByAgentId: agentId,
      resolvedByUserId: "responsible-user",
      resolvedAt: new Date("2026-03-19T00:00:00.000Z"),
      payload: {
        version: 1,
        prompt: "Approve the plan?",
        target: {
          type: "issue_document",
          issueId,
          key: "plan",
          revisionId: randomUUID(),
        },
      },
      result: { version: 1, outcome: "accepted" },
    });
    await db
      .update(heartbeatRuns)
      .set({
        status: "failed",
        error: "Failed to start command",
        errorCode: "adapter_failed",
        scheduledRetryAttempt: 3,
        scheduledRetryReason: INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: INTERACTION_CONTINUATION_INFRA_WAKE_REASON,
          retryReason: INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
          mutation: "interaction",
          interactionId,
          interactionKind: "request_confirmation",
          interactionStatus: "accepted",
        },
        finishedAt: new Date("2026-03-19T00:10:00.000Z"),
      })
      .where(eq(heartbeatRuns.id, runId));
    await db
      .update(issues)
      .set({ status: "in_review", executionRunId: runId })
      .where(eq(issues.id, issueId));

    const heartbeat = createHeartbeat();
    const result = await heartbeat.scheduleBoundedRetry(runId, {
      retryReason: INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
      wakeReason: INTERACTION_CONTINUATION_INFRA_WAKE_REASON,
      maxAttempts: 3,
    });

    expect(result).toMatchObject({
      outcome: "retry_exhausted",
      maxAttempts: 3,
    });

    const issue = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");

    const recoveryAction = await db
      .select({ id: issueRecoveryActions.id, status: issueRecoveryActions.status, sourceIssueId: issueRecoveryActions.sourceIssueId })
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId))
      .then((rows) => rows[0] ?? null);
    expect(recoveryAction).toMatchObject({
      status: "active",
      sourceIssueId: issueId,
    });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      authorType: "system",
      body: expect.stringContaining("Agent failed to resume after approval: `adapter_failed` — needs attention"),
    });
    expect(comments[0]?.body).toContain("Recovery action:");

    const interaction = await db
      .select({ result: issueThreadInteractions.result })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId))
      .then((rows) => rows[0] ?? null);
    expect(interaction?.result).toMatchObject({
      version: 1,
      outcome: "accepted",
      resumeFailure: {
        status: "needs_attention",
        errorCode: "adapter_failed",
        attempt: 3,
        maxAttempts: 3,
        runId,
        recoveryActionId: recoveryAction?.id ?? null,
      },
    });
  });

  // Scenario 4: `process_lost` before the agent started is retried like
  // other infrastructure failures. Distinct from the pid-based process-loss retry
  // ("queues exactly one retry when the recorded local pid is dead"): here no pid was ever
  // recorded (the process died before producing output), so the reaper falls through to the
  // accepted-interaction infra-retry path. Pre-P1 `process_lost` was not retry-eligible there.
  it("retries a plan-approval continuation lost as process_lost before agent start as an infrastructure failure", async () => {
    const { companyId, agentId, runId, wakeupRequestId, issueId } = await seedQueuedIssueRunFixture();
    const interactionId = randomUUID();

    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      createdByAgentId: agentId,
      resolvedByUserId: "responsible-user",
      resolvedAt: new Date("2026-03-19T00:00:00.000Z"),
      payload: {
        version: 1,
        prompt: "Approve the plan?",
        target: { type: "issue_document", issueId, key: "plan", revisionId: randomUUID() },
      },
      result: { version: 1, outcome: "accepted" },
    });

    // The continuation wake was claimed and a run spawned, but the process was lost before
    // the agent produced any output — no pid/process-group was ever recorded.
    await db
      .update(agentWakeupRequests)
      .set({
        source: "automation",
        reason: "issue_commented",
        status: "claimed",
        payload: {
          issueId,
          interactionId,
          interactionKind: "request_confirmation",
          interactionStatus: "accepted",
          mutation: "interaction",
        },
      })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    await db
      .update(heartbeatRuns)
      .set({
        status: "running",
        invocationSource: "automation",
        processPid: null,
        processGroupId: null,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "issue_commented",
          mutation: "interaction",
          interactionId,
          interactionKind: "request_confirmation",
          interactionStatus: "accepted",
        },
        startedAt: new Date("2026-03-19T00:00:00.000Z"),
        updatedAt: new Date("2026-03-19T00:00:00.000Z"),
      })
      .where(eq(heartbeatRuns.id, runId));
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));

    const heartbeat = createHeartbeat();
    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(1);
    expect(result.runIds).toEqual([runId]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);

    const failedRun = runs.find((row) => row.id === runId);
    const retryRun = runs.find((row) => row.id !== runId);
    expect(failedRun).toMatchObject({ status: "failed", errorCode: "process_lost" });
    expect(retryRun).toMatchObject({
      status: "scheduled_retry",
      retryOfRunId: runId,
      scheduledRetryAttempt: 1,
      scheduledRetryReason: INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
    });
    expect(retryRun?.contextSnapshot).toMatchObject({
      issueId,
      interactionId,
      interactionStatus: "accepted",
      retryReason: INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
      wakeReason: INTERACTION_CONTINUATION_INFRA_WAKE_REASON,
      scheduledRetryAttempt: 1,
    });

    const retryWakeup = await db
      .select({ reason: agentWakeupRequests.reason, status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.runId, retryRun?.id ?? ""))
      .then((rows) => rows[0] ?? null);
    expect(retryWakeup?.reason).toBe(INTERACTION_CONTINUATION_INFRA_WAKE_REASON);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      authorType: "system",
      body: "Agent failed to resume after approval: `process_lost` — retrying (attempt 1/3)",
    });

    const interaction = await db
      .select({ result: issueThreadInteractions.result })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId))
      .then((rows) => rows[0] ?? null);
    expect(interaction?.result).toMatchObject({
      version: 1,
      outcome: "accepted",
      resumeFailure: {
        status: "retrying",
        errorCode: "process_lost",
        attempt: 1,
        maxAttempts: 3,
        runId,
        retryRunId: retryRun?.id ?? null,
      },
    });
    mockAdapterExecute.mockClear();
  });

  it("blocks a git-sensitive local adapter before launch when a project-workspace-linked issue is missing its project id", async () => {
    mockAdapterExecute.mockClear();
    const { companyId, agentId, runId, issueId } = await seedQueuedIssueRunFixture();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip App",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      sourceType: "local_path",
      cwd: `/tmp/paperclip-missing-workspace-${randomUUID()}`,
      isPrimary: true,
    });
    await db
      .update(issues)
      .set({
        title: "Launch from linked workspace without project id",
        identifier: `${issuePrefix}-1`,
        projectId: null,
        projectWorkspaceId,
      })
      .where(eq(issues.id, issueId));

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    await heartbeat.resumeQueuedRuns();
    await waitForRunToSettle(heartbeat, runId, 15_000);

    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const failedRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(failedRun).toMatchObject({
      status: "failed",
      errorCode: "workspace_validation_failed",
    });
    expect(failedRun?.error).toContain("linked to a project workspace but has no project id");
    expect(failedRun?.resultJson).toMatchObject({
      workspaceValidation: {
        reason: "missing_project_id",
        adapterType: "codex_local",
        issueId,
        issueProjectId: null,
        issueProjectWorkspaceId: projectWorkspaceId,
      },
    });

    const issue = await waitForValue(async () =>
      db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => {
        const row = rows[0] ?? null;
        return row?.status === "blocked" ? row : null;
      }),
    );
    expect(issue?.executionRunId).toBeNull();

    const recoveryAction = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)))
      .then((rows) => rows[0] ?? null);
    // BLO-19924: `missing_project_id` is an unanswered-probe park, not a confirmed git
    // hazard, so it no longer keeps the `workspace_validation_failed` cause. That cause
    // is what carried `wakePolicy: manual_repair_required` — no wake at all, recoverable
    // only by a hand-run sweep. The wake_owner assertion below IS the fix; it is the
    // assertion that fails if the cause ever latches back.
    expect(recoveryAction).toMatchObject({
      kind: "stranded_assigned_issue",
      cause: "stranded_assigned_issue",
      status: "active",
      ownerAgentId: agentId,
      recoveryIssueId: null,
    });
    expect(recoveryAction?.wakePolicy).toMatchObject({
      type: "wake_owner",
      reason: "source_scoped_recovery_action",
      ownerAgentId: agentId,
    });
    expect(recoveryAction?.evidence).toMatchObject({
      sourceIssueId: issueId,
      latestRunId: runId,
      latestRunErrorCode: "workspace_validation_failed",
      recoveryCause: "stranded_assigned_issue",
    });

    const validationComment = await waitForValue(async () => {
      const rows = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      return rows.find((comment) => comment.body.includes("workspace failed validation")) ?? null;
    });
    expect(validationComment).toBeTruthy();
  });

  it("blocks before dispatch when a declared secret ref has no binding instead of emitting an opaque setup failure", async () => {
    const { companyId, agentId, runId, issueId } = await seedQueuedIssueRunFixture();
    const svc = secretService(db);
    const secretName = `unbound-runtime-${randomUUID()}`;
    const secret = await svc.create(companyId, {
      name: secretName,
      provider: "local_encrypted",
      value: "never-resolved",
    });
    // Declare the secret ref on the agent env WITHOUT creating a binding so the
    // pre-dispatch gate short-circuits to a configuration-incomplete blocker.
    await db
      .update(agents)
      .set({
        adapterConfig: {
          env: {
            UNBOUND_API_KEY: { type: "secret_ref", secretId: secret.id, version: "latest" },
          },
        },
      })
      .where(eq(agents.id, agentId));

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    await heartbeat.resumeQueuedRuns();
    await waitForRunToSettle(heartbeat, runId, 5_000);

    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const failedRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(failedRun).toMatchObject({
      status: "failed",
      errorCode: "configuration_incomplete",
    });
    expect(failedRun?.error).toContain("configuration incomplete");
    expect(failedRun?.error).toContain(secretName);
    expect(failedRun?.error).toContain("env.UNBOUND_API_KEY");
    expect(failedRun?.resultJson).toMatchObject({
      configurationIncomplete: {
        reason: "secret_binding_missing",
        missingBindings: [
          {
            consumerType: "agent",
            consumerId: agentId,
            configPath: "env.UNBOUND_API_KEY",
            envKey: "UNBOUND_API_KEY",
            secretId: secret.id,
            secretName,
          },
        ],
      },
    });
    // Value-free gate: no secret access events were recorded.
    expect(await svc.listAccessEvents(companyId, secret.id)).toHaveLength(0);

    const issue = await waitForValue(async () =>
      db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => {
        const row = rows[0] ?? null;
        return row?.status === "blocked" ? row : null;
      }),
    );
    expect(issue?.executionRunId).toBeNull();

    const recoveryAction = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)))
      .then((rows) => rows[0] ?? null);
    expect(recoveryAction).toMatchObject({
      kind: "configuration_validation",
      cause: "configuration_incomplete",
      status: "active",
      ownerAgentId: agentId,
      recoveryIssueId: null,
    });
    expect(recoveryAction?.nextAction).toContain("Bind the missing secret");

    const configurationComment = await waitForValue(async () => {
      const rows = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      return rows.find((comment) => comment.body.includes("secret/env bindings are missing")) ?? null;
    });
    expect(configurationComment).toBeTruthy();
  });

  it("queues one finish-handoff wake when a successful run leaves in-progress work without a next action", async () => {
    const { companyId, agentId, runId, issueId } = await seedQueuedIssueRunFixture();
    mockAdapterExecute.mockImplementationOnce(async (ctx: { runId: string }) => {
      await db.insert(issueComments).values({
        companyId,
        issueId,
        authorAgentId: agentId,
        createdByRunId: ctx.runId,
        body: "Implemented the backend detector, but did not choose a final issue state.",
      });
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Implemented the backend detector, but did not choose a final issue state.",
        resultJson: { summary: "Implemented the backend detector, but did not choose a final issue state." },
        provider: "test",
        model: "test-model",
      };
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    await heartbeat.resumeQueuedRuns();
    await waitForRunToSettle(heartbeat, runId, 5_000);

    const handoffWakeups = await waitForValue(async () => {
      const rows = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.agentId, agentId));
      const matches = rows.filter((wakeup) => wakeup.reason === "finish_successful_run_handoff");
      return matches.length > 0 ? matches : null;
    }, 120_000);
    await waitForHeartbeatIdle(db, 5_000);

    expect(handoffWakeups).toHaveLength(1);
    expect(handoffWakeups[0]?.idempotencyKey).toBe(`finish_successful_run_handoff:${issueId}:${runId}:1`);
    expect(handoffWakeups[0]?.payload).toMatchObject({
      issueId,
      sourceRunId: runId,
      handoffRequired: true,
      handoffReason: "successful_run_missing_state",
      handoffAttempt: 1,
      maxHandoffAttempts: 1,
      resumeIntent: true,
      resumeFromRunId: runId,
    });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    const handoffComment = comments.find((comment) => comment.body === SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_BODY);
    expect(handoffComment).toBeTruthy();
    expect(handoffComment?.authorType).toBe("system");
    expect(handoffComment?.presentation).toMatchObject({
      kind: "system_notice",
      tone: "warning",
      detailsDefaultOpen: false,
    });
    expect(handoffComment?.metadata).toMatchObject({
      version: 1,
      sections: expect.arrayContaining([
        expect.objectContaining({
          title: "Required action",
          rows: expect.arrayContaining([
            expect.objectContaining({ type: "key_value", label: "Missing disposition", value: "clear_next_step" }),
          ]),
        }),
        expect.objectContaining({
          title: "Run evidence",
          rows: expect.arrayContaining([
            expect.objectContaining({ type: "run_link", runId }),
            expect.objectContaining({ type: "key_value", label: "Normalized cause", value: SUCCESSFUL_RUN_MISSING_STATE_REASON }),
          ]),
        }),
      ]),
    });

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId));
    expect(activity.some((event) => event.action === "issue.successful_run_handoff_required")).toBe(true);
  });

  it("defers checkout restoration for taskId-only successful handoffs", async () => {
    const { companyId, agentId, runId, issueId } = await seedQueuedIssueRunFixture();
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          taskId: issueId,
          wakeReason: "issue_assigned",
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    await db
      .update(issues)
      .set({ checkoutRestoreStatus: "todo" })
      .where(eq(issues.id, issueId));
    mockAdapterExecute.mockImplementationOnce(async (ctx: { runId: string }) => {
      await db.insert(issueComments).values({
        companyId,
        issueId,
        authorAgentId: agentId,
        createdByRunId: ctx.runId,
        body: "Implemented the taskId-only work but did not choose a final disposition.",
      });
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Implemented the taskId-only work but did not choose a final disposition.",
        resultJson: {
          summary: "Implemented the taskId-only work but did not choose a final disposition.",
        },
        provider: "test",
        model: "test-model",
      };
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    await heartbeat.resumeQueuedRuns();
    const sourceRun = await waitForRunToSettle(heartbeat, runId, 10_000);
    expect(sourceRun?.status).toBe("succeeded");

    const handoffRun = await waitForValue(async () => {
      const rows = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, agentId));
      return rows.find((row) => {
        if (row.id === runId) return false;
        const context = row.contextSnapshot as Record<string, unknown> | null;
        return context?.wakeReason === "finish_successful_run_handoff";
      }) ?? null;
    });
    expect(handoffRun).toBeTruthy();
    if (!handoffRun) throw new Error("Expected taskId-only successful handoff run");

    const settledHandoff = await waitForRunToSettle(heartbeat, handoffRun.id, 10_000);
    expect(settledHandoff?.status).toBe("succeeded");
    expect(mockAdapterExecute.mock.calls.some(([context]) => context.runId === handoffRun.id)).toBe(true);

    const sourceAfter = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(sourceAfter).toMatchObject({
      status: "in_progress",
      checkoutRunId: null,
      executionRunId: null,
      checkoutRestoreStatus: null,
    });
  });

  it("requeues a missing-disposition handoff when the previous corrective wake was cancelled", async () => {
    const { companyId, agentId, runId, issueId } = await seedQueuedIssueRunFixture();
    const idempotencyKey = `finish_successful_run_handoff:${issueId}:${runId}:1`;
    await db.insert(agentWakeupRequests).values({
      id: randomUUID(),
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "finish_successful_run_handoff",
      payload: {
        issueId,
        sourceRunId: runId,
        handoffRequired: true,
        handoffReason: SUCCESSFUL_RUN_MISSING_STATE_REASON,
      },
      status: "cancelled",
      idempotencyKey,
      requestedAt: new Date("2026-03-19T00:00:01.000Z"),
      finishedAt: new Date("2026-03-19T00:00:02.000Z"),
      updatedAt: new Date("2026-03-19T00:00:02.000Z"),
    });
    mockAdapterExecute.mockImplementationOnce(async (ctx: { runId: string }) => {
      await db.insert(issueComments).values({
        companyId,
        issueId,
        authorAgentId: agentId,
        createdByRunId: ctx.runId,
        body: "Implemented recovery handling, but did not choose a final issue state.",
      });
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Implemented recovery handling, but did not choose a final issue state.",
        resultJson: { summary: "Implemented recovery handling, but did not choose a final issue state." },
        provider: "test",
        model: "test-model",
      };
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    await heartbeat.resumeQueuedRuns();
    await waitForRunToSettle(heartbeat, runId, 5_000);

    const handoffWakeups = await waitForValue(async () => {
      const rows = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.idempotencyKey, idempotencyKey));
      const requeued = rows.filter((wakeup) => wakeup.reason === "finish_successful_run_handoff");
      return requeued.length > 1 ? requeued : null;
    }, 120_000);
    await waitForHeartbeatIdle(db, 5_000);

    expect(handoffWakeups).toHaveLength(2);
    expect(handoffWakeups.filter((wakeup) => wakeup.status === "cancelled")).toHaveLength(1);
    expect(handoffWakeups.some((wakeup) => wakeup.status !== "cancelled")).toBe(true);
  });

  it("queues one missing-disposition handoff for artifact-producing successful runs left in progress", async () => {
    const { companyId, agentId, runId, issueId } = await seedQueuedIssueRunFixture();
    await db.update(issues).set({ workMode: "planning" }).where(eq(issues.id, issueId));
    mockAdapterExecute.mockImplementationOnce(async (ctx: { runId: string }) => {
      const documentId = randomUUID();
      const revisionId = randomUUID();
      await db.insert(issueComments).values({
        companyId,
        issueId,
        authorAgentId: agentId,
        createdByRunId: ctx.runId,
        body: "Drafted the Phase 3 test plan but did not choose a final issue disposition.",
      });
      await db.insert(documents).values({
        id: documentId,
        companyId,
        title: "Regression test plan",
        format: "markdown",
        latestBody: "# Regression test plan\n\n- Cover artifact-producing successful runs",
        latestRevisionId: revisionId,
        latestRevisionNumber: 1,
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
      });
      await db.insert(documentRevisions).values({
        id: revisionId,
        companyId,
        documentId,
        revisionNumber: 1,
        title: "Regression test plan",
        format: "markdown",
        body: "# Regression test plan\n\n- Cover artifact-producing successful runs",
        createdByAgentId: agentId,
        createdByRunId: ctx.runId,
      });
      await db.insert(issueDocuments).values({
        companyId,
        issueId,
        documentId,
        key: "plan",
      });
      await db.insert(issueWorkProducts).values({
        companyId,
        issueId,
        type: "report",
        provider: "test",
        externalId: "phase-3-report",
        title: "Phase 3 regression notes",
        status: "ready",
        summary: "Successful run produced a visible artifact.",
        createdByRunId: ctx.runId,
      });
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Created comments, a plan document, and a work product without choosing a disposition.",
        resultJson: {
          summary: "Created comments, a plan document, and a work product without choosing a disposition.",
        },
        provider: "test",
        model: "test-model",
      };
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    await heartbeat.resumeQueuedRuns();
    const settledRun = await waitForRunToSettle(heartbeat, runId, 5_000);

    const handoffWakeups = await waitForValue(async () => {
      const rows = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.agentId, agentId));
      const matches = rows.filter((wakeup) => wakeup.reason === "finish_successful_run_handoff");
      return matches.length > 0 ? matches : null;
    }, 120_000);
    await waitForHeartbeatIdle(db, 5_000);
    const classifiedRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);

    expect(classifiedRun?.status ?? settledRun?.status).toBe("succeeded");
    expect(classifiedRun?.livenessState).toBe("advanced");
    expect(handoffWakeups).toHaveLength(1);
    expect(handoffWakeups[0]?.idempotencyKey).toBe(`finish_successful_run_handoff:${issueId}:${runId}:1`);
    expect(handoffWakeups[0]?.payload).not.toHaveProperty("modelProfile");
    expect(handoffWakeups[0]?.payload).toMatchObject({
      recoveryIntent: "planning_only",
      allowDeliverableWork: false,
      allowDocumentUpdates: true,
      resumeRequiresNormalModel: false,
    });

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");
    await expect(sourceBlockerIssueIds(companyId, issueId)).resolves.toEqual([]);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments.filter((comment) => comment.body === SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_BODY)).toHaveLength(1);
    expect(comments.some((comment) => comment.body.startsWith("Drafted the Phase 3 test plan"))).toBe(true);

    const workProducts = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    expect(workProducts).toHaveLength(1);
    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);
  });

  it("redacts secret-bearing successful-run detected progress before handoff disclosure", async () => {
    const { agentId, runId, issueId } = await seedQueuedIssueRunFixture();
    const bearerSecret = "live-bearer-token-value";
    const apiKeySecret = "sk-testsuccessfulhandoffsecret";
    const redactedDetectedSummary = redactDetectedSuccessfulRunProgressSummaryForBoard(
      `Next action noted: Authorization: Bearer ${bearerSecret} OPENAI_API_KEY=${apiKeySecret}`,
      { enabled: false },
    );
    expect(redactedDetectedSummary).toContain("***REDACTED***");
    expect(redactedDetectedSummary).not.toContain(bearerSecret);
    expect(redactedDetectedSummary).not.toContain(apiKeySecret);

    mockAdapterExecute.mockResolvedValueOnce({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "Made progress but left the issue open.",
      resultJson: {
        message: `Next action: Authorization: Bearer ${bearerSecret} OPENAI_API_KEY=${apiKeySecret}`,
      },
      provider: "test",
      model: "test-model",
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    await heartbeat.resumeQueuedRuns();
    await waitForRunToSettle(heartbeat, runId, 5_000);

    const handoffWakeups = await waitForValue(async () => {
      const rows = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.agentId, agentId));
      const matches = rows.filter((wakeup) => wakeup.reason === "finish_successful_run_handoff");
      return matches.length > 0 ? matches : null;
    }, 120_000);
    await waitForHeartbeatIdle(db, 5_000);

    expect(handoffWakeups).toHaveLength(1);
    const wakeupPayloadText = JSON.stringify(handoffWakeups[0]?.payload ?? {});
    expect(wakeupPayloadText).not.toContain(bearerSecret);
    expect(wakeupPayloadText).not.toContain(apiKeySecret);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    const handoffComment = comments.find((comment) => comment.body === SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_BODY);
    expect(handoffComment).toBeTruthy();
    expect(handoffComment?.body).not.toContain(bearerSecret);
    expect(handoffComment?.body).not.toContain(apiKeySecret);
    expect(JSON.stringify(handoffComment?.metadata ?? {})).not.toContain(bearerSecret);
    expect(JSON.stringify(handoffComment?.metadata ?? {})).not.toContain(apiKeySecret);

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId));
    const handoffActivity = activity.find((event) => event.action === "issue.successful_run_handoff_required");
    expect(handoffActivity).toBeTruthy();
    const activityDetailsText = JSON.stringify(handoffActivity?.details ?? {});
    expect(activityDetailsText).not.toContain(bearerSecret);
    expect(activityDetailsText).not.toContain(apiKeySecret);
  });

  it("escalates an exhausted failed successful-run handoff without using generic continuation recovery first", async () => {
    const { companyId, agentId, runId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      runErrorCode: "adapter_failed",
      runError: "Authorization: Bearer sk-test-successful-handoff-secret",
    });
    const sourceRunId = randomUUID();
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "finish_successful_run_handoff",
          sourceRunId,
          resumeFromRunId: sourceRunId,
          handoffRequired: true,
          handoffReason: "successful_run_missing_state",
          missingDisposition: "clear_next_step",
          handoffAttempt: 1,
          maxHandoffAttempts: 1,
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.successfulRunHandoffEscalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const recoveryAction = await expectSourceScopedStrandedRecoveryAction({
      companyId,
      agentId,
      issueId,
      runId,
      previousStatus: "in_progress",
      retryReason: null,
      cause: SUCCESSFUL_RUN_MISSING_STATE_REASON,
      kind: "missing_disposition",
    });
    expect(recoveryAction.evidence).toMatchObject({
      sourceRunId,
      missingDisposition: "clear_next_step",
      latestRunStatus: "failed",
      latestRunErrorCode: "adapter_failed",
      recoveryCause: SUCCESSFUL_RUN_MISSING_STATE_REASON,
    });
    expect(JSON.stringify(recoveryAction.evidence)).not.toContain("sk-test-successful-handoff-secret");

    const sourceIssue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(sourceIssue?.status).toBe("blocked");
    await expect(sourceBlockerIssueIds(companyId, issueId)).resolves.toEqual([]);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments[0]?.body).toBe(SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_NOTICE_BODY);
    expect(comments[0]?.authorType).toBe("system");
    expect(comments[0]?.presentation).toMatchObject({
      kind: "system_notice",
      tone: "danger",
      detailsDefaultOpen: false,
    });
    expect(comments[0]?.metadata).toMatchObject({
      version: 1,
      sections: expect.arrayContaining([
        expect.objectContaining({
          title: "Recovery owner",
          rows: expect.arrayContaining([
            expect.objectContaining({ type: "key_value", label: "Recovery action", value: recoveryAction.id }),
            expect.objectContaining({ type: "agent_link", label: "Recovery owner", name: "CodexCoder" }),
          ]),
        }),
        expect.objectContaining({
          title: "Run evidence",
          rows: expect.arrayContaining([
            expect.objectContaining({ type: "key_value", label: "Normalized cause", value: SUCCESSFUL_RUN_MISSING_STATE_REASON }),
            expect.objectContaining({ type: "key_value", label: "Missing disposition", value: "clear_next_step" }),
          ]),
        }),
      ]),
    });
    expect(comments[0]?.body).not.toContain("sk-test-successful-handoff-secret");
    expect(JSON.stringify(comments[0]?.metadata ?? {})).not.toContain("sk-test-successful-handoff-secret");

    const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
    expect(activity.some((event) => event.action === "issue.successful_run_handoff_escalated")).toBe(true);
  });

  // BLO-31913: the same exhausted handoff, but on an issue checkout-restore has
  // already put back to `todo`. That restore is what makes this a distinct case
  // rather than a duplicate of the test above -- it clears `checkoutRunId` and
  // `executionRunId` and moves the issue out of the `in_progress` arm where the
  // escalation lives, so before the fix the `todo` arm's bare `succeeded` skip
  // swallowed it and nothing ever re-evaluated the issue again. Measured
  // instance: BLO-31052, `todo` since 09-01 carrying a required handoff and no
  // recovery action. Note this arm reaches only issues with NO existing
  // recovery action -- an already-`escalated` one is reused per BLO-30743, so
  // BLO-30577 stays skipped by design.
  it("escalates an exhausted successful-run handoff after checkout-restore returns the issue to todo", async () => {
    const { companyId, agentId, runId, issueId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "succeeded",
    });
    const sourceRunId = randomUUID();
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "finish_successful_run_handoff",
          sourceRunId,
          resumeFromRunId: sourceRunId,
          handoffRequired: true,
          handoffReason: "successful_run_missing_state",
          missingDisposition: "clear_next_step",
          handoffAttempt: 1,
          maxHandoffAttempts: 1,
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.successfulRunHandoffEscalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const recoveryAction = await expectSourceScopedStrandedRecoveryAction({
      companyId,
      agentId,
      issueId,
      runId,
      previousStatus: "todo",
      retryReason: null,
      cause: SUCCESSFUL_RUN_MISSING_STATE_REASON,
      kind: "missing_disposition",
    });
    expect(recoveryAction.evidence).toMatchObject({
      sourceRunId,
      missingDisposition: "clear_next_step",
      latestRunStatus: "succeeded",
      recoveryCause: SUCCESSFUL_RUN_MISSING_STATE_REASON,
    });

    // Assert the disposition the issue ACTUALLY lands in, as the sibling
    // `in_progress` test does. An earlier revision asserted only
    // `recoveryAction.wakePolicy` here, which is a column on the recovery-action
    // row rather than on the issue -- so it passed whatever status the issue
    // ended up in, i.e. it did not test the one property its comment claimed.
    // `resolveStrandedEscalationStatus` picks `blocked` here because the routed
    // recovery owner is live; the owner assertion below is what makes that
    // `blocked` + no-blockers shape a wake path rather than the BLO-27553
    // permanent strand, so both halves are load-bearing together.
    const escalatedIssue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(escalatedIssue?.status).toBe("blocked");
    await expect(sourceBlockerIssueIds(companyId, issueId)).resolves.toEqual([]);
    expect(recoveryAction.wakePolicy).toMatchObject({ ownerAgentId: agentId });

    // Non-recurrence for this shape: `blocked` is outside
    // STRANDED_ASSIGNED_ISSUE_STATUSES, so the row leaves the sweep's status
    // filter and a second pass must neither re-escalate nor re-fire the
    // Slack-forwarded `needs_human_decision`. This pins the live-owner shape
    // only -- the ownerless/wake-exhausted shape stays `todo` and re-enters
    // this branch, bounded by `shouldReuseStrandedRecoveryAction` rather than
    // by the status filter (see the arm's comment in recovery/service.ts).
    const secondPass = await heartbeat.reconcileStrandedAssignedIssues();
    expect(secondPass.successfulRunHandoffEscalated).toBe(0);
    expect(secondPass.escalated).toBe(0);
    expect(secondPass.issueIds).toEqual([]);
  });

  // BLO-8050 gate on the BLO-31913 arm. The escalation test above and the
  // deliberate-park guard below both discriminate on the handoff EVIDENCE;
  // neither exercises the unblock gate, because both leave the run's
  // `createdAt` at the schema default (wall clock) so no seeded unblock can
  // ever precede it. That is why this needs its own test rather than a row on
  // the BLO-8050 table at the bottom of this file: every row there is a
  // `failed` run with an `errorCode`, and none reaches this branch, which
  // requires a `succeeded` run carrying handoff markers on `contextSnapshot`.
  //
  // The failure mode being pinned: handoff evidence lives on the run's
  // contextSnapshot and never expires, so an operator moving an escalated row
  // back to `todo` would otherwise be met with an immediate re-flip to
  // `blocked` on the very same pre-unblock run -- defeating the manual
  // recovery exactly as BLO-7521 did. Deleting the guard at
  // `recovery/service.ts` makes this test fail (successfulRunHandoffEscalated
  // 1, issue `blocked`) -- that branch-specific counter, not `escalated`, is
  // the one this arm increments; see the note at the assertions below.
  // Without it the guard is unpinned and the suite stays green.
  it("BLO-8050: skips the exhausted-handoff todo escalation when the run predates a manual unblock", async () => {
    const { companyId, issueId, runId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "succeeded",
    });
    const sourceRunId = randomUUID();
    // Pin createdAt alongside the handoff markers: the fixture relies on the
    // schema's defaultNow(), which would sort AFTER any unblock we seed here
    // and silently make the gate untestable rather than failing loudly.
    const handoffRunCreatedAt = new Date("2026-03-19T00:00:00.000Z");
    await db
      .update(heartbeatRuns)
      .set({
        createdAt: handoffRunCreatedAt,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "finish_successful_run_handoff",
          sourceRunId,
          resumeFromRunId: sourceRunId,
          handoffRequired: true,
          handoffReason: "successful_run_missing_state",
          missingDisposition: "clear_next_step",
          handoffAttempt: 1,
          maxHandoffAttempts: 1,
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    // Operator unblock recorded strictly AFTER the handoff run. The PATCH route
    // writes `successful_run_handoff_resolved` alongside the `issue.updated` for a
    // user status change, so seed both: BLO-53712's resolved-since guard must not
    // swallow this requeue (deleting the ordering makes continuationRequeued 0).
    await db.insert(activityLog).values([
      {
        id: randomUUID(),
        companyId,
        actorType: "user",
        actorId: "operator",
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        details: { _previous: { status: "blocked" }, status: "todo" },
        createdAt: new Date("2026-03-19T01:00:00.000Z"),
      },
      {
        id: randomUUID(),
        companyId,
        actorType: "user",
        actorId: "operator",
        action: "issue.successful_run_handoff_resolved",
        entityType: "issue",
        entityId: issueId,
        details: { sourceRunId, correctiveRunId: runId, resolvedByStatus: "todo" },
        createdAt: new Date("2026-03-19T01:00:00.000Z"),
      },
    ]);
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    // Assert the branch-specific counter, not `escalated`: this arm increments
    // `successfulRunHandoffEscalated`, so a test asserting only `escalated`
    // would pass whether or not the guard fired.
    expect(result.successfulRunHandoffEscalated).toBe(0);
    expect(result.escalated).toBe(0);
    // BLO-48133: the gate requeues instead of bare-skipping, so the row gets one
    // fresh wake whose run postdates the unblock.
    expect(result.continuationRequeued).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const sourceIssue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(sourceIssue?.status).toBe("todo");
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId)))
      .toHaveLength(0);
  });

  // BLO-53712: the corrective run itself parked the row (`todo`) and the PATCH
  // route recorded `issue.successful_run_handoff_resolved` -- but that run's
  // contextSnapshot still carries `handoffAttempt: 1 / max 1`, so the arm above
  // read it as exhausted and escalated a disposition that already existed
  // (BLO-53258/53260/53261/53270/53399). Order reproduced: run, required
  // (heartbeat logs it after enqueueing the run), resolved, then the reconcile tick. Deleting the
  // `successfulRunHandoffResolvedSince` guard makes this escalate (1, `blocked`).
  it("BLO-53712: does not escalate a todo handoff the corrective run already resolved", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "succeeded",
    });
    const sourceRunId = randomUUID();
    const runCreatedAt = new Date("2026-11-06T00:50:00.000Z");
    await db
      .update(heartbeatRuns)
      .set({
        createdAt: runCreatedAt,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "finish_successful_run_handoff",
          sourceRunId,
          resumeFromRunId: sourceRunId,
          handoffRequired: true,
          handoffReason: "successful_run_missing_state",
          missingDisposition: "clear_next_step",
          handoffAttempt: 1,
          maxHandoffAttempts: 1,
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    await db.insert(activityLog).values([
      {
        id: randomUUID(),
        companyId,
        actorType: "system",
        actorId: "heartbeat",
        action: "issue.successful_run_handoff_required",
        entityType: "issue",
        entityId: issueId,
        details: { sourceRunId, correctiveRunId: runId },
        createdAt: new Date("2026-11-06T00:50:01.000Z"),
      },
      {
        id: randomUUID(),
        companyId,
        actorType: "agent",
        actorId: agentId,
        agentId,
        runId,
        action: "issue.successful_run_handoff_resolved",
        entityType: "issue",
        entityId: issueId,
        details: { sourceRunId, correctiveRunId: runId, resolvedByStatus: "todo" },
        createdAt: new Date("2026-11-06T00:53:52.000Z"),
      },
    ]);
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.successfulRunHandoffEscalated).toBe(0);
    expect(result.escalated).toBe(0);
    const sourceIssue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(sourceIssue?.status).toBe("todo");
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId)))
      .toHaveLength(0);
  });

  // BLO-31913 regression guard, and the more important half of the pair: a
  // succeeded run on a `todo` issue is normally a DELIBERATE park -- the run
  // chose `todo` and recorded why, which is the disposition this fleet's own
  // guidance prescribes for a human-gated issue. Re-dispatching those would
  // turn every parked issue into a hot loop. The discriminator is the handoff
  // evidence, never the status, so with no handoff markers on the run this
  // must skip byte-for-byte as it did before the fix.
  it("leaves a deliberately parked todo issue untouched when its succeeded run recorded a disposition", async () => {
    const { issueId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "succeeded",
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.successfulRunHandoffEscalated).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.assignmentDispatched).toBe(0);
    expect(result.issueIds).toEqual([]);

    const sourceIssue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(sourceIssue?.status).toBe("todo");
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId)))
      .toHaveLength(0);
  });

  it("escalates an exhausted successful handoff run that still leaves no disposition", async () => {
    const { companyId, agentId, runId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      livenessState: "advanced",
    });
    const sourceRunId = randomUUID();
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "finish_successful_run_handoff",
          sourceRunId,
          resumeFromRunId: sourceRunId,
          handoffRequired: true,
          handoffReason: "successful_run_missing_state",
          missingDisposition: "clear_next_step",
          handoffAttempt: 1,
          maxHandoffAttempts: 1,
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.continuationRequeued).toBe(0);
    expect(result.successfulContinuationObserved).toBe(0);
    expect(result.successfulRunHandoffEscalated).toBe(1);

    const recoveryAction = await expectSourceScopedStrandedRecoveryAction({
      companyId,
      agentId,
      issueId,
      runId,
      previousStatus: "in_progress",
      retryReason: null,
      cause: SUCCESSFUL_RUN_MISSING_STATE_REASON,
      kind: "missing_disposition",
    });
    expect(recoveryAction.evidence).toMatchObject({
      sourceRunId,
      latestRunStatus: "succeeded",
      missingDisposition: "clear_next_step",
    });
  });

  it("converts a continuation parked for review into a dependency wait on its open sub-tasks", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_continuation_waiting_on_review",
      runError: "Continuation parked: issue is waiting on review/approval",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const openChildTodoId = randomUUID();
    const openChildInProgressId = randomUUID();
    const doneChildId = randomUUID();

    await db.insert(issues).values([
      {
        id: openChildTodoId,
        companyId,
        parentId: issueId,
        title: "Sub-task still to do",
        status: "todo",
        priority: "medium",
        issueNumber: 10,
        identifier: `${issuePrefix}-10`,
      },
      {
        id: openChildInProgressId,
        companyId,
        parentId: issueId,
        title: "Sub-task in progress",
        status: "in_progress",
        priority: "medium",
        issueNumber: 11,
        identifier: `${issuePrefix}-11`,
      },
      {
        id: doneChildId,
        companyId,
        parentId: issueId,
        title: "Sub-task already finished",
        status: "done",
        priority: "medium",
        issueNumber: 12,
        identifier: `${issuePrefix}-12`,
      },
    ]);

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.waitingOnReviewResolved).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const umbrella = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(umbrella?.status).toBe("blocked");
    // Original assignee is preserved — no reassignment to a recovery owner.
    expect(umbrella?.assigneeAgentId).toBe(agentId);

    // Only the open children become first-class blockers; the done child is excluded.
    const blockers = await sourceBlockerIssueIds(companyId, issueId);
    expect(blockers.sort()).toEqual([openChildTodoId, openChildInProgressId].sort());

    // No stranded-recovery action/issue is opened for a deliberate wait.
    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.authorType).toBe("system");
    expect(comments[0]?.body).toContain("This task is waiting on");
    expect(comments[0]?.body).toContain("continue automatically");
    expect(comments[0]?.body).toContain(`${issuePrefix}-10`);
    expect(comments[0]?.body).toContain(`${issuePrefix}-11`);
    expect(comments[0]?.body).not.toContain(`${issuePrefix}-12`);
    // Plain language — the raw machine error code never leaks into the thread.
    expect(comments[0]?.body).not.toContain("issue_continuation_waiting_on_review");

    const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
    expect(
      activity.some(
        (event) =>
          event.action === "issue.updated" &&
          (event.details as { source?: string } | null)?.source ===
            "recovery.reconcile_continuation_waiting_on_review",
      ),
    ).toBe(true);
  });

  // BLO-19124: `issue_dependencies_blocked` is the dispatcher declining to run an
  // issue whose blockers are still open — a wait, not a failure. It shares
  // NON_RETRYABLE_CONTINUATION_ERROR_CODES with genuine failures, which made every
  // correctly-sequenced DAG node escalate as a strand (158 of 161 active recovery
  // actions on one inbox). These two cases are deliberately disjoint: the guard must
  // key on live blockers, not on the error code, so suppressing the code wholesale
  // fails the second test and escalating it wholesale fails the first.
  it("does not escalate a dependency-blocked continuation while a blocker is still open", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
      runError:
        "Cancelled because issue dependencies are still blocked; Paperclip will wake the assignee when blockers resolve",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const openBlockerId = randomUUID();

    await db.insert(issues).values({
      id: openBlockerId,
      companyId,
      title: "Upstream work that genuinely is not done yet",
      status: "in_progress",
      priority: "medium",
      issueNumber: 20,
      identifier: `${issuePrefix}-20`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: openBlockerId,
      relatedIssueId: issueId,
      type: "blocks",
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.dependencyWaitSkipped).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([]);

    // The issue is left exactly as the dispatcher left it: still owned by its real
    // assignee, not re-`blocked`, and not handed to a recovery owner. Reassignment is
    // the specific harm — the dependency wake fires at `assigneeAgentId`, so moving
    // ownership would send it to an agent that no longer owns the work.
    const source = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(source?.status).toBe("in_progress");
    expect(source?.assigneeAgentId).toBe(agentId);

    // No recovery action, no recovery issue, no comment.
    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);

    const recoveryActions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
    expect(recoveryActions).toHaveLength(0);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  });

  it("does not escalate a dependency-blocked continuation while a fresh blockers-resolved wake can still land", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
      runError:
        "Cancelled because issue dependencies are still blocked; Paperclip will wake the assignee when blockers resolve",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const freshDoneBlockerId = randomUUID();

    await db.insert(issues).values({
      id: freshDoneBlockerId,
      companyId,
      title: "Upstream work that just finished",
      status: "done",
      priority: "medium",
      issueNumber: 21,
      identifier: `${issuePrefix}-21`,
      completedAt: new Date(),
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: freshDoneBlockerId,
      relatedIssueId: issueId,
      type: "blocks",
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.dependencyWaitSkipped).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([]);

    const source = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(source?.status).toBe("in_progress");
    expect(source?.assigneeAgentId).toBe(agentId);

    const recoveryActions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
    expect(recoveryActions).toHaveLength(0);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  });

  it("does not escalate a dependency-blocked continuation when finalization started before grace but completed recently", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
      runError:
        "Cancelled because issue dependencies are still blocked; Paperclip will wake the assignee when blockers resolve",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const doneBlockerId = randomUUID();
    const finalizationStartedAt = new Date(Date.now() - 10 * 60 * 1000);
    const finalizationFinishedAt = new Date(Date.now() - 1_000);

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Dependency finalize project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Dependency finalize workspace",
      sourceType: "git_worktree",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Dependency finalize execution workspace",
      providerType: "git_worktree",
    });
    await db.insert(issues).values({
      id: doneBlockerId,
      companyId,
      projectId,
      title: "Upstream work that finalized after completion",
      status: "done",
      priority: "medium",
      issueNumber: 22,
      identifier: `${issuePrefix}-22`,
      completedAt: new Date(Date.now() - 10 * 60 * 1000),
      executionWorkspaceId,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: doneBlockerId,
      relatedIssueId: issueId,
      type: "blocks",
    });
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      issueId: doneBlockerId,
      phase: "workspace_finalize",
      status: "succeeded",
      startedAt: finalizationStartedAt,
      finishedAt: finalizationFinishedAt,
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.dependencyWaitSkipped).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([]);

    const source = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(source?.status).toBe("in_progress");
    expect(source?.assigneeAgentId).toBe(agentId);

    const recoveryActions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
    expect(recoveryActions).toHaveLength(0);
  });

  it("does not escalate a dependency-blocked continuation on the first recovery pass at the sweep threshold", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
      runError:
        "Cancelled because issue dependencies are still blocked; Paperclip will wake the assignee when blockers resolve",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const thresholdDoneBlockerId = randomUUID();

    await db.insert(issues).values({
      id: thresholdDoneBlockerId,
      companyId,
      title: "Upstream work at sweep threshold",
      status: "done",
      priority: "medium",
      issueNumber: 23,
      identifier: `${issuePrefix}-23`,
      completedAt: new Date(Date.now() - 5 * 60 * 1000),
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: thresholdDoneBlockerId,
      relatedIssueId: issueId,
      type: "blocks",
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.dependencyWaitSkipped).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([]);

    const source = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(source?.status).toBe("in_progress");
    expect(source?.assigneeAgentId).toBe(agentId);
  });

  it("does not escalate a dependency-blocked continuation while an exact dependency wake is still queued", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
      runError:
        "Cancelled because issue dependencies are still blocked; Paperclip will wake the assignee when blockers resolve",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const doneBlockerId = randomUUID();

    await db.insert(issues).values({
      id: doneBlockerId,
      companyId,
      title: "Upstream work with emitted dependency wake",
      status: "done",
      priority: "medium",
      issueNumber: 24,
      identifier: `${issuePrefix}-24`,
      completedAt: new Date(Date.now() - 10 * 60 * 1000),
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: doneBlockerId,
      relatedIssueId: issueId,
      type: "blocks",
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: {
        issueId,
        resolvedBlockerIssueId: doneBlockerId,
        blockerIssueIds: [doneBlockerId],
      },
      status: "queued",
      idempotencyKey: `issue_blockers_resolved:${issueId}:${doneBlockerId}`,
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.dependencyWaitSkipped).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([]);

    const recoveryActions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
    expect(recoveryActions).toHaveLength(0);
  });

  it("does not escalate a dependency-blocked continuation after its historical blockers-resolved wake completed without progress, but keeps it countable (BLO-27463)", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
      runError:
        "Cancelled because issue dependencies are still blocked; Paperclip will wake the assignee when blockers resolve",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const doneBlockerId = randomUUID();

    await db.insert(issues).values({
      id: doneBlockerId,
      companyId,
      title: "Upstream work whose wake did not restore a continuation",
      status: "done",
      priority: "medium",
      issueNumber: 25,
      identifier: `${issuePrefix}-25`,
      completedAt: new Date(Date.now() - 10 * 60 * 1000),
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: doneBlockerId,
      relatedIssueId: issueId,
      type: "blocks",
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: {
        issueId,
        resolvedBlockerIssueId: doneBlockerId,
        blockerIssueIds: [doneBlockerId],
      },
      status: "completed",
      finishedAt: new Date(Date.now() - 10 * 60 * 1000),
      idempotencyKey: `issue_blockers_resolved:${issueId}:${doneBlockerId}`,
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.dependencyWaitSkipped).toBe(0);
    // BLO-27463: a dependency-wait terminal run is never a stranded execution path, so
    // it must not open a recovery action or move ownership. It stays countable through
    // the suppression counter instead of through an escalation nobody can action.
    expect(result.dependencyWaitEscalationSuppressed).toBe(1);
    expect(result.escalated).toBe(0);
    // `issueIds` is what callers read to decide what the sweep acted on, so a
    // suppressed issue must not appear in it.
    expect(result.issueIds).not.toContain(issueId);

    const recoveryActions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
    expect(recoveryActions).toHaveLength(0);

    // AC#1: ownership does not move and the issue is left where the scheduler can
    // still pick it up, rather than parked in `blocked` with an empty blocker set.
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after.assigneeAgentId).toBe(agentId);
    expect(after.status).toBe("in_progress");
  });

  it("decides the dependency-wait suppression without opening a transaction (PEN-3636)", async () => {
    // The counters above prove the gate still *classifies* correctly. This proves
    // the thing PEN-3636 is actually about: that reaching the verdict costs no
    // transaction, and therefore no `lockIssueOwnership`, no company-global
    // `lockIssueParentMutationCompany`, and no `SELECT … FOR UPDATE`.
    //
    // Why that is worth a dedicated test rather than trusting the diff: the gate
    // is decided purely from caller-supplied `input`, so it reads identically
    // whether it sits before or after `db.transaction`. Nothing in the counter
    // assertions can tell those two placements apart — this assertion is the only
    // one that regresses if the gate ever drifts back inside the transaction.
    //
    // The production measurement that motivated the hoist is on PEN-3636; as with
    // the gate comment in `service.ts`, it is not restated here, because it dates
    // a single pass and will not be re-verified against this test.
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
      runError:
        "Cancelled because issue dependencies are still blocked; Paperclip will wake the assignee when blockers resolve",
    });

    let transactionCalls = 0;
    const countingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (...args: Parameters<typeof target.transaction>) => {
            transactionCalls += 1;
            return target.transaction(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as typeof db;

    const countingHeartbeat = heartbeatService(countingDb, {
      penstockAvailabilityGate: allowPenstockGate,
    });
    heartbeatServices.add(countingHeartbeat);

    const result = await countingHeartbeat.reconcileStrandedAssignedIssues();

    // Positive control: the candidate really did reach the gate and get suppressed.
    // Without this a zero transaction count would be satisfied just as well by a
    // sweep that never saw the issue at all, which is the opposite of the claim.
    expect(result.dependencyWaitEscalationSuppressed).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).not.toContain(issueId);

    // Deliberately sweep-global: this counts `db.transaction` across the whole
    // `reconcileStrandedAssignedIssues` pass, not just this candidate's escalation.
    // If you are adding legitimate transactional work elsewhere in the sweep, this
    // will go red on your change without the hoisted gate having regressed — widen
    // the fixture rather than reading it as a PEN-3636 regression.
    expect(transactionCalls).toBe(0);

    // And the suppression is still inert on the row itself.
    const recoveryActions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
    expect(recoveryActions).toHaveLength(0);
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after.assigneeAgentId).toBe(agentId);
    expect(after.status).toBe("in_progress");
  });

  it("keeps a dependency-blocked continuation with nothing blocking it visible without escalating it (BLO-27463)", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
      runError:
        "Cancelled because issue dependencies are still blocked; Paperclip will wake the assignee when blockers resolve",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const doneBlockerId = randomUUID();

    // A blocker that has since completed: readiness is restored, so the issue reports
    // "dependency-blocked" with nothing blocking it. That is a genuine defect and must
    // stay visible — but escalation is the wrong way to surface it. Measured against the
    // CEO inbox 2026-08-18, all 24 escalations opened this way since the readiness guards
    // landed came to rest `blocked` with an empty blocker set (undispatchable per
    // BLO-21523), 23/24 reassigned up the org chain, all at attemptCount 0. Visibility now
    // comes from the suppression counter, which does not strand the issue.
    await db.insert(issues).values({
      id: doneBlockerId,
      companyId,
      title: "Upstream work that already finished",
      status: "done",
      priority: "medium",
      issueNumber: 21,
      identifier: `${issuePrefix}-21`,
      completedAt: new Date(Date.now() - 10 * 60 * 1000),
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: doneBlockerId,
      relatedIssueId: issueId,
      type: "blocks",
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.dependencyWaitSkipped).toBe(0);
    expect(result.dependencyWaitEscalationSuppressed).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).not.toContain(issueId);

    // The issue must remain dispatchable: escalation is what used to park it in
    // `blocked` with no blockers, which no scheduler pass can ever pick up again.
    // Asserted as the exact expected status — `not.toBe("blocked")` also passes for
    // `cancelled`/`done`, which are not dispatchable either.
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after.status).toBe("in_progress");
    expect(after.assigneeAgentId).toBe(agentId);
    const suppressedActions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
    expect(suppressedActions).toHaveLength(0);
  });

  // Regression for the leak measured on the CEO inbox 2026-08-18. Provider rate-limit /
  // quota parks are finalized carrying errorCode `issue_dependencies_blocked` (their own
  // failureSummary reads "surfaced as `issue_dependencies_blocked`"), on issues that never
  // had a blocker at all. Both readiness guards therefore passed — the issue is genuinely
  // dependency-ready — and 14 of the 24 post-guard escalations came through this shape.
  // BLO-19889 AC#2 classes provider-capacity terminations as infra-class and equally
  // non-escalating, so refusing on the error code has to cover this case too.
  it("does not escalate a provider-capacity park carrying the dependency-blocked error code (BLO-27463)", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "cancelled",
      retryReason: "assignment_recovery",
      runErrorCode: "issue_dependencies_blocked",
      runError:
        "Latest retry failure: provider rate-limit/quota window — the provider advertised " +
        "availability no earlier than 2026-08-13T01:17:00.262Z (surfaced as `issue_dependencies_blocked`).",
    });

    // Deliberately no issueRelations row: nothing has ever blocked this issue.
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.dependencyWaitEscalationSuppressed).toBe(1);
    expect(result.escalated).toBe(0);

    // AC#1/AC#2: no recovery action opened, no org-chain reassignment, and the issue is
    // left dispatchable rather than parked in `blocked` with an empty blocker set.
    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
    expect(actions).toHaveLength(0);

    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after.assigneeAgentId).toBe(agentId);
    expect(after.status).toBe("todo");
  });

  // BLO-32668: this gate used to emit one INFO line per suppressed issue — 2,758 lines in
  // 10 min at the measured population (515 distinct issues per ~43 s pass) — and to read
  // readiness for the label *inside* its own transaction, under the per-issue advisory
  // lock. Both are gone; the classification the line carried survives as a three-way
  // partition of `dependencyWaitEscalationSuppressed` on the sweep result.
  //
  // The two tests below assert ATTRIBUTION, not just the total, because the total cannot
  // catch the regression that matters. The gate now classifies from readiness its CALLER
  // threads in (`dependencyWaitReadiness`), so if a refactor drops that argument on either
  // lane, every suppression falls to the `...Unclassified` arm — the partition still sums,
  // `dependencyWaitEscalationSuppressed` still reads 1 and keeps passing in all four places
  // it is already asserted above, and the BLO-27463 defect signal silently reads zero
  // forever with nothing red. An attribution assertion is the only thing that fails.
  it("attributes a todo-lane dependency-wait suppression to the resolved-blocker arm (BLO-32668)", async () => {
    const { companyId, issueId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "cancelled",
      retryReason: "assignment_recovery",
      runErrorCode: "issue_dependencies_blocked",
      runError:
        "Latest retry failure: provider rate-limit/quota window — the provider advertised " +
        "availability no earlier than 2026-08-13T01:17:00.262Z (surfaced as `issue_dependencies_blocked`).",
    });

    // No issueRelations row: nothing has ever blocked this issue, so readiness is restored
    // and this is the defect shape — "dependency-blocked" with nothing blocking it.
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.dependencyWaitEscalationSuppressed).toBe(1);
    // The signal worth acting on, and the one the removed per-issue line used to carry.
    expect(result.dependencyWaitEscalationSuppressedDependencyReady).toBe(1);
    expect(result.dependencyWaitEscalationSuppressedStillBlocked).toBe(0);
    // Non-zero here would mean the `todo` lane stopped threading its pre-lock readiness.
    expect(result.dependencyWaitEscalationSuppressedUnclassified).toBe(0);
    // The partition invariant the derived still-blocked arm depends on.
    expect(
      result.dependencyWaitEscalationSuppressedDependencyReady +
        result.dependencyWaitEscalationSuppressedStillBlocked +
        result.dependencyWaitEscalationSuppressedUnclassified,
    ).toBe(result.dependencyWaitEscalationSuppressed);
    expect(result.escalated).toBe(0);

    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
    expect(actions).toHaveLength(0);
  });

  it("attributes an in_progress-lane dependency-wait suppression to the resolved-blocker arm (BLO-32668)", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
      runError:
        "Cancelled because issue dependencies are still blocked; Paperclip will wake the assignee when blockers resolve",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const doneBlockerId = randomUUID();

    // A blocker that has since completed: the sweep's own preflight reads readiness as
    // restored, so this row falls through `dependencyWaitSkipped` to the gate. The gate
    // must classify it from that preflight read rather than repeating the query under the
    // per-issue advisory lock — which is what makes this the lane where the threading is
    // load-bearing.
    await db.insert(issues).values({
      id: doneBlockerId,
      companyId,
      title: "Upstream work that already finished",
      status: "done",
      priority: "medium",
      issueNumber: 26,
      identifier: `${issuePrefix}-26`,
      completedAt: new Date(Date.now() - 10 * 60 * 1000),
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: doneBlockerId,
      relatedIssueId: issueId,
      type: "blocks",
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.dependencyWaitSkipped).toBe(0);
    expect(result.dependencyWaitEscalationSuppressed).toBe(1);
    expect(result.dependencyWaitEscalationSuppressedDependencyReady).toBe(1);
    expect(result.dependencyWaitEscalationSuppressedStillBlocked).toBe(0);
    expect(result.dependencyWaitEscalationSuppressedUnclassified).toBe(0);
    expect(
      result.dependencyWaitEscalationSuppressedDependencyReady +
        result.dependencyWaitEscalationSuppressedStillBlocked +
        result.dependencyWaitEscalationSuppressedUnclassified,
    ).toBe(result.dependencyWaitEscalationSuppressed);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).not.toContain(issueId);

    // Suppression must still leave the issue dispatchable and unmoved.
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after.status).toBe("in_progress");
    expect(after.assigneeAgentId).toBe(agentId);
  });

  // A sweep that suppresses nothing must report an all-zero partition, so a stale non-zero
  // sub-tally can never leak across passes. The three counters backing these fields are
  // closure-scoped and shared by every sweep on this service instance — they are reported
  // as a snapshot/diff per pass, and this pins that the diff, not the running total, is
  // what lands on the result.
  it("reports an all-zero dependency-wait partition on a sweep that suppresses nothing (BLO-32668)", async () => {
    await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      runErrorCode: "job_failed",
      runError: "External lifecycle Job failed: BackoffLimitExceeded",
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.dependencyWaitEscalationSuppressed).toBe(0);
    expect(result.dependencyWaitEscalationSuppressedDependencyReady).toBe(0);
    expect(result.dependencyWaitEscalationSuppressedStillBlocked).toBe(0);
    expect(result.dependencyWaitEscalationSuppressedUnclassified).toBe(0);
  });

  // Boundary for the gate above. `issue_dependencies_blocked` is a member of
  // NON_RETRYABLE_CONTINUATION_ERROR_CODES, so an `in_review` participant run carrying it
  // used to reach the review-participant escalation — reachable in production through the
  // provider-capacity mislabelling, since `claimQueuedRun`'s dependency gate cancels *any*
  // queued run for the issue, participant wakes included.
  //
  // It no longer reaches it. BLO-19123's F2 (`3830d7bc`) added an earlier arm keyed on
  // `errorCode === "issue_dependencies_blocked" && (status === "in_review" ||
  // !agentInvokable)` that `continue`s before the participant block, so *no* `in_review`
  // dependency-blocked strand reaches either the participant escalation or the gate above.
  // This test asserts that observed behaviour rather than the escalation it replaced.
  //
  // Note the residual hazard, which is 3830d7bc's and not this gate's: that arm only
  // enqueues a blockers-resolved wake when a blocker row actually exists. With zero
  // blockers — the measured 24/24 shape — it enqueues nothing and returns the issue
  // unchanged, so a review-stage strand is left with no recovery path and no wake. That is
  // the hazard the prior revision of this test was written to prevent; it is now live
  // upstream of this file. Filed rather than silently absorbed here.
  it("does not escalate an in_review participant run carrying the dependency-blocked error code (BLO-27463)", async () => {
    const { companyId, agentId, issueId, runId, wakeupRequestId, stageId } =
      await seedInReviewParticipantRunFixture();
    const sourceAssigneeAgentId = randomUUID();
    const finishedAt = new Date("2026-03-19T00:05:00.000Z");

    await db.insert(agents).values({
      id: sourceAssigneeAgentId,
      companyId,
      name: "CodexImplementor",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.update(issues).set({
      assigneeAgentId: sourceAssigneeAgentId,
      executionRunId: null,
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId, userId: null },
        returnAssignee: { type: "agent", agentId: sourceAssigneeAgentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, issueId));
    // Deliberately no issueRelations row: readiness is true and the blocker set is empty,
    // which is exactly the shape the transactional gate suppresses for the assignee lane.
    await db.update(heartbeatRuns).set({
      status: "cancelled",
      startedAt: new Date("2026-03-19T00:00:00.000Z"),
      finishedAt,
      updatedAt: finishedAt,
      errorCode: "issue_dependencies_blocked",
      error:
        "Latest retry failure: provider rate-limit/quota window — the provider advertised " +
        "availability no earlier than 2026-08-13T01:17:00.262Z (surfaced as `issue_dependencies_blocked`).",
    }).where(eq(heartbeatRuns.id, runId));
    await db.update(agentWakeupRequests).set({
      status: "cancelled",
      claimedAt: new Date("2026-03-19T00:00:00.000Z"),
      finishedAt,
      updatedAt: finishedAt,
      error: "provider rate-limit/quota window (surfaced as `issue_dependencies_blocked`)",
    }).where(eq(agentWakeupRequests.id, wakeupRequestId));

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    // Neither escalated nor suppressed: it never reaches the gate, because 3830d7bc's arm
    // `continue`s first. Asserting both counters pins *which* mechanism handled it, so a
    // future change that moves the boundary fails here instead of silently re-routing.
    expect(result.escalated).toBe(0);
    expect(result.dependencyWaitEscalationSuppressed).toBe(0);

    // What the acceptance criteria actually require, however it is delivered: no
    // stranded_assigned_issue action, and no ownership transfer.
    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
    expect(actions).toHaveLength(0);

    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after.assigneeAgentId).toBe(sourceAssigneeAgentId);
  });

  // The other side of that boundary, and the reason the gate is keyed on
  // `recoveryOwnerAgentId` rather than on status. `previousStatus !== "in_review"` was a
  // proxy for "is this a review-participant escalation", and it is broader than that:
  // three assignee-lane sites forward `previousStatus: issue.status`, and `in_review` is a
  // member of STRANDED_ASSIGNED_ISSUE_STATUSES, so that proxy also exempted them.
  //
  // Post-`3830d7bc` the difference between the two predicates is not observable here —
  // its earlier arm takes every `in_review` dependency-blocked issue before the gate is
  // reached, so this shape is handled there (verified: this test fails identically under
  // either predicate). `recoveryOwnerAgentId == null` is kept because it states the
  // intended exclusion exactly instead of proxying it, and stays correct if that upstream
  // arm ever narrows. Only the five participant sites pass the field.
  //
  // The assertion is therefore on the acceptance criteria — no recovery action, no
  // ownership transfer — not on which counter moved.
  it("does not escalate an assignee-lane dependency-blocked continuation on an in_review issue (BLO-27463)", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      runErrorCode: "issue_dependencies_blocked",
      retryReason: "issue_continuation_needed",
      runError:
        "Latest retry failure: provider rate-limit/quota window — the provider advertised " +
        "availability no earlier than 2026-08-13T01:17:00.262Z (surfaced as `issue_dependencies_blocked`).",
    });
    const interactionId = randomUUID();
    const resolvedAt = new Date("2026-03-18T23:59:00.000Z");

    // `in_review` with the execution state left non-pending is what routes the issue into
    // the assignee lane instead of the participant block.
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      createdByAgentId: agentId,
      resolvedByUserId: "responsible-user",
      resolvedAt,
      updatedAt: resolvedAt,
      payload: { version: 1, prompt: "Approve the plan?" },
      result: { outcome: "accepted" },
    });
    await db.update(heartbeatRuns).set({
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_continuation_needed",
        retryReason: "issue_continuation_needed",
        mutation: "interaction",
        interactionId,
      },
    }).where(eq(heartbeatRuns.id, runId));

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(0);

    // Exact status, not `not.toBe("blocked")`: the claim is that the issue is left where
    // it was, still owned by its assignee, with no recovery action minted.
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after.status).toBe("in_review");
    expect(after.assigneeAgentId).toBe(agentId);

    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
    expect(actions).toHaveLength(0);
  });

  it.each(["added", "reopened"] as const)(
    "does not escalate a dependency-blocked continuation when a blocker is %s after readiness preflight",
    async (change) => {
      const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "cancelled",
        retryReason: "issue_continuation_needed",
        runErrorCode: "issue_dependencies_blocked",
        runError:
          "Cancelled because issue dependencies are still blocked; Paperclip will wake the assignee when blockers resolve",
      });
      const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
      const blockerIssueId = randomUUID();

      if (change === "reopened") {
        await db.insert(issues).values({
          id: blockerIssueId,
          companyId,
          title: "Previously completed dependency",
          status: "done",
          priority: "medium",
          issueNumber: 26,
          identifier: `${issuePrefix}-26`,
          completedAt: new Date(Date.now() - 10 * 60 * 1000),
        });
        await db.insert(issueRelations).values({
          companyId,
          issueId: blockerIssueId,
          relatedIssueId: issueId,
          type: "blocks",
        });
      }

      // PEN-3636: this blocker change used to be injected from inside a
      // `db.transaction` spy, on the stated reasoning that "the locked re-read,
      // rather than the stale preflight, decides whether recovery side effects
      // are allowed". That reasoning no longer describes the code, and had not
      // since BLO-32668 — which moved the readiness read out of the transaction,
      // leaving `input.dependencyWaitReadiness` (the stale preflight value) as
      // the only readiness this path consults. The injected blocker had no
      // consumer at all on this fixture: the one place blocker state is read,
      // `unresolvedBlockerHumanDecisionEscalationState`, sits *below* the
      // dependency-wait gate, which returns first for a candidate carrying
      // `issue_dependencies_blocked`. So the under-lock timing was decorative —
      // the test passed because the error-code gate refuses escalation, exactly
      // as it would with no blocker injected.
      //
      // PEN-3636 hoists that gate above the transaction, so there is no longer a
      // transaction to hang the injection on. Since the timing provably did not
      // matter, the mutation is applied before the sweep instead. Every
      // behavioural assertion below is unchanged — what is dropped is a hook
      // that could not influence them.
      if (change === "added") {
        await db.insert(issues).values({
          id: blockerIssueId,
          companyId,
          title: "Dependency added during escalation",
          status: "in_progress",
          priority: "medium",
          issueNumber: 26,
          identifier: `${issuePrefix}-26`,
        });
        await db.insert(issueRelations).values({
          companyId,
          issueId: blockerIssueId,
          relatedIssueId: issueId,
          type: "blocks",
        });
      } else {
        await db
          .update(issues)
          .set({ status: "in_progress", completedAt: null })
          .where(eq(issues.id, blockerIssueId));
      }

      heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
      const result = await heartbeat.reconcileStrandedAssignedIssues();

      expect(result.escalated).toBe(0);
      expect(result.issueIds).not.toContain(issueId);

      const source = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
      expect(source?.status).toBe("in_progress");
      expect(source?.assigneeAgentId).toBe(agentId);
      await expect(sourceBlockerIssueIds(companyId, issueId)).resolves.toEqual([blockerIssueId]);

      // Witness the injected mutation itself. `sourceBlockerIssueIds` reads only
      // `issueRelations`, so it proves the "added" arm (which inserts the relation)
      // but cannot see the "reopened" arm, whose relation already existed and whose
      // mutation is a status change. Asserting the blocker is open covers both arms:
      // "added" inserts it `in_progress`, "reopened" updates it back to `in_progress`.
      const blocker = await db
        .select()
        .from(issues)
        .where(eq(issues.id, blockerIssueId))
        .then((rows) => rows[0] ?? null);
      expect(blocker?.status).toBe("in_progress");
      expect(blocker?.completedAt).toBeNull();

      const recoveryActions = await db
        .select()
        .from(issueRecoveryActions)
        .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
      expect(recoveryActions).toHaveLength(0);
    },
  );

  it("parks a review-waiting continuation when an open child blocker would create a cycle", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_continuation_waiting_on_review",
      runError: "Continuation parked: issue is waiting on review/approval",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const openChildId = randomUUID();

    await db.insert(issues).values({
      id: openChildId,
      companyId,
      parentId: issueId,
      title: "Child already blocked by parent",
      status: "todo",
      priority: "medium",
      issueNumber: 10,
      identifier: `${issuePrefix}-10`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId,
      relatedIssueId: openChildId,
      type: "blocks",
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.waitingOnReviewResolved).toBe(0);
    expect(result.reviewWaitingParked).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const parked = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(parked?.status).toBe("in_review");
    expect(parked?.assigneeAgentId).toBe(agentId);

    await expect(sourceBlockerIssueIds(companyId, issueId)).resolves.toEqual([]);
    await expect(sourceBlockerIssueIds(companyId, openChildId)).resolves.toEqual([issueId]);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.authorType).toBe("system");
    expect(comments[0]?.body).toContain("review/approval");
    expect(comments[0]?.body).not.toContain(`${issuePrefix}-10`);
    expect(comments[0]?.body).not.toContain("issue_continuation_waiting_on_review");
  });

  it("parks a review-waiting continuation in_review when the blocker write races a concurrent cycle-forming relation", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_continuation_waiting_on_review",
      runError: "Continuation parked: issue is waiting on review/approval",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const openChildId = randomUUID();

    await db.insert(issues).values({
      id: openChildId,
      companyId,
      parentId: issueId,
      title: "Child not yet blocked by parent",
      status: "todo",
      priority: "medium",
      issueNumber: 10,
      identifier: `${issuePrefix}-10`,
    });
    // No reverse `blocks` relation is seeded, so the recovery reachability check
    // (findCycleFormingBlockerIssueIds) will not flag openChildId as cycle-forming - it
    // only sees a cycle at write time, simulating a relation update that lands between
    // the check and the write. Inject the error at the review-wait helper's actual
    // blocker-update boundary; mocking `db.transaction` would intercept the outer
    // recovery transaction introduced for ownership serialization instead of the
    // relation write that the helper catches.
    let cycleErrorThrown = false;
    const beforeContinuationReviewBlockerUpdateForTest = vi.fn(async () => {
      cycleErrorThrown = true;
      throw new Error("Blocking relations cannot contain cycles");
    });

    heartbeat = createHeartbeat({
      penstockAvailabilityGate: allowPenstockGate,
      skipQueuedRunDispatch: true,
      beforeContinuationReviewBlockerUpdateForTest,
    });
    let result: Awaited<ReturnType<typeof heartbeat.reconcileStrandedAssignedIssues>>;
    result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(cycleErrorThrown).toBe(true);
    expect(beforeContinuationReviewBlockerUpdateForTest).toHaveBeenCalledWith({
      issueId,
      blockedByIssueIds: [openChildId],
    });
    expect(result.waitingOnReviewResolved).toBe(0);
    expect(result.reviewWaitingParked).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const parked = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(parked?.status).toBe("in_review");
    expect(parked?.assigneeAgentId).toBe(agentId);

    await expect(sourceBlockerIssueIds(companyId, issueId)).resolves.toEqual([]);
  });

  it("converts a continuation parked for review into a dependency wait on its existing blockers", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_continuation_waiting_on_review",
      runError: "Continuation parked: issue is waiting on review/approval",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const openBlockerId = randomUUID();
    const doneBlockerId = randomUUID();

    await db.insert(issues).values([
      {
        id: openBlockerId,
        companyId,
        title: "Blocking issue still open",
        status: "in_progress",
        priority: "medium",
        issueNumber: 20,
        identifier: `${issuePrefix}-20`,
      },
      {
        id: doneBlockerId,
        companyId,
        title: "Blocking issue already finished",
        status: "done",
        priority: "medium",
        issueNumber: 21,
        identifier: `${issuePrefix}-21`,
      },
    ]);
    await db.insert(issueRelations).values([
      { companyId, issueId: openBlockerId, relatedIssueId: issueId, type: "blocks" },
      { companyId, issueId: doneBlockerId, relatedIssueId: issueId, type: "blocks" },
    ]);

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.waitingOnReviewResolved).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const blocked = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.assigneeAgentId).toBe(agentId);

    // Only the still-open blocker is carried over; the resolved one is excluded.
    const blockers = await sourceBlockerIssueIds(companyId, issueId);
    expect(blockers).toEqual([openBlockerId]);

    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.authorType).toBe("system");
    expect(comments[0]?.body).toContain("This task is waiting on");
    expect(comments[0]?.body).toContain("continue automatically");
    // The blocker's real identifier is linked — not the "another open issue" fallback.
    expect(comments[0]?.body).toContain(`${issuePrefix}-20`);
    expect(comments[0]?.body).not.toContain("another open issue");
    expect(comments[0]?.body).not.toContain(`${issuePrefix}-21`);
    expect(comments[0]?.body).not.toContain("issue_continuation_waiting_on_review");
  });

  it("parks a review-waiting continuation in_review when no open dependency remains", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_continuation_waiting_on_review",
      runError: "Continuation parked: issue is waiting on review/approval",
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    // BLO-16146: a deliberate review/approval wait with no dependency to point a
    // `blocked` state at and no active monitor path must be parked `in_review` — the
    // designated "waiting on a reviewer/approver" status — not escalated to `blocked`
    // as if its live execution were lost, and not converted into a dependency wait
    // (there is nothing to depend on). The dependency-wait conversion must not fire.
    expect(result.waitingOnReviewResolved).toBe(0);
    expect(result.reviewWaitingParked).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const parked = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(parked?.status).toBe("in_review");
    // Original assignee is preserved — no reassignment to a recovery owner.
    expect(parked?.assigneeAgentId).toBe(agentId);

    // No blockers are fabricated for a dependency-less wait.
    await expect(sourceBlockerIssueIds(companyId, issueId)).resolves.toEqual([]);

    // No stranded-recovery issue is opened for a deliberate wait.
    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);

    // A plain-language system comment explains the wait; the raw machine error code
    // never leaks into the thread.
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.authorType).toBe("system");
    expect(comments[0]?.body).toContain("review/approval");
    expect(comments[0]?.body).not.toContain("issue_continuation_waiting_on_review");

    const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
    expect(
      activity.some(
        (event) =>
          event.action === "issue.updated" &&
          (event.details as { source?: string } | null)?.source ===
            "recovery.reconcile_review_waiting_no_dependency_park",
      ),
    ).toBe(true);
  });

  it(
    "BLO-18643: does not re-escalate a review-waiting park to blocked when its monitor already " +
      "fired and was never rescheduled",
    async () => {
      const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "cancelled",
        retryReason: "issue_continuation_needed",
        runErrorCode: "issue_continuation_waiting_on_review",
        runError: "Continuation parked: issue is waiting on review/approval",
      });

      // Replay BLO-18614's exact monitor shape: the monitor already fired
      // (`status: "triggered"`) and was never rescheduled (`monitorNextCheckAt: null`).
      //
      // BLO-24782: the trigger instant is relative to now, not the literal
      // `2026-07-29T03:52:37Z` copied from the incident. This test is about the 21s
      // recurrence below -- a *fresh* trigger the assignee is still plausibly about to
      // re-arm -- and a fixed literal silently ages into a 14-day-stale monitor, which
      // is now (correctly) a different case with the opposite expected outcome. Keeping
      // it relative is what makes this a control for the grace bound rather than a
      // casualty of it.
      await db
        .update(issues)
        .set({
          monitorNextCheckAt: null,
          monitorLastTriggeredAt: new Date(Date.now() - 30_000),
          monitorAttemptCount: 1,
          monitorScheduledBy: "assignee",
          monitorNotes: "PR #806 (Blockcast/paperclip): watching for CI green + Ally review decision before merge.",
        })
        .where(eq(issues.id, issueId));

      heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

      const firstResult = await heartbeat.reconcileStrandedAssignedIssues();
      expect(firstResult.reviewWaitingParked).toBe(1);
      expect(firstResult.escalated).toBe(0);
      expect(firstResult.issueIds).toEqual([issueId]);

      const parked = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
      expect(parked?.status).toBe("in_review");
      expect(parked?.assigneeAgentId).toBe(agentId);

      // Simulate the next sweep tick (BLO-18614 recurred 21s later) finding the same
      // now-`in_review` issue with the same cancelled/waiting-on-review latest run: it
      // must be a no-op, not a second, clobbering escalation to `blocked`.
      const secondResult = await heartbeat.reconcileStrandedAssignedIssues();
      expect(secondResult.escalated).toBe(0);
      expect(secondResult.reviewWaitingParked).toBe(0);
      expect(secondResult.issueIds).not.toContain(issueId);

      const stillParked = await db
        .select()
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      expect(stillParked?.status).toBe("in_review");
      await expect(sourceBlockerIssueIds(companyId, issueId)).resolves.toEqual([]);

      // No recovery action or recovery issue was ever created for this deliberate wait.
      const recoveryActions = await db
        .select()
        .from(issueRecoveryActions)
        .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
      expect(recoveryActions).toHaveLength(0);

      const recoveryIssues = await db
        .select()
        .from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
      expect(recoveryIssues).toHaveLength(0);

      // The monitor is now recognized as an active watch, so the park goes through the
      // monitor-path branch (which relies on the monitor's own visible notes rather than
      // posting a redundant comment) -- not the no-monitor fallback. Either way, no
      // escalation comment ever lands on the thread.
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      for (const comment of comments) {
        expect(comment.body).not.toContain("Moving it to `blocked`");
      }

      const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
      expect(
        activity.some(
          (event) =>
            event.action === "issue.updated" &&
            (event.details as { source?: string } | null)?.source ===
              "recovery.reconcile_review_waiting_continuation",
        ),
      ).toBe(true);
      expect(
        activity.some((event) => (event.details as { status?: string } | null)?.status === "blocked"),
      ).toBe(false);
    },
  );

  it(
    "BLO-24782: a past-due monitorNextCheckAt is no longer a durable wait path, so a succeeded " +
      "run's issue is seen by the sweep again instead of stranding forever",
    async () => {
      // `hasPersistedDurableWaitPath` used to read `if (issue.monitorNextCheckAt) return true`,
      // accepting a check instant already in the past -- strictly looser than
      // `hasActiveMonitorPath`, so the two disagreed about the same lapsed monitor. A
      // succeeded run plus a long-past check instant meant the sweep skipped the issue on
      // this tick and on every tick after it, forever.
      //
      // Note the remedy is a continuation wake, NOT an escalation: for a succeeded run the
      // sweep re-pokes the assignee rather than escalating. So this population is restored
      // to a live wake path directly, without passing through `issue_recovery_actions` and
      // therefore without relying on the BLO-19124 reaper.
      await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "succeeded",
        monitorNextCheckAt: new Date(Date.now() - 48 * 60 * 60_000),
      });

      heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

      const result = await heartbeat.reconcileStrandedAssignedIssues();

      // The point of the fix: the issue is no longer invisible to the sweep. Before, the
      // past-due check instant satisfied `hasPersistedDurableWaitPath` and the issue was
      // skipped on this tick and every tick after it, forever.
      expect(result.skipped).toBe(0);
      // Having been seen, it re-acquires a live wake path -- for a *succeeded* run the
      // designed remedy is a continuation wake (re-poke the assignee), not an escalation.
      // Wake delivery itself is covered by the continuation branch's own tests; what is
      // new here is that this issue reaches that branch at all.
      expect(result.successfulContinuationObserved).toBe(1);
    },
  );

  it(
    "BLO-24782: a still-future monitorNextCheckAt remains a durable wait path",
    async () => {
      // Control for the bound above: the sweep must still skip an issue whose monitor is
      // genuinely live, or the fix would trade a stranding bug for a stampede.
      const { issueId } = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "succeeded",
        monitorNextCheckAt: new Date(Date.now() + 60 * 60_000),
      });

      heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

      const result = await heartbeat.reconcileStrandedAssignedIssues();

      expect(result.escalated).toBe(0);
      expect(result.skipped).toBe(1);
      expect(result.issueIds).not.toContain(issueId);
    },
  );

  it(
    "BLO-27463: a run that yielded its slot for a live external wait is not stranded or reassigned",
    async () => {
      // BLO-33463 (2026-09-12, `critical`): Ally armed a PR-checks monitor, yielded the
      // slot as #1195 intends, and the sweep escalated the resulting `cancelled` run as a
      // stranded assignment — Ally -> CTO -> CEO in six minutes, coming to rest `blocked`
      // with an empty blocker set, which destroyed the monitor that was the issue's only
      // wake path and took the two issues it blocks with it.
      //
      // The durable-wait gate already knew this issue was attended; it just refused to
      // look, because it only consulted the wait path for a *succeeded* run.
      //
      // Asserted on the acceptance criteria (no recovery action, no ownership move, status
      // and monitor intact) rather than on a counter, so the test survives the mechanism
      // moving between layers.
      const monitorNextCheckAt = new Date(Date.now() + 60 * 60_000);
      const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "cancelled",
        runErrorCode: "external_wait_yield",
        runError: "Yielded after persisting an external-service wait",
        monitorNextCheckAt,
        resultJson: { yieldedExternalWait: true, issueId: null, serviceName: "github-actions" },
      });

      heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

      const result = await heartbeat.reconcileStrandedAssignedIssues();

      expect(result.escalated).toBe(0);
      expect(result.skipped).toBe(1);
      expect(result.issueIds).not.toContain(issueId);

      const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
      expect(issue?.status).toBe("in_progress");
      expect(issue?.assigneeAgentId).toBe(agentId);
      expect(issue?.monitorNextCheckAt?.toISOString()).toBe(monitorNextCheckAt.toISOString());

      const actions = await db
        .select()
        .from(issueRecoveryActions)
        .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
      expect(actions).toHaveLength(0);
    },
  );

  it(
    "BLO-59187: an assignment-recovery retry that yielded for an external wait is re-dispatched, not escalated as a failed retry",
    async () => {
      // BLO-50531 (2026-11-24): the retry yielded with a live monitor; the alertmanager
      // plugin then cancelled the row (clearing the monitor as undeliverable) and reopened
      // it `todo`. The sweep read the yielded retry as a FAILED retry and escalated
      // `stranded_assigned_issue`, reassigning the row. A yield is not a failure.
      const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
        status: "todo",
        runStatus: "cancelled",
        retryReason: "assignment_recovery",
        runErrorCode: "external_wait_yield",
        runError: "Yielded after persisting an external-service wait",
        resultJson: { yieldedExternalWait: true, issueId: null, serviceName: "alertmanager" },
      });

      heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

      const result = await heartbeat.reconcileStrandedAssignedIssues();

      expect(result.escalated).toBe(0);
      expect(result.dispatchRequeued).toBe(1);

      const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
      expect(issue?.status).not.toBe("blocked");
      expect(issue?.assigneeAgentId).toBe(agentId);

      const actions = await db
        .select()
        .from(issueRecoveryActions)
        .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
      expect(actions).toHaveLength(0);

      // The redispatch is stamped so a second yield in the same chain is not forgiven.
      const requeued = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
      expect(
        requeued.some((run) => (run.contextSnapshot as Record<string, unknown> | null)?.externalWaitYieldRedispatch === true),
      ).toBe(true);
    },
  );

  it(
    "BLO-59187: a stamped yield-redispatch that yields again with its wait gone is escalated, bounding the loop",
    async () => {
      const { issueId } = await seedStrandedIssueFixture({
        status: "todo",
        runStatus: "cancelled",
        retryReason: "assignment_recovery",
        runErrorCode: "external_wait_yield",
        runError: "Yielded after persisting an external-service wait",
        resultJson: { yieldedExternalWait: true, issueId: null, serviceName: "alertmanager" },
        runContextExtra: { externalWaitYieldRedispatch: true },
      });

      heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

      const result = await heartbeat.reconcileStrandedAssignedIssues();

      expect(result.escalated).toBe(1);
      expect(result.dispatchRequeued).toBe(0);
      const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
      expect(issue?.status).toBe("blocked");
    },
  );

  it(
    "BLO-27463: an external-wait yield whose monitor has lapsed is still seen by the sweep",
    async () => {
      // The bound on the fix above. Admitting the yield to the durable-wait gate must not
      // create a row that can never be recovered: once the monitor it armed is past due and
      // no PR or blocker path replaces it, the wait is no longer a wake path and the strand
      // arms have to stay reachable. Same shape as the BLO-24782 past-due test.
      await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "cancelled",
        runErrorCode: "external_wait_yield",
        runError: "Yielded after persisting an external-service wait",
        monitorNextCheckAt: new Date(Date.now() - 48 * 60 * 60_000),
      });

      heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

      const result = await heartbeat.reconcileStrandedAssignedIssues();

      expect(result.skipped).toBe(0);
    },
  );

  it(
    "BLO-24782: a `triggered` monitor past the grace bound is no longer believed by the " +
      "monitor-gated park, which hands the issue to the ungated no-dependency park instead",
    async () => {
      // Same fixture as the BLO-18643 control above -- the population the
      // `hasActiveMonitorPath` gate actually governs -- but with the trigger instant 48h in
      // the past instead of 30s ago.
      //
      // What this pins, and what the pure-helper unit tests cannot: the *gate* stops
      // believing an abandoned watch. Before the bound, `hasActiveMonitorPath` was true for
      // any age of trigger, so this issue was parked by
      // `parkReviewWaitingContinuationIssue` (source `..._review_waiting_continuation`),
      // which RESOLVES the recovery action as "restored" on the strength of a monitor path
      // that does not exist.
      //
      // Deliberately NOT asserting an escalation here, which is what I first expected and
      // got wrong. A second, monitor-agnostic branch
      // (`parkNoDependencyReviewWaitingIssue`, source `..._no_dependency_park`) catches this
      // population by design -- its whole premise is "no dependency and no active monitor
      // path" -- so a deliberate review wait still parks `in_review` rather than being
      // re-escalated to `blocked`. That is the BLO-16146 protection working, and the reason
      // this fix does not strand-then-escalate a genuine review wait. The observable
      // difference is therefore WHICH branch parks it, which is exactly what the activity
      // source below distinguishes.
      const { agentId, issueId } = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "cancelled",
        retryReason: "issue_continuation_needed",
        runErrorCode: "issue_continuation_waiting_on_review",
        runError: "Continuation parked: issue is waiting on review/approval",
      });

      await db
        .update(issues)
        .set({
          monitorNextCheckAt: null,
          monitorLastTriggeredAt: new Date(Date.now() - 48 * 60 * 60_000),
          monitorAttemptCount: 5,
          monitorScheduledBy: "assignee",
        })
        .where(eq(issues.id, issueId));

      heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

      const result = await heartbeat.reconcileStrandedAssignedIssues();

      // Still parked, never escalated to `blocked` -- the review wait is respected.
      expect(result.escalated).toBe(0);
      expect(result.reviewWaitingParked).toBe(1);
      const parked = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
      expect(parked?.status).toBe("in_review");
      expect(parked?.assigneeAgentId).toBe(agentId);

      const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
      const parkSources = activity
        .filter((event) => event.action === "issue.updated")
        .map((event) => (event.details as { source?: string } | null)?.source);

      // The bound took effect: the monitor-gated branch declined, so the ungated
      // no-dependency branch is the one that parked it.
      expect(parkSources).toContain("recovery.reconcile_review_waiting_no_dependency_park");
      expect(parkSources).not.toContain("recovery.reconcile_review_waiting_continuation");
    },
  );

  it(
    "BLO-18669: a genuine review-park failure still escalates to blocked",
    async () => {
      const { companyId, issueId } = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "cancelled",
        retryReason: "issue_continuation_needed",
        runErrorCode: "issue_continuation_waiting_on_review",
        runError: "Continuation parked: issue is waiting on review/approval",
      });

      // The "pr" evidence shape requires a PR link. Leaving it absent makes the
      // `in_review` transition throw from the evidence gate; this is a true
      // park failure, not the already-parked race.
      const labelId = randomUUID();
      await db.insert(labels).values({ id: labelId, companyId, name: "pr", color: "#000000" });
      await db.insert(issueLabels).values({ issueId, labelId, companyId });

      heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

      const result = await heartbeat.reconcileStrandedAssignedIssues();
      expect(result.reviewWaitingParked).toBe(0);
      expect(result.escalated).toBe(1);
      expect(result.issueIds).toEqual([issueId]);

      const escalated = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
      expect(escalated?.status).toBe("blocked");

      const recoveryActions = await db
        .select()
        .from(issueRecoveryActions)
        .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
      expect(recoveryActions).toHaveLength(1);
    },
  );

  // BLO-16182: process_lost is reclassified as transient_infra (3 attempts +
  // 60s backoff). These two guard the COMBINED attempt cap end-to-end through
  // reconcileStrandedAssignedIssues: the continuation sweep and the in-reaper
  // enqueueProcessLossRetry must share one budget.
  async function seedPriorProcessLostRun(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    retryReason: "issue_continuation_needed" | "process_lost";
    createdAt: Date;
    processLossRetryCount?: number;
  }) {
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "failed",
      errorCode: "process_lost",
      error: "Process lost before external adapter invocation -- server may have restarted",
      contextSnapshot: { issueId: input.issueId, retryReason: input.retryReason },
      processLossRetryCount: input.processLossRetryCount ?? 0,
      createdAt: input.createdAt,
      startedAt: input.createdAt,
      finishedAt: new Date(input.createdAt.getTime() + 1_000),
      updatedAt: new Date(input.createdAt.getTime() + 1_000),
    });
  }

  it("escalates a process_lost issue at the COMBINED budget: 2 continuation + 1 in-reaper retry (BLO-16182)", async () => {
    // Latest run is a continuation retry (the sweep classifies it); history adds
    // one earlier continuation retry + one in-reaper process_lost retry. All three
    // process_lost. Combined = 3 >= maxAttempts(3) → escalate, NOT a fresh 3.
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      runErrorCode: "process_lost",
      runError: "Process lost before external adapter invocation -- server may have restarted",
    });
    await seedPriorProcessLostRun({
      companyId,
      agentId,
      issueId,
      retryReason: "issue_continuation_needed",
      createdAt: new Date("2026-03-18T00:02:00.000Z"),
    });
    await seedPriorProcessLostRun({
      companyId,
      agentId,
      issueId,
      retryReason: "process_lost", // in-reaper enqueueProcessLossRetry (engine B)
      processLossRetryCount: 1,
      createdAt: new Date("2026-03-18T00:00:00.000Z"),
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(1);
    expect(result.continuationRequeued).toBe(0);
    const issue = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");
  });

  it("still grants process_lost its full transient budget before escalating: 2 continuation retries → requeue (BLO-16182)", async () => {
    // Reclassify gives 3 attempts; with only 2 consecutive continuation retries
    // (and no in-reaper retry) the sweep must re-dispatch, not escalate.
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      runErrorCode: "process_lost",
      runError: "Process lost before external adapter invocation -- server may have restarted",
    });
    await seedPriorProcessLostRun({
      companyId,
      agentId,
      issueId,
      retryReason: "issue_continuation_needed",
      createdAt: new Date("2026-03-18T00:00:00.000Z"),
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(0);
    expect(result.continuationRequeued).toBe(1);
    const issue = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");
  });

  it("escalates when the LATEST terminal run is the in-reaper (engine B) process_lost retry (BLO-16182)", async () => {
    // The combined cap must ENTER even when the newest run is engine B's retry
    // (retryReason 'process_lost'), not only when a continuation run is latest —
    // otherwise that interleaving skips the cap and re-dispatches uncapped.
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      runErrorCode: "process_lost",
      runError: "Process lost before external adapter invocation -- server may have restarted",
    });
    // Re-anchor the fixture's continuation run as the OLDEST in the chain.
    await db
      .update(heartbeatRuns)
      .set({
        createdAt: new Date("2026-03-18T00:00:00.000Z"),
        finishedAt: new Date("2026-03-18T00:00:30.000Z"),
      })
      .where(eq(heartbeatRuns.id, runId));
    // A middle continuation retry, then the in-reaper engine-B retry as the NEWEST.
    await seedPriorProcessLostRun({
      companyId,
      agentId,
      issueId,
      retryReason: "issue_continuation_needed",
      createdAt: new Date("2026-03-18T00:01:00.000Z"),
    });
    await seedPriorProcessLostRun({
      companyId,
      agentId,
      issueId,
      retryReason: "process_lost", // engine B; newest → becomes latestRun
      processLossRetryCount: 1,
      createdAt: new Date("2026-03-18T00:02:00.000Z"),
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    // Combined budget = 3 (2 continuation + 1 engine-B) → escalate, not a fresh 3.
    expect(result.escalated).toBe(1);
    expect(result.continuationRequeued).toBe(0);
    const issue = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");
  });

  it("defers a process_lost continuation still inside its 60s backoff window instead of re-dispatching (BLO-16182)", async () => {
    // One continuation attempt (consecutive=1 < 3) that JUST finished: the
    // transient 60s backoff must hold the re-dispatch, proving the reclassify's
    // backoff half actually throttles (not merely caps) the storm.
    const { issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      runErrorCode: "process_lost",
      runError: "Process lost before external adapter invocation -- server may have restarted",
    });
    await db
      .update(heartbeatRuns)
      .set({ finishedAt: new Date(Date.now() - 5_000) })
      .where(eq(heartbeatRuns.id, runId));

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    // Deferred by backoff — neither escalated nor re-dispatched this tick.
    expect(result.escalated).toBe(0);
    expect(result.continuationRequeued).toBe(0);
    const issue = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");
  });

  it("clears the detached warning when the run reports activity again", async () => {
    const { runId } = await seedRunFixture({
      includeIssue: false,
      runErrorCode: "process_detached",
      runError: "Lost in-memory process handle, but child pid 123 is still alive",
    });

    const updated = await heartbeat.reportRunActivity(runId);
    expect(updated?.errorCode).toBeNull();
    expect(updated?.error).toBeNull();

    const run = await heartbeat.getRun(runId);
    expect(run?.errorCode).toBeNull();
    expect(run?.error).toBeNull();
  });

  it("tracks the first heartbeat with the agent role instead of adapter type", async () => {
    const { agentId, runId } = await seedRunFixture({
      agentStatus: "running",
      includeIssue: false,
    });

    await heartbeat.cancelRun(runId);

    expect(mockTrackAgentFirstHeartbeat).toHaveBeenCalledWith(
      mockTelemetryClient,
      expect.objectContaining({
        agentRole: "engineer",
        agentId,
      }),
    );
  });

  it("terminates the in-memory process before persisting cancellation status", async () => {
    const { runId } = await seedRunFixture({
      agentStatus: "running",
      includeIssue: false,
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    runningProcesses.set(runId, {
      child: { pid: 12345 } as ChildProcess,
      graceSec: 1,
      processGroupId: null,
    });
    mockTerminateLocalService.mockResolvedValueOnce(undefined);
    const updateSpy = vi.spyOn(db, "update");
    updateSpy.mockImplementationOnce((() => {
      throw new Error("db update unavailable");
    }) as typeof db.update);

    try {
      await expect(heartbeat.cancelRun(runId)).rejects.toThrow("db update unavailable");
      expect(mockTerminateLocalService).toHaveBeenCalledWith(
        expect.objectContaining({ pid: 12345, processGroupId: null }),
        { forceAfterMs: 1000 },
      );
      expect(runningProcesses.has(runId)).toBe(false);
    } finally {
      updateSpy.mockRestore();
    }
  });

  it("records manual cancellation stop metadata", async () => {
    const { runId } = await seedRunFixture({
      agentStatus: "running",
      includeIssue: false,
    });

    const cancelled = await heartbeat.cancelRun(runId);
    expect(cancelled?.status).toBe("cancelled");
    expect(cancelled?.resultJson).toMatchObject({
      stopReason: "cancelled",
      effectiveTimeoutSec: 0,
      timeoutConfigured: false,
      timeoutFired: false,
    });
  });

  it("cancels a scheduled retry without losing its terminal status", async () => {
    const { runId } = await seedRunFixture({
      runStatus: "scheduled_retry",
      agentStatus: "running",
      includeIssue: false,
    });

    const cancelled = await heartbeat.cancelRun(runId);

    expect(cancelled).toMatchObject({
      status: "cancelled",
      errorCode: "cancelled",
    });
  });

  it("does not overwrite a run that completes while cancellation is terminating its process", async () => {
    const { runId } = await seedRunFixture({
      agentStatus: "running",
      includeIssue: false,
    });
    runningProcesses.set(runId, {
      child: { pid: 12345 } as ChildProcess,
      graceSec: 1,
      processGroupId: null,
    });
    let finishTermination: (() => void) | null = null;
    const terminationStarted = new Promise<void>((resolve) => {
      mockTerminateLocalService.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((finish) => {
          finishTermination = finish;
        });
      });
    });

    const cancelling = heartbeat.cancelRun(runId);
    await terminationStarted;
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId));
    finishTermination?.();

    const result = await cancelling;
    expect(result?.status).toBe("succeeded");
    expect(result?.errorCode).toBeNull();
  });

  it("does not release the issue slot when durable cancellation cannot terminate the process", async () => {
    const { runId, issueId } = await seedRunFixture({
      adapterType: "process",
      agentStatus: "running",
      includeIssue: true,
    });
    runningProcesses.set(runId, {
      child: { pid: 12345 } as ChildProcess,
      graceSec: 1,
      processGroupId: null,
    });
    mockTerminateLocalService.mockRejectedValueOnce(new Error("termination failed"));

    await expect(heartbeat.cancelRun(runId, "Yielded after persisting an external-service wait", {
      errorCode: "external_wait_yield",
      persistBeforeTerminate: true,
      repairTerminalRelease: true,
    })).rejects.toThrow("termination failed");

    const [cancelledRun, lockedIssue] = await Promise.all([
      heartbeat.getRun(runId),
      db
        .select({ executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null),
    ]);
    expect(cancelledRun).toMatchObject({ status: "running", errorCode: null });
    expect(lockedIssue).toEqual({ executionRunId: runId, checkoutRunId: runId });
    expect(runningProcesses.has(runId)).toBe(true);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  });

  it("cancelRun cascades Job deletion for claude_k8s (RCA 2026-05-06)", async () => {
    // The reaper-driven path got cascade-delete in PR #108; this is the
    // sibling path for explicit operator/board cancel. Without this,
    // UPDATE'ing status='cancelled' still left the Job alive and the
    // next dispatch hit "Concurrent run blocked".
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "claude_k8s",
      processPid: null,
      processGroupId: null,
      agentStatus: "running",
      includeIssue: false,
    });
    await seedLaunchedReservation({ companyId, agentId, runId });

    const cancelled = await heartbeat.cancelRun(runId);
    expect(cancelled?.status).toBe("cancelled");
    expect(mockDeleteAgentJobsForRun).toHaveBeenCalledWith(expect.objectContaining({ runId }));
  });

  describe("BLO-21460: cancellation releases reservations and leases", () => {
    async function getReservation(runId: string) {
      return db
        .select()
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.runId, runId))
        .then((rows) => rows[0] ?? null);
    }

    async function getLease(leaseId: string) {
      return db
        .select()
        .from(environmentLeases)
        .where(eq(environmentLeases.id, leaseId))
        .then((rows) => rows[0] ?? null);
    }

    it("releases the reservation immediately (no wait for the next sweep) when the Job is confirmed gone", async () => {
      const { companyId, agentId, runId } = await seedRunFixture({
        adapterType: "claude_k8s",
        processPid: null,
        processGroupId: null,
        agentStatus: "running",
        includeIssue: false,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );
      // Cancellation is fail-closed on pod observation: confirmStaleKilledJobQuiesced
      // reports quiescence only when the Job read AND listManagedAgentPods both
      // succeed, and the module mock defaults to `null` — "kube API unavailable",
      // which correctly *retains* the slot (pinned at "retains an orphaned external
      // lease when Job or pod observation is unavailable"). An observable cluster
      // carrying no run-labelled pods is therefore the precondition for the release
      // asserted here, and for every "Job confirmed gone" case in this block.
      mockListManagedAgentPods.mockResolvedValue([]);

      const cancelled = await heartbeat.cancelRun(runId);
      expect(cancelled?.status).toBe("cancelled");

      const row = await getReservation(runId);
      expect(row?.state).toBe("released");
      expect(row?.releasedAt).toBeTruthy();
    });

    it("does NOT release reservation or lease while the Job is still confirmed active (present runtime Job)", async () => {
      const { companyId, agentId, runId } = await seedRunFixture({
        adapterType: "claude_k8s",
        processPid: null,
        processGroupId: null,
        agentStatus: "running",
        includeIssue: true,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId });
      // deleteExactExternalRuntimeJob's own delete attempt is mocked to
      // "succeed" by the module default, but the independent reconciler
      // re-verifies against the cluster and must refuse to release a slot
      // out from under a Job it can still observe running.
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "active" as const, name, uid: reservation.jobUid }
          : null,
      );

      await heartbeat.cancelRun(runId);

      const row = await getReservation(runId);
      expect(row?.state).toBe("release_pending");
      expect(row?.releasedAt).toBeNull();
      const lease = await db
        .select()
        .from(environmentLeases)
        .where(eq(environmentLeases.id, leaseId))
        .then((rows) => rows[0] ?? null);
      expect(lease?.status).toBe("active");
      expect(lease?.releasedAt).toBeNull();
    });

    it("releases the environment lease immediately on cancel", async () => {
      const { companyId, agentId, runId, issueId } = await seedRunFixture({
        agentStatus: "running",
        includeIssue: true,
      });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId, issueId });

      const cancelled = await heartbeat.cancelRun(runId);
      expect(cancelled?.status).toBe("cancelled");

      const lease = await getLease(leaseId);
      expect(lease?.status).toBe("expired");
      expect(lease?.releasedAt).toBeTruthy();
    });

    it("crash/retry: a repeated cancelRun call heals a lease and reservation left behind by an interrupted first cancellation", async () => {
      const { companyId, agentId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        processPid: null,
        processGroupId: null,
        agentStatus: "running",
        includeIssue: true,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId, issueId });

      // Simulate a process that crashed AFTER writing status='cancelled' but
      // BEFORE releasing either resource: write the terminal status directly,
      // bypassing cancelRunInternal entirely. The DB trigger still fires on
      // this UPDATE (migration 0128), flipping the reservation to
      // release_pending; the lease is untouched because nothing reconciles
      // leases outside cancelRunInternal / reapOrphanedRuns.
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
      expect((await getReservation(runId))?.state).toBe("release_pending");
      expect((await getLease(leaseId))?.status).toBe("active");

      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );
      // Observable cluster, no run-labelled pods — the quiescence precondition
      // for release; see the first test in this block.
      mockListManagedAgentPods.mockResolvedValue([]);

      // The run is already terminal, so `cancelRun` is a no-op for it: the
      // terminal-repair branch is reserved for the external-wait-yield retry
      // (`repairTerminalRelease` + a matching errorCode). A crash-interrupted
      // cancellation is healed by the periodic sweep instead, which is the
      // path production actually takes.
      await expect(heartbeat.cancelRun(runId)).resolves.toBeTruthy();
      await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

      const row = await getReservation(runId);
      expect(row?.state).toBe("released");
      expect(row?.releasedAt).toBeTruthy();
      const lease = await getLease(leaseId);
      expect(lease?.status).toBe("expired");
      expect(lease?.releasedAt).toBeTruthy();
    });

    it("repeated cancelRun calls after a clean cancel are a no-op (idempotent, no error, no double release)", async () => {
      const { companyId, agentId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        processPid: null,
        processGroupId: null,
        agentStatus: "running",
        includeIssue: true,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId, issueId });
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );
      // Observable cluster, no run-labelled pods — see the first test in this
      // block. Load-bearing here beyond reaching the release path: with pod
      // observation unavailable neither cancel releases anything, both
      // `releasedAt` reads are `undefined`, and the equality assertions below
      // hold vacuously — the test would pass without ever exercising the
      // double-release it exists to rule out. The truthiness checks pin that.
      mockListManagedAgentPods.mockResolvedValue([]);

      await heartbeat.cancelRun(runId);
      const afterFirst = await getReservation(runId);
      const leaseAfterFirst = await getLease(leaseId);
      expect(afterFirst?.releasedAt).toBeTruthy();
      expect(leaseAfterFirst?.releasedAt).toBeTruthy();

      await expect(heartbeat.cancelRun(runId)).resolves.toBeTruthy();

      const afterSecond = await getReservation(runId);
      const leaseAfterSecond = await getLease(leaseId);
      expect(afterSecond?.releasedAt?.getTime()).toBe(afterFirst?.releasedAt?.getTime());
      expect(leaseAfterSecond?.releasedAt?.getTime()).toBe(leaseAfterFirst?.releasedAt?.getTime());
    });

    it("partial-release state: heals only the resource still stuck when the other already released cleanly", async () => {
      const { companyId, agentId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        processPid: null,
        processGroupId: null,
        agentStatus: "running",
        includeIssue: true,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId, issueId });

      // Simulate a crash that got as far as releasing the lease but not the
      // reservation: mark the run terminal and the lease already released,
      // leave the reservation exactly where the trigger would leave it.
      const finishedAt = new Date();
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt }).where(eq(heartbeatRuns.id, runId));
      await db.update(environmentLeases).set({ status: "expired", releasedAt: finishedAt }).where(eq(environmentLeases.id, leaseId));
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );
      // Observable cluster, no run-labelled pods — see the first test in this block.
      mockListManagedAgentPods.mockResolvedValue([]);

      // Terminal run: `cancelRun` is a no-op, the sweep does the healing.
      await heartbeat.cancelRun(runId);
      await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

      const row = await getReservation(runId);
      expect(row?.state).toBe("released");
      const lease = await getLease(leaseId);
      // Untouched by the retry pass beyond its already-released state.
      expect(lease?.releasedAt?.getTime()).toBe(finishedAt.getTime());
    });

    it("cancelActiveForAgent releases the lease and reservation for every cancelled run (bulk path)", async () => {
      const { companyId, agentId, runId: runId1, issueId: issueId1 } = await seedRunFixture({
        adapterType: "claude_k8s",
        processPid: null,
        processGroupId: null,
        agentStatus: "running",
        includeIssue: true,
      });
      // A second run for the SAME agent/company (seedRunFixture always mints
      // its own fresh company+agent, so it cannot be reused here) — proves
      // the bulk path releases every run's resources, not just the first.
      const runId2 = randomUUID();
      const issueId2 = randomUUID();
      const now = new Date("2026-03-19T00:00:00.000Z");
      await db.insert(heartbeatRuns).values({
        id: runId2,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "running",
        contextSnapshot: { issueId: issueId2 },
        processPid: null,
        processGroupId: null,
        startedAt: now,
        createdAt: now,
        updatedAt: now,
        lastOutputAt: new Date(),
      });
      await db.insert(issues).values({
        id: issueId2,
        companyId,
        title: "Second concurrent run for bulk-cancel fixture",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        checkoutRunId: runId2,
        executionRunId: runId2,
        responsibleUserId: "responsible-user",
        issueNumber: 2,
        identifier: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}-2`,
      });
      // Per-run isolation (not the "shared" mode seedLaunchedReservation
      // defaults to) so both reservations can be "launched" concurrently for
      // the same agent — mirrors how a real multi-slot agent's reservations
      // are keyed, and avoids external_runtime_reservations_active_isolation_writer_idx.
      const reservation1 = await seedLaunchedReservation({ companyId, agentId, runId: runId1, slotId: 0 });
      const reservation2 = await db
        .insert(externalRuntimeReservations)
        .values({
          companyId,
          agentId,
          runId: runId2,
          slotId: 1,
          state: "launched",
          expectedJobName: "agent-job-run2",
          jobName: "agent-job-run2",
          jobUid: `uid-${runId2}`,
          isolationMode: "run",
          isolationKey: `run:${runId2}`,
          isolationBoundAt: now,
          reservedAt: now,
          launchingAt: now,
          launchedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .then((rows) => rows[0]!);
      const { leaseId: leaseId1 } = await seedEnvironmentLeaseFixture({ companyId, runId: runId1, issueId: issueId1 });
      const { leaseId: leaseId2 } = await seedEnvironmentLeaseFixture({ companyId, runId: runId2, issueId: issueId2 });
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) => {
        if (name === reservation1.jobName || name === reservation2.jobName) {
          return { phase: "missing" as const, reason: "NotFound" as const, name };
        }
        return null;
      });
      // Observable cluster, no run-labelled pods — see the first test in this
      // block. The probe runs once per cancelled run, so a null default here
      // would retain both slots and the per-run assertions below could not
      // distinguish "released every run" from "released none".
      mockListManagedAgentPods.mockResolvedValue([]);

      const count = await heartbeat.cancelActiveForAgent(agentId);
      expect(count).toBe(2);

      for (const [runId, leaseId] of [[runId1, leaseId1], [runId2, leaseId2]] as const) {
        expect((await getReservation(runId))?.state).toBe("released");
        expect((await getLease(leaseId))?.status).toBe("expired");
      }
    });

    it("reconcileOrphanedEnvironmentLeases (periodic sweep) releases a lease orphaned without any cancelRun call", async () => {
      const { companyId, runId, issueId } = await seedRunFixture({
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId, issueId });

      const releasedCount = await heartbeat.reconcileOrphanedEnvironmentLeases();
      expect(releasedCount).toBe(1);

      const lease = await getLease(leaseId);
      expect(lease?.status).toBe("failed");
      expect(lease?.releasedAt).toBeTruthy();

      // A second pass is a clean no-op — nothing left to reconcile.
      expect(await heartbeat.reconcileOrphanedEnvironmentLeases()).toBe(0);
    });

    it("retains an orphaned external lease while its Job is still active", async () => {
      const { companyId, agentId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId, issueId });
      mockReadAgentJobRunStatusByName.mockResolvedValue({
        phase: "active",
        name: reservation.jobName,
        uid: reservation.jobUid,
      });
      mockListManagedAgentPods.mockResolvedValue([]);

      expect(await heartbeat.reconcileOrphanedEnvironmentLeases()).toBe(0);
      expect((await getLease(leaseId))?.status).toBe("active");
    });

    it("retains an orphaned external lease when Job or pod observation is unavailable", async () => {
      const { companyId, agentId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId, issueId });
      mockReadAgentJobRunStatusByName.mockResolvedValue({
        phase: "missing",
        reason: "NotFound",
        name: reservation.jobName,
      });
      mockListManagedAgentPods.mockResolvedValue(null);

      expect(await heartbeat.reconcileOrphanedEnvironmentLeases()).toBe(0);
      expect((await getLease(leaseId))?.status).toBe("active");
    });

    it("releases an orphaned external lease only after Job and pod quiescence is confirmed", async () => {
      const { companyId, agentId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId, issueId });
      mockReadAgentJobRunStatusByName.mockResolvedValue({
        phase: "missing",
        reason: "NotFound",
        name: reservation.jobName,
      });
      mockListManagedAgentPods.mockResolvedValue([]);

      expect(await heartbeat.reconcileOrphanedEnvironmentLeases()).toBe(1);
      expect((await getLease(leaseId))?.status).toBe("failed");
    });

    it("does not count a lease as released when the environment provider fails", async () => {
      const { companyId, runId, issueId } = await seedRunFixture({
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId, issueId });
      const failingHeartbeat = createHeartbeat({
        environmentRuntime: {
          releaseRunLeases: async () => {
            throw new Error("environment provider unreachable");
          },
        } as unknown as HeartbeatEnvironmentRuntime,
      });

      expect(await failingHeartbeat.reconcileOrphanedEnvironmentLeases()).toBe(0);
      expect((await getLease(leaseId))?.status).toBe("active");
    });

    it("does not count a lease as released when the provider silently skips it", async () => {
      const { companyId, runId, issueId } = await seedRunFixture({
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId, issueId });
      const skippingHeartbeat = createHeartbeat({
        environmentRuntime: {
          releaseRunLeases: async () => [],
        } as unknown as HeartbeatEnvironmentRuntime,
      });

      expect(await skippingHeartbeat.reconcileOrphanedEnvironmentLeases()).toBe(0);
      expect((await getLease(leaseId))?.status).toBe("active");
    });

    it("refreshOrphanedRuntimeResourceMetrics reads 0 once reconciliation has cleared the backlog", async () => {
      const { companyId, agentId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      await seedEnvironmentLeaseFixture({ companyId, runId, issueId });
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );

      await heartbeat.reapOrphanedRuns();

      const metrics = await renderMetrics();
      expect(metrics.body).toMatch(/paperclip_external_runtime_reservations_release_pending 0\b/);
      expect(metrics.body).toMatch(/paperclip_environment_leases_orphaned_active 0\b/);
    });

    // PEN-3640: `activeRunExecutions` is an in-memory Set on the worker. An
    // external-lifecycle run whose adapter hung mid-dispatch stays in it for
    // the life of the process, and the reclaim sweep used to skip such a
    // reservation unconditionally -- so `released_at` stayed NULL, the partial
    // unique index on (agent_id, slot_id) held the slot, and the agent's
    // effective concurrency was ratcheted down until the worker restarted.
    // Measured in production: 64.6 h and 36.3 h strands on two seats across a
    // 144.8 h worker uptime with no backing Job for either.
    //
    // `reapOrphanedRuns` already carried the external-lifecycle exemption; this
    // sweep did not. The pair below pins the CONDITION, not just the exemption:
    // the second case is the reason the guard still exists at all, and a fix
    // that simply deleted the skip would pass the first and fail the second.
    it("releases a reservation for an external-lifecycle run still stuck in activeRunExecutions (PEN-3640)", async () => {
      const { companyId, agentId, runId } = await seedRunFixture({
        adapterType: "claude_k8s",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: false,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      // The Job is gone -- the only thing still claiming this run is alive is
      // the stale in-memory Set entry.
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );
      heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

      await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

      const persisted = await db
        .select()
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.id, reservation.id))
        .then((rows) => rows[0]);
      expect(persisted?.releasedAt).not.toBeNull();
    });

    it("still withholds release for a NON-external run in activeRunExecutions (PEN-3640 control)", async () => {
      // For an in-process adapter the await is authoritative: `executeRun` is
      // driving this run in this very pod, so the sweep must not race it even
      // though the Job lookup reports missing. This is the half of the guard
      // that must survive the fix above.
      const { companyId, agentId, runId } = await seedRunFixture({
        adapterType: "codex_local",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: false,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );
      heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

      // PEN-3640 (Ally suggestion 2): the `refusedBy` labelling is half this
      // change's value and nothing else asserts on it, so a refactor could drop
      // it silently. This fixture is already the right one -- its `updatedAt`
      // sits far past the 30-min gate -- so the assertion costs one spy.
      const warnSpy = vi.spyOn(logger, "warn");

      await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

      const persisted = await db
        .select()
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.id, reservation.id))
        .then((rows) => rows[0]);
      expect(persisted?.releasedAt).toBeNull();

      // Scoped to THIS reservation on purpose: `reapOrphanedRuns` sweeps the
      // whole namespace, so an unreleased row left behind by an earlier test in
      // this file could otherwise inflate the count.
      const stuckSkipCalls = () =>
        warnSpy.mock.calls.filter(
          (call) =>
            call[1] === "external-runtime reservation still unreleased after reclaim sweep refused it"
            && (call[0] as Record<string, unknown>)?.reservationId === reservation.id,
        );
      expect(stuckSkipCalls()).toHaveLength(1);
      expect(stuckSkipCalls()[0]![0] as Record<string, unknown>).toMatchObject({
        reservationId: reservation.id,
        runId,
        refusedBy: "active_run_execution",
      });

      // PEN-3640 (Ally important 1): the age gate is one-way -- past 30 min it
      // admits every pass. At the default 30 s scheduler tick that is ~7,700
      // lines for the single 64.6 h production strand, and under a kube-read
      // outage every pending row at once. The per-row rate limit must keep the
      // second sweep silent.
      await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
      expect(stuckSkipCalls()).toHaveLength(1);

      warnSpy.mockRestore();
    });

    it("does not warn about a reservation refused only moments ago, however old the run (PEN-3640)", async () => {
      // PEN-3640 (Ally suggestion 1): the gate measures time spent REFUSED, not
      // the age of the run. A run cancelled after hours sits `release_pending`
      // while its Job terminates; measured from `reservedAt` it would trip the
      // warn on its very first pass, which is healthy churn and not a strand.
      // `isolationSetupGraceActive` already uses `updatedAt` for exactly this.
      const { companyId, agentId, runId } = await seedRunFixture({
        adapterType: "codex_local",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: false,
      });
      const reservation = await seedLaunchedReservation({
        companyId,
        agentId,
        runId,
        // Dispatched long ago...
        reservedAt: new Date("2026-03-19T00:01:00.000Z"),
        // ...but it entered this refusing state just now.
        updatedAt: new Date(),
      });
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );
      heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

      const warnSpy = vi.spyOn(logger, "warn");
      await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });

      // Still refused -- this test is about the diagnostic, not the guard.
      const persisted = await db
        .select()
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.id, reservation.id))
        .then((rows) => rows[0]);
      expect(persisted?.releasedAt).toBeNull();

      expect(
        warnSpy.mock.calls.filter(
          (call) =>
            call[1] === "external-runtime reservation still unreleased after reclaim sweep refused it"
            && (call[0] as Record<string, unknown>)?.reservationId === reservation.id,
        ),
      ).toHaveLength(0);
      warnSpy.mockRestore();
    });

    it("strand log and release-pending age gauge read the same age when the run finished after updatedAt (BLO-55175)", async () => {
      // BLO-32052 moved the gauge to `greatest(updated_at, run.finished_at)`;
      // the strand log aged from `updatedAt` alone, so an operator checking one
      // against the other during a PaperclipRuntimeResourceReconciliationStuck
      // page got two answers. Here `updatedAt` is months old and the run
      // finished 45 min ago: the old log clock read months, the gauge 45 min.
      const { companyId, agentId, runId } = await seedRunFixture({
        adapterType: "codex_local",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: false,
      });
      const finishedAt = new Date(Date.now() - 45 * 60 * 1000);
      await db.update(heartbeatRuns).set({ finishedAt }).where(eq(heartbeatRuns.id, runId));
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      expect(new Date(reservation!.updatedAt).getTime()).toBeLessThan(finishedAt.getTime());
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation!.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );
      heartbeat.__test_unsafelyTrackActiveRunExecution(runId);
      const warnSpy = vi.spyOn(logger, "warn");
      try {
        await heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true });
        const logged = warnSpy.mock.calls.find(
          (call) =>
            call[1] === "external-runtime reservation still unreleased after reclaim sweep refused it"
            && (call[0] as Record<string, unknown>)?.reservationId === reservation!.id,
        );
        expect(logged).toBeDefined();
        const refusedSeconds = (logged![0] as { refusedSeconds: number }).refusedSeconds;

        __resetMetricsForTest();
        await heartbeat.refreshOrphanedRuntimeResourceMetrics(new Date());
        const metric = getMetricsRegistry().getSingleMetric(
          EXTERNAL_RUNTIME_RESERVATION_RELEASE_PENDING_OLDEST_AGE_METRIC,
        );
        const gaugeSeconds = ((await metric!.get()) as { values: Array<{ value: number }> }).values[0]!.value;

        // Within a couple of seconds: the two reads take `now` a few ms apart.
        expect(Math.abs(refusedSeconds - 45 * 60)).toBeLessThanOrEqual(5);
        expect(Math.abs(gaugeSeconds - refusedSeconds)).toBeLessThanOrEqual(2);
      } finally {
        warnSpy.mockRestore();
        heartbeat.__test_unsafelyUntrackActiveRunExecution(runId);
      }
    });

    // PEN-5316. The tests below pin the `refusedBy` SPLIT, not the release
    // behaviour: every one of them asserts the reservation stays unreleased,
    // because fail-closed is correct in all of them. What was broken is that a
    // reader could not tell them apart -- a blind sweep, a healthy one, and a
    // finished Job under a rotated identity all wrote the same log field, and
    // the list-read identity-mismatch branch wrote none at all. ("The tests
    // below" and not a count on purpose: a count in a block header goes stale
    // on the next append without going missing.) Measured on the fleet
    // 2026-11-10: a stranded
    // reservation was present on the Devops seat for 311 of 1440 minutes
    // (21.6 %) with a worst age of 1.83 h, and the busiest seats were worst
    // hit, so which branch is doing the holding is the question that decides
    // the remedy.

    async function expectStuckSkipReason(
      reservationId: string,
      expected: string,
      run: () => Promise<unknown>,
    ) {
      const warnSpy = vi.spyOn(logger, "warn");
      try {
        await run();
        const calls = warnSpy.mock.calls.filter(
          (call) =>
            call[1] === "external-runtime reservation still unreleased after reclaim sweep refused it"
            && (call[0] as Record<string, unknown>)?.reservationId === reservationId,
        );
        expect(calls).toHaveLength(1);
        expect(calls[0]![0] as Record<string, unknown>).toMatchObject({ refusedBy: expected });
      } finally {
        warnSpy.mockRestore();
        // The suite's `afterEach` calls `vi.clearAllMocks()`, which clears CALLS
        // but keeps implementations -- so a `mockResolvedValue`/`mockImplementation`
        // set here would leak into every later test in this file and starve its
        // Job lookups. `mockReset()` restores the implementation originally passed
        // to `vi.fn(impl)`, i.e. the hoisted defaults.
        mockListManagedAgentJobs.mockReset();
        mockListAgentJobRunStatuses.mockReset();
        mockReadAgentJobRunStatusByName.mockReset();
      }
    }

    async function seedTerminalRunWithLaunchedReservation() {
      const { companyId, agentId, runId } = await seedRunFixture({
        adapterType: "codex_local",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: false,
      });
      // `seedLaunchedReservation`'s default clocks sit far past the 30-min
      // stuck gate, which is what makes the warn observable at all.
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      return { companyId, agentId, runId, reservation };
    }

    it("attributes an UNREADABLE Job status to its own branch, not to 'not terminal' (PEN-5316)", async () => {
      // The sweep is blind: the Job status read returns null, so it cannot say
      // whether the Job is alive. Holding the slot is right; reporting it as
      // `job_not_terminal_or_unreadable` -- the same field a healthy live Job
      // produces -- is what hid a kube-read outage behind normal operation.
      const { runId, reservation } = await seedTerminalRunWithLaunchedReservation();
      // Both job-status sources must be pinned: a null managed-job list falls
      // back to `listAgentJobRunStatuses()`, and `vi.clearAllMocks()` keeps
      // implementations set by earlier tests in this file.
      mockListManagedAgentJobs.mockResolvedValue(null);
      mockListAgentJobRunStatuses.mockResolvedValue(null);
      mockReadAgentJobRunStatusByName.mockImplementation(async () => null);

      await expectStuckSkipReason(reservation!.id, "job_status_unreadable", () =>
        heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true }));

      const persisted = await db
        .select()
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.id, reservation!.id))
        .then((rows) => rows[0]);
      // Fail-closed is the correct behaviour here and this change does not
      // relax it. Only the label moved.
      expect(persisted?.releasedAt).toBeNull();
      expect(runId).toBeTruthy();
    });

    it("attributes a Job that ANSWERED and is still active to 'job_not_terminal' (PEN-5316 control)", async () => {
      // The discriminating control: same branch, same fail-closed outcome,
      // different cause. Without this the test above would pass against an
      // implementation that simply renamed the single label.
      const { reservation } = await seedTerminalRunWithLaunchedReservation();
      mockListManagedAgentJobs.mockResolvedValue(null);
      mockListAgentJobRunStatuses.mockResolvedValue(null);
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) => ({
        phase: "active" as const,
        reason: null,
        message: null,
        name,
        uid: reservation!.jobUid,
      }));

      await expectStuckSkipReason(reservation!.id, "job_not_terminal", () =>
        heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true }));

      const persisted = await db
        .select()
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.id, reservation!.id))
        .then((rows) => rows[0]);
      expect(persisted?.releasedAt).toBeNull();
    });

    it("attributes the Job-identity mismatch branch, which reported nothing at all (PEN-5316)", async () => {
      // This is the adapter-type-change strand shape (BLO-28865): the
      // reservation still holds the pre-change Job identity. Five of the six
      // refusal branches called `noteStuckSkip`; this one returned silently,
      // so the one shape the strand gauge exists to watch was the one shape
      // the log attribution could not name.
      const { agentId, runId, reservation } = await seedTerminalRunWithLaunchedReservation();
      mockListManagedAgentJobs.mockResolvedValue([{
        phase: "active" as const,
        reason: null,
        message: null,
        runId,
        agentId,
        name: reservation!.jobName!,
        uid: `${reservation!.jobUid}-rotated`,
        createdAt: new Date(),
      }]);

      await expectStuckSkipReason(reservation!.id, "job_identity_mismatch", () =>
        heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true }));

      const persisted = await db
        .select()
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.id, reservation!.id))
        .then((rows) => rows[0]);
      expect(persisted?.releasedAt).toBeNull();
    });

    it("attributes a FINISHED Job carrying a rotated identity to its own branch, not to 'job_not_terminal' (PEN-5316)", async () => {
      // The namespace-wide list is silent, so the `job_identity_mismatch`
      // branch above never sees this row and the exact-name lookup is the only
      // reader. The recorded NAME answers -- and answers for a DIFFERENT Job:
      // terminal, with a uid we never launched (a recreated Job, or the
      // BLO-28865 pre-change identity). This fails `terminalOrMissing`'s THIRD
      // conjunct, not its second, which is the whole point of the case: a
      // split that keys only on `!exact` labels it `job_not_terminal` and
      // reports a finished Job as a live one. The Job IS finished; the refusal
      // is an identity mismatch. Tests 1 and 2 both pass against that broken
      // split, so this is the case that distinguishes a correct three-way
      // attribution from a two-way one.
      const { reservation } = await seedTerminalRunWithLaunchedReservation();
      mockListManagedAgentJobs.mockResolvedValue(null);
      mockListAgentJobRunStatuses.mockResolvedValue(null);
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) => ({
        phase: "failed" as const,
        reason: null,
        message: null,
        name,
        uid: `${reservation!.jobUid}-rotated`,
      }));

      await expectStuckSkipReason(reservation!.id, "exact_job_identity_mismatch", () =>
        heartbeat.reapOrphanedRuns({ suppressDispatchAfterReap: true }));

      const persisted = await db
        .select()
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.id, reservation!.id))
        .then((rows) => rows[0]);
      // Fail-closed is still correct and still unchanged: a slot whose Job
      // identity we cannot vouch for is not ours to free. Only the label moved.
      expect(persisted?.releasedAt).toBeNull();
    });

    // BLO-21460 (Ally important 2): the three contracts this PR introduces that
    // no resource-release assertion can observe. Each is an argument-level or
    // control-flow property, so a refactor can drop any of them while every
    // "reservation released / lease expired" assertion above keeps passing:
    //   (a) promotion is withheld while the runtime is not quiesced, but the
    //       issue lock is still released — the two halves of the split at
    //       `releaseIssueExecutionAndPromote`;
    //   (b) each reconciler loop isolates a per-row failure instead of
    //       aborting the rest of that pass's backlog;
    //   (c) the freshness gauge — the arm
    //       PaperclipRuntimeResourceReconciliationStuck actually pages on —
    //       separates a measured 0 from a stale 0.

    async function seedDeferredSuccessorWake(input: {
      companyId: string;
      agentId: string;
      issueId: string;
    }) {
      const id = randomUUID();
      await db.insert(agentWakeupRequests).values({
        id,
        companyId: input.companyId,
        agentId: input.agentId,
        source: "timer",
        status: "deferred_issue_execution",
        payload: { issueId: input.issueId },
      });
      return id;
    }

    async function getWakeStatus(id: string) {
      return db
        .select({ status: agentWakeupRequests.status })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, id))
        .then((rows) => rows[0]?.status ?? null);
    }

    async function getIssueLocks(issueId: string) {
      return db
        .select({
          executionRunId: issues.executionRunId,
          checkoutRunId: issues.checkoutRunId,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
    }

    // The lease age is NOT parameterised here on purpose. Every caller wants
    // the default ~6-month-old lease; the PEN-3674 grace tests that do care
    // about the clock build their rows from `seedRunFixture` +
    // `seedEnvironmentLeaseFixture` directly, because they also need to vary
    // `acquiredAt` and `lastUsedAt` independently. A forwarding parameter here
    // had no callers.
    async function seedTerminalExternalRunWithLease() {
      const fixture = await seedRunFixture({
        adapterType: "claude_k8s",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const reservation = await seedLaunchedReservation({
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        runId: fixture.runId,
      });
      const { leaseId } = await seedEnvironmentLeaseFixture({
        companyId: fixture.companyId,
        runId: fixture.runId,
        issueId: fixture.issueId,
      });
      return { ...fixture, reservation, leaseId };
    }

    it("suppresses successor promotion while the external runtime is not quiesced, but still clears the issue execution lock", async () => {
      const { companyId, agentId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        processPid: null,
        processGroupId: null,
        agentStatus: "running",
        includeIssue: true,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      await seedEnvironmentLeaseFixture({ companyId, runId, issueId });
      const wakeId = await seedDeferredSuccessorWake({ companyId, agentId, issueId });
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );
      // The Job is gone but pods are unobservable, so quiescence is unproven.
      mockListManagedAgentPods.mockResolvedValue(null);

      await heartbeat.cancelRun(runId);

      // Both halves of the split matter and they pull in opposite directions:
      // retaining the lock would strand the issue with no execution path, while
      // promoting a successor could start it against a slot whose runtime may
      // still be live.
      const locks = await getIssueLocks(issueId);
      expect(locks?.executionRunId).toBeNull();
      expect(locks?.checkoutRunId).toBeNull();
      expect(await getWakeStatus(wakeId)).toBe("deferred_issue_execution");
      expect((await getReservation(runId))?.state).toBe("release_pending");
    });

    it("promotes the deferred successor once runtime quiescence is confirmed", async () => {
      const { companyId, agentId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        processPid: null,
        processGroupId: null,
        agentStatus: "running",
        includeIssue: true,
      });
      const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
      await seedEnvironmentLeaseFixture({ companyId, runId, issueId });
      const wakeId = await seedDeferredSuccessorWake({ companyId, agentId, issueId });
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );
      // Sole difference from the test above: pods are observable and none
      // belong to this run. That is what makes `suppressPromotion` load-bearing
      // rather than promotion simply being broken on this path.
      mockListManagedAgentPods.mockResolvedValue([]);

      await heartbeat.cancelRun(runId);

      expect(await getWakeStatus(wakeId)).not.toBe("deferred_issue_execution");
      expect((await getReservation(runId))?.state).toBe("released");
    });

    // ---------------------------------------------------------------------
    // BLO-32052: the orphaned-lease sweep gated on `activeRunExecutions`,
    // which is an in-memory Set that `executeRun` never clears when its await
    // does not resolve. That turned a one-pass deferral into a permanent
    // quarantine: measured in production, two single-slot agents were locked
    // out of external-runtime work for 77h and 49h against a worker up 6.6
    // days. The reaper's main loop already carried the external-lifecycle
    // bypass; this loop did not. (The sibling reservation sweep has the same
    // defect and is fixed separately by PEN-3640 / #2137.) Attribution: the
    // 77h/49h figures evidence the shared `activeRunExecutions` defect class,
    // not this sweep alone. External-runtime slot capacity is gated by the
    // reservation row (`ACTIVE_RUNTIME_SLOT_CONSTRAINT`), so the slot lockout
    // they measure clears with #2137; this PR clears the environment-lease
    // half. The measured symptom needs both.
    // ---------------------------------------------------------------------
    it("releases an orphaned external-lifecycle lease whose executor is wedged in activeRunExecutions (BLO-32052)", async () => {
      const { runId, leaseId, reservation } = await seedTerminalExternalRunWithLease();
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );
      mockListManagedAgentPods.mockResolvedValue([]);
      heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

      await expect(heartbeat.reconcileOrphanedEnvironmentLeases()).resolves.toBe(1);

      expect((await getLease(leaseId))?.status).toBe("failed");
    });

    it("still defers to an in-process executor for a LOCAL adapter lease (BLO-32052 negative control)", async () => {
      // The guard was narrowed, not deleted, and this is the half that proves
      // it. A local run has no Job to re-verify against, so in-process
      // ownership really is the only liveness signal and must still win. If
      // this passes with the external-lifecycle test above also passing, the
      // predicate genuinely discriminates rather than voting one way for
      // everything.
      const { companyId, runId, issueId } = await seedRunFixture({
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId, issueId });
      mockListManagedAgentPods.mockResolvedValue([]);
      heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

      await expect(heartbeat.reconcileOrphanedEnvironmentLeases()).resolves.toBe(0);

      expect((await getLease(leaseId))?.status).toBe("active");
    });

    // ---------------------------------------------------------------------
    // PEN-3674: the launch-window grace. BLO-32052 above narrowed the
    // `activeRunExecutions` guard so external-lifecycle runs fall through to
    // the quiescence probe. That is what unwedges the multi-day strands — and
    // it is also what exposes the window these three tests pin, because the
    // probe is fail-closed against an UNOBSERVABLE runtime but not against a
    // NOT-YET-EXISTENT one. A lease is acquired before the Job is created, so
    // a cancel racing its own launch presents with no reservation jobName and
    // no pods, and both probe arms report "quiesced" for a runtime still on
    // its way up.
    // ---------------------------------------------------------------------
    it("keeps a freshly-acquired external-lifecycle lease that the quiescence probe would call quiesced (PEN-3674)", async () => {
      // No reservation is seeded, so there is no jobName: exactly the pre-Job
      // window. Pods are observable and empty — NOT null — so the probe's
      // fail-closed arm is not what retains this lease. Without the grace both
      // arms pass and the sweep releases a lease whose Job is about to start.
      const { companyId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const { leaseId } = await seedEnvironmentLeaseFixture({
        companyId,
        runId,
        issueId,
        acquiredAt: new Date(Date.now() - 60_000),
      });
      mockListManagedAgentPods.mockResolvedValue([]);

      await expect(heartbeat.reconcileOrphanedEnvironmentLeases()).resolves.toBe(0);

      expect((await getLease(leaseId))?.status).toBe("active");
      // The grace must short-circuit BEFORE the probe, not merely override its
      // verdict: the probe sleeps between attempts, so a sweep that still ran
      // it would pay that cost on every pass for every launching run.
      expect(mockListManagedAgentPods).not.toHaveBeenCalled();
    });

    it("still releases an external-lifecycle lease once it is past the launch grace (PEN-3674)", async () => {
      // The other half of the discrimination. Same fixture shape as the test
      // above and the same empty-pod probe result — only the lease age
      // differs, so a grace that simply never released anything fails here.
      // Age is set explicitly rather than inherited from the fixture default,
      // which clears the grace only by an accident of the calendar.
      const { companyId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const { leaseId } = await seedEnvironmentLeaseFixture({
        companyId,
        runId,
        issueId,
        acquiredAt: new Date(Date.now() - 6 * 60 * 60 * 1000),
      });
      mockListManagedAgentPods.mockResolvedValue([]);

      await expect(heartbeat.reconcileOrphanedEnvironmentLeases()).resolves.toBe(1);

      expect((await getLease(leaseId))?.status).toBe("failed");
    });

    it("defers on a refreshed last_used_at even when acquired_at is long past the grace (PEN-3674)", async () => {
      // The Ally #2179 remedy. `acquired_at` NEVER moves after the lease is
      // taken, but `updateLeaseMetadata` bumps `last_used_at` when realization
      // metadata is persisted mid-setup — so a run still in setup can carry an
      // ancient `acquired_at` and a seconds-old touch. Keying the grace on
      // `acquired_at` alone would release that lease out from under a live
      // setup; keying on the newer of the two defers it.
      //
      // This is the discriminating case, and it is deliberately the SAME 6h
      // acquisition the test directly above proves is released when it is the
      // only clock. Only the 60s-old touch can hold this lease, so a
      // regression that drops the `last_used_at` arm fails here and nowhere
      // else.
      const { companyId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const { leaseId } = await seedEnvironmentLeaseFixture({
        companyId,
        runId,
        issueId,
        acquiredAt: new Date(Date.now() - 6 * 60 * 60 * 1000),
        lastUsedAt: new Date(Date.now() - 60_000),
      });
      mockListManagedAgentPods.mockResolvedValue([]);

      await expect(heartbeat.reconcileOrphanedEnvironmentLeases()).resolves.toBe(0);

      expect((await getLease(leaseId))?.status).toBe("active");
      // Same short-circuit requirement as the first grace test: deferring must
      // not cost the probe's bounded retry on every pass.
      expect(mockListManagedAgentPods).not.toHaveBeenCalled();
    });

    it("applies the launch grace per run against its NEWEST lease (PEN-3674)", async () => {
      // `releaseEnvironmentLeasesForRun` is per-run and all-or-nothing, so one
      // run holding an old lease AND a fresh one must be deferred whole. A
      // sweep that keyed on the oldest lease — the field the orphan-age gauge
      // reports — would release both and take the fresh one with it.
      const { companyId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const old = await seedEnvironmentLeaseFixture({
        companyId,
        runId,
        issueId,
        acquiredAt: new Date(Date.now() - 6 * 60 * 60 * 1000),
      });
      const fresh = await seedEnvironmentLeaseFixture({
        companyId,
        runId,
        issueId,
        acquiredAt: new Date(Date.now() - 60_000),
      });
      mockListManagedAgentPods.mockResolvedValue([]);

      await expect(heartbeat.reconcileOrphanedEnvironmentLeases()).resolves.toBe(0);

      expect((await getLease(old.leaseId))?.status).toBe("active");
      expect((await getLease(fresh.leaseId))?.status).toBe("active");
    });

    it("does not apply the launch grace to a LOCAL adapter lease (PEN-3674 negative control)", async () => {
      // The grace is scoped to the arm BLO-32052 opened. A local run is still
      // governed by in-process ownership, and with nothing in
      // `activeRunExecutions` a fresh local lease must still release — so the
      // grace discriminates on adapter type rather than deferring everything
      // young.
      const { companyId, runId, issueId } = await seedRunFixture({
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const { leaseId } = await seedEnvironmentLeaseFixture({
        companyId,
        runId,
        issueId,
        acquiredAt: new Date(Date.now() - 60_000),
      });
      mockListManagedAgentPods.mockResolvedValue([]);

      await expect(heartbeat.reconcileOrphanedEnvironmentLeases()).resolves.toBe(1);

      expect((await getLease(leaseId))?.status).toBe("failed");
    });

    it("falls back to the pod arm alone once the reservation is released, and is fail-closed there (BLO-32052)", async () => {
      // The production-reachable shape on the `reapOrphanedRuns` path, and the
      // one the two tests above do NOT cover: they seed a launched reservation,
      // so `confirmStaleKilledJobQuiesced` finds a live `jobName` and the Job
      // arm does the work. The probe sources its name from
      // `getActiveExternalRuntimeReservation` (filtered `released_at IS NULL`),
      // and the sibling reservation sweep runs first in the real pass. Until
      // PEN-3640 / #2137 lands, that sweep still skips a wedged run, so its
      // reservation is not released first and the Job arm is still live for
      // it. Once #2137 removes that guard, the sweep has usually just released
      // the row, `jobName` is null, and `listManagedAgentPods` is the ONLY
      // thing deciding. That is the state this path must rest on, so the
      // fail-closed `pods !== null` arm is pinned here rather than assumed.
      //
      // No reservation is seeded at all, which is the same observable state as
      // one already released.
      const { companyId, runId, issueId } = await seedRunFixture({
        adapterType: "claude_k8s",
        runStatus: "failed",
        processPid: null,
        processGroupId: null,
        includeIssue: true,
      });
      const { leaseId } = await seedEnvironmentLeaseFixture({ companyId, runId, issueId });
      heartbeat.__test_unsafelyTrackActiveRunExecution(runId);

      // Arm 1 — kube unreadable. Quiescence is unproven, so the lease is KEPT.
      mockListManagedAgentPods.mockResolvedValue(null);
      await expect(heartbeat.reconcileOrphanedEnvironmentLeases()).resolves.toBe(0);
      expect((await getLease(leaseId))?.status).toBe("active");
      // Pins "only the pod arm evaluates": with no active reservation there is
      // no job name to probe, so the Job arm must not have run.
      expect(mockReadAgentJobRunStatusByName).not.toHaveBeenCalled();

      // Arm 2 — same fixture, pods now observable and empty. Proven quiesced,
      // so the lease is released. Without this half, arm 1 would also pass on a
      // sweep that never releases anything.
      mockListManagedAgentPods.mockResolvedValue([]);
      await expect(heartbeat.reconcileOrphanedEnvironmentLeases()).resolves.toBe(1);
      expect((await getLease(leaseId))?.status).toBe("failed");
    });

    it("lease sweep isolates a per-row probe failure and still releases the other row", async () => {
      const failing = await seedTerminalExternalRunWithLease();
      const healthy = await seedTerminalExternalRunWithLease();
      // Exactly one row's quiescence probe rejects. The sweep's SELECT has no
      // ORDER BY, so this is deliberately order-independent: whichever row is
      // visited first, isolation means the other one still drains. A single-row
      // failure fixture cannot distinguish "isolated" from "aborted on the
      // first row" — both leave the one lease unreleased.
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) => {
        if (name === failing.reservation.jobName) {
          throw new Error("kube API rejected for this row");
        }
        if (name === healthy.reservation.jobName) {
          return { phase: "missing" as const, reason: "NotFound" as const, name };
        }
        return null;
      });
      mockListManagedAgentPods.mockResolvedValue([]);

      // Without the per-row try/catch this rejects rather than returning, which
      // is also how the throw used to escape reapOrphanedRuns and skip the
      // later kube-independent stages of the tick.
      await expect(heartbeat.reconcileOrphanedEnvironmentLeases()).resolves.toBe(1);
      // A released lease inherits its run's terminal status, so "failed" here
      // is the released state for these `runStatus: "failed"` fixtures (same
      // convention as "releases an orphaned external lease only after Job and
      // pod quiescence is confirmed" above); "active" is the retained one.
      expect((await getLease(healthy.leaseId))?.status).toBe("failed");
      expect((await getLease(failing.leaseId))?.status).toBe("active");
    });

    it("reservation sweep isolates a per-row probe failure, releases the other row, and clears the freshness gauge", async () => {
      const failing = await seedTerminalExternalRunWithLease();
      const healthy = await seedTerminalExternalRunWithLease();
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) => {
        if (name === failing.reservation.jobName) {
          throw new Error("kube API rejected for this row");
        }
        if (name === healthy.reservation.jobName) {
          return { phase: "missing" as const, reason: "NotFound" as const, name };
        }
        return null;
      });
      mockListManagedAgentPods.mockResolvedValue([]);

      await heartbeat.reapOrphanedRuns();

      expect((await getReservation(healthy.runId))?.state).toBe("released");
      // The failing row is left un-drained. Asserted as "not released" rather
      // than against a specific pre-release state: these fixtures are seeded
      // already-terminal, so the migration-0128 trigger that would flip the
      // reservation to `release_pending` on a run transition never fired, and
      // the row is still `launched` — the sweep picks it up either way via the
      // BLO-18995 identified-reservation branch.
      const failingReservation = await getReservation(failing.runId);
      expect(failingReservation?.state).not.toBe("released");
      expect(failingReservation?.releasedAt).toBeNull();
      // A partial sweep must page. The backlog gauges cannot carry this on
      // their own: they are refreshed in a `finally`, so after a per-row
      // failure they report a truthful count that still reads healthy against
      // the `> 0` arms while reconciliation is in fact not draining.
      const metrics = await renderMetrics();
      expect(metrics.body).toMatch(
        /paperclip_orphaned_runtime_resource_metrics_refresh_success 0\b/,
      );
    });

    it("freshness gauge reads 1 after a sweep that completes with no per-row failures", async () => {
      const { runId, reservation } = await seedTerminalExternalRunWithLease();
      mockReadAgentJobRunStatusByName.mockImplementation(async (name) =>
        name === reservation.jobName
          ? { phase: "missing" as const, reason: "NotFound" as const, name }
          : null,
      );
      mockListManagedAgentPods.mockResolvedValue([]);

      await heartbeat.reapOrphanedRuns();

      expect((await getReservation(runId))?.state).toBe("released");
      // The measured-0 case. Paired with the test above, this is what makes the
      // gauge a freshness signal rather than a constant.
      const metrics = await renderMetrics();
      expect(metrics.body).toMatch(
        /paperclip_orphaned_runtime_resource_metrics_refresh_success 1\b/,
      );
    });
  });

  it("reaper deletes stale live external-lifecycle Jobs whose heartbeat run is already terminal", async () => {
    const stale = new Date(Date.now() - 6 * 60 * 1000);
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      runStatus: "failed",
      processPid: null,
      processGroupId: null,
      includeIssue: false,
      runErrorCode: "process_lost",
      runError: "Historical terminal run still has a live Job",
      lastOutputAt: stale,
    });
    const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
    mockListAgentJobRunStatuses.mockResolvedValueOnce(
      new Map([
        [runId, {
          phase: "active",
          reason: null,
          message: null,
          name: reservation.jobName,
          uid: reservation.jobUid,
        }],
      ]),
    );

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(1);
    expect(result.runIds).toEqual([runId]);
    expect(mockDeleteAgentJobsForRun).toHaveBeenCalledWith(expect.objectContaining({ runId }));

    const run = await heartbeat.getRun(runId);
    expect(run?.status).toBe("failed");
    expect(run?.errorCode).toBe("process_lost");
  });

  it("reaper deletes a live Job by run id when its create was never acknowledged", async () => {
    const stale = new Date(Date.now() - 6 * 60 * 1000);
    const { companyId, agentId, runId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      runStatus: "failed",
      includeIssue: false,
      runErrorCode: "k8s_job_create_failed",
      lastOutputAt: stale,
    });
    const expectedJobName = "agent-opencode-late-job";
    await seedPrelaunchReservation({
      companyId,
      agentId,
      runId,
      state: "launching",
      isolationMode: "shared",
      expectedJobName,
      reservedAt: stale,
    });
    mockListAgentJobRunStatuses.mockResolvedValueOnce(
      new Map([
        [runId, { phase: "active", reason: null, message: null, name: expectedJobName, uid: "late-uid" }],
      ]),
    );

    expect((await heartbeat.reapOrphanedRuns()).runIds).toEqual([runId]);
    expect(mockDeleteAgentJobsByRunId).toHaveBeenCalledWith(runId);
  });

  it("cancelRun does not cascade Job deletion for local adapters", async () => {
    const { runId } = await seedRunFixture({
      adapterType: "codex_local",
      agentStatus: "running",
      includeIssue: false,
    });

    const cancelled = await heartbeat.cancelRun(runId);
    expect(cancelled?.status).toBe("cancelled");
    expect(mockDeleteAgentJobsForRun).not.toHaveBeenCalled();
  });

  it("records operator interrupt cancellation metadata without changing terminal status", async () => {
    const { runId, issueId } = await seedRunFixture({
      agentStatus: "running",
      includeIssue: true,
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    const cancelled = await heartbeat.cancelRun(runId, "Interrupted by board comment", {
      errorCode: "operator_interrupted",
      resultJson: {
        operatorInterrupted: true,
        interruptionSource: "issue_comment_interrupt",
        interruptedIssueId: issueId,
      },
      eventMessage: "run interrupted by board comment",
      eventPayload: {
        issueId,
        source: "issue_comment_interrupt",
      },
    });

    expect(cancelled?.status).toBe("cancelled");
    expect(cancelled?.errorCode).toBe("operator_interrupted");
    expect(cancelled?.error).toBe("Interrupted by board comment");
    expect(cancelled?.resultJson).toMatchObject({
      stopReason: "cancelled",
      operatorInterrupted: true,
      interruptionSource: "issue_comment_interrupt",
      interruptedIssueId: issueId,
    });

    const events = await db
      .select()
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventType: "lifecycle",
      stream: "system",
      level: "warn",
      message: "run interrupted by board comment",
      payload: expect.objectContaining({
        issueId,
        source: "issue_comment_interrupt",
      }),
    });
  });

  it("releases the current slot and dispatches the next issue after an external-wait yield", async () => {
    const { companyId, agentId, runId, issueId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "running",
      includeIssue: true,
    });
    await seedLaunchedReservation({ companyId, agentId, runId });
    const monitorNextCheckAt = new Date("2099-12-01T12:00:00.000Z");
    await db
      .update(issues)
      .set({
        status: "in_review",
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [],
          monitor: {
            nextCheckAt: monitorNextCheckAt.toISOString(),
            scheduledBy: "assignee",
            kind: "external_service",
            serviceName: "github-actions",
            externalRef: "https://github.com/Blockcast/paperclip/pull/1234",
            gateSignals: ["pr:Blockcast/paperclip#1234:checks"],
          },
        },
        monitorNextCheckAt,
        monitorScheduledBy: "assignee",
        updatedAt: new Date(),
      })
      .where(eq(issues.id, issueId));

    const nextIssueId = randomUUID();
    const nextWakeupId = randomUUID();
    const nextRunId = randomUUID();
    await db.insert(issues).values({
      id: nextIssueId,
      companyId,
      title: "Next queued assignment",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 2,
      identifier: `NEXT-${nextIssueId.slice(0, 6)}`,
    });
    await db.insert(agentWakeupRequests).values({
      id: nextWakeupId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: nextIssueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: nextRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: nextWakeupId,
      contextSnapshot: { issueId: nextIssueId, wakeReason: "issue_assigned" },
      createdAt: new Date("2026-03-19T00:01:00.000Z"),
      updatedAt: new Date("2026-03-19T00:01:00.000Z"),
    });
    const deferredWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: deferredWakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_comment_added",
      payload: {
        issueId,
        _paperclipWakeContext: {
          issueId,
          wakeReason: "issue_comment_added",
        },
      },
      status: "deferred_issue_execution",
    });
    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: `agent-job-${runId.slice(0, 8)}`,
    });

    const yielded = await heartbeat.cancelRun(runId, "Yielded after persisting an external-service wait", {
      errorCode: "external_wait_yield",
      resultJson: {
        yieldedExternalWait: true,
        issueId,
        serviceName: "github-actions",
      },
      persistBeforeTerminate: true,
      repairTerminalRelease: true,
    });
    await waitForRunToSettle(heartbeat, nextRunId);

    expect(yielded).toMatchObject({
      status: "cancelled",
      errorCode: "external_wait_yield",
      resultJson: expect.objectContaining({
        yieldedExternalWait: true,
        issueId,
      }),
    });
    const waitingIssue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(waitingIssue).toMatchObject({
      status: "in_review",
      executionRunId: null,
      checkoutRunId: null,
      monitorNextCheckAt,
    });
    expect(waitingIssue?.executionPolicy).toMatchObject({
      monitor: {
        kind: "external_service",
        serviceName: "github-actions",
      },
    });

    const [nextRun, retiredDeferredWake, prematureFirstIssueRuns] = await Promise.all([
      heartbeat.getRun(nextRunId),
      db
        .select({ status: agentWakeupRequests.status })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, deferredWakeId))
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(and(
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          sql`${heartbeatRuns.id} <> ${runId}`,
        )),
    ]);
    expect(nextRun?.status).not.toBe("queued");
    expect(retiredDeferredWake?.status).toBe("cancelled");
    expect(prematureFirstIssueRuns).toHaveLength(0);
    expect(mockDeleteAgentJobsForRun).toHaveBeenCalledWith(expect.objectContaining({ runId }));
    expect(mockAdapterExecute).toHaveBeenCalledWith(expect.objectContaining({ runId: nextRunId }));

    const suppressedWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_comment_added",
      payload: { issueId },
      contextSnapshot: { issueId, wakeReason: "issue_comment_added" },
    });
    expect(suppressedWake).toBeNull();
    const postReleaseFirstIssueRuns = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
        sql`${heartbeatRuns.id} <> ${runId}`,
      ));
    expect(postReleaseFirstIssueRuns).toHaveLength(0);

    const synchronizedWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "github_pr_synchronized",
      payload: { issueId },
      contextSnapshot: { issueId, wakeReason: "github_pr_synchronized" },
    });
    expect(synchronizedWake).not.toBeNull();
    const resumedFirstIssueRuns = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
        sql`${heartbeatRuns.id} <> ${runId}`,
      ));
    expect(resumedFirstIssueRuns).toHaveLength(1);
    await waitForRunToSettle(heartbeat, resumedFirstIssueRuns[0]!.id);
  });

  it("reaps and repairs the issue slot when exact external-wait Job deletion is delayed", async () => {
    const { companyId, agentId, runId, issueId } = await seedRunFixture({
      adapterType: "opencode_k8s",
      agentStatus: "running",
      includeIssue: true,
    });
    const reservation = await seedLaunchedReservation({ companyId, agentId, runId });
    const monitorNextCheckAt = new Date("2099-12-01T12:00:00.000Z");
    await db
      .update(issues)
      .set({
        status: "in_review",
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [],
          monitor: {
            nextCheckAt: monitorNextCheckAt.toISOString(),
            scheduledBy: "assignee",
            kind: "external_service",
            serviceName: "github-actions",
          },
        },
        monitorNextCheckAt,
        monitorScheduledBy: "assignee",
        updatedAt: new Date(),
      })
      .where(eq(issues.id, issueId));
    mockDeleteAgentJobsForRun.mockResolvedValueOnce("mismatch");

    const yielded = await heartbeat.cancelRun(runId, "Yielded after persisting an external-service wait", {
      errorCode: "external_wait_yield",
      persistBeforeTerminate: true,
      repairTerminalRelease: true,
    });

    const [waitingIssue, activeReservation, cancelledRun] = await Promise.all([
      db
        .select({ executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null),
      db
        .select({ state: externalRuntimeReservations.state })
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.id, reservation.id))
        .then((rows) => rows[0] ?? null),
      heartbeat.getRun(runId),
    ]);
    expect(waitingIssue).toEqual({ executionRunId: runId, checkoutRunId: runId });
    expect(activeReservation?.state).toBe("release_pending");
    expect(cancelledRun).toMatchObject({ status: "cancelled", errorCode: "external_wait_yield" });
    expect(yielded).toMatchObject({ status: "cancelled", errorCode: "external_wait_yield" });

    const terminalWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "github_check_suite_completed",
      payload: { issueId },
      contextSnapshot: { issueId, wakeReason: "github_check_suite_completed" },
    });
    expect(terminalWake).toBeNull();
    const deferredTerminalWake = await db
      .select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.agentId, agentId),
        eq(agentWakeupRequests.status, "deferred_issue_execution"),
      ));
    expect(deferredTerminalWake).toHaveLength(1);

    mockReadAgentJobRunStatusByName.mockResolvedValueOnce({
      phase: "missing",
      reason: "NotFound",
      name: reservation.jobName,
    });
    await heartbeat.reapOrphanedRuns();
    const resumedRuns = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
        sql`${heartbeatRuns.id} <> ${runId}`,
      ));
    expect(resumedRuns).toHaveLength(1);
    await waitForRunToSettle(heartbeat, resumedRuns[0]!.id);

    const [repairedIssue, repairedReservation, lifecycleEvents] = await Promise.all([
      db
        .select({ executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null),
      db
        .select({ state: externalRuntimeReservations.state })
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.id, reservation.id))
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: heartbeatRunEvents.id })
        .from(heartbeatRunEvents)
        .where(and(
          eq(heartbeatRunEvents.runId, runId),
          eq(heartbeatRunEvents.message, "run cancelled"),
        )),
    ]);
    expect(repairedIssue).toEqual({ executionRunId: null, checkoutRunId: null });
    expect(repairedReservation?.state).toBe("released");
    expect(lifecycleEvents).toHaveLength(1);
    expect(mockDeleteAgentJobsForRun).toHaveBeenCalledTimes(1);
  });

  it("dispatches assigned todo work with no prior run as a normal assignment wake", async () => {
    const { companyId, agentId, issueId } = await seedAssignedTodoNoRunFixture();

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.assignmentDispatched).toBe(1);
    expect(result.dispatchRequeued).toBe(0);
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const wakeups = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toMatchObject({
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: expect.objectContaining({
        issueId,
        mutation: "assigned_todo_liveness_dispatch",
      }),
    });
    expect(wakeups[0]?.payload as Record<string, unknown>).not.toHaveProperty("modelProfile");

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.retryOfRunId).toBeNull();
    expect(runs[0]?.contextSnapshot).toMatchObject({
      issueId,
      taskId: issueId,
      wakeReason: "issue_assigned",
      source: "issue.assigned_todo_liveness_dispatch",
    });
    expect(runs[0]?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");
    expect((runs[0]?.contextSnapshot as Record<string, unknown>)?.retryReason).toBeUndefined();

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("todo");

    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);
    await expect(sourceBlockerIssueIds(companyId, issueId)).resolves.toEqual([]);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);

    if (runs[0]?.id) {
      await waitForRunToSettle(heartbeat, runs[0].id);
    }
  });

  it("caps assignment recovery per agent and skips issues with live execution locks", async () => {
    const { companyId, agentId, issueId } = await seedAssignedTodoNoRunFixture({
      agentStatus: "running",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const activeRunId = randomUUID();
    const secondAgentId = randomUUID();
    const secondActiveRunId = randomUUID();
    const lockedIssueId = randomUUID();
    const additionalIssueIds = Array.from(
      { length: ISSUE_ASSIGNMENT_RECOVERY_PER_AGENT_SWEEP_LIMIT + 1 },
      () => randomUUID(),
    );
    const secondAgentIssueIds = Array.from(
      { length: ISSUE_ASSIGNMENT_RECOVERY_PER_AGENT_SWEEP_LIMIT + 1 },
      () => randomUUID(),
    );

    await db
      .update(agents)
      .set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } })
      .where(eq(agents.id, agentId));

    await db.insert(agents).values({
      id: secondAgentId,
      companyId,
      name: "SecondCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
      permissions: {},
    });

    await db.insert(heartbeatRuns).values([
      {
        id: activeRunId,
        companyId,
        agentId,
        invocationSource: "automation",
        status: "running",
        startedAt: new Date(),
        contextSnapshot: {},
      },
      {
        id: secondActiveRunId,
        companyId,
        agentId: secondAgentId,
        invocationSource: "automation",
        status: "running",
        startedAt: new Date(),
        contextSnapshot: {},
      },
    ]);
    await db.insert(issues).values([
      ...additionalIssueIds.map((id, index) => ({
        id,
        companyId,
        title: `Recovery candidate ${index + 2}`,
        status: "todo" as const,
        priority: "medium" as const,
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
        issueNumber: index + 2,
        identifier: `${issuePrefix}-${index + 2}`,
      })),
      {
        id: lockedIssueId,
        companyId,
        title: "Already running recovery candidate",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
        executionRunId: activeRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
        issueNumber: additionalIssueIds.length + 2,
        identifier: `${issuePrefix}-${additionalIssueIds.length + 2}`,
      },
      ...secondAgentIssueIds.map((id, index) => ({
        id,
        companyId,
        title: `Second-agent recovery candidate ${index + 1}`,
        status: "todo" as const,
        priority: "medium" as const,
        assigneeAgentId: secondAgentId,
        responsibleUserId: "responsible-user",
        issueNumber: additionalIssueIds.length + index + 3,
        identifier: `${issuePrefix}-${additionalIssueIds.length + index + 3}`,
      })),
    ]);

    await Promise.all([
      heartbeat.reconcileStrandedAssignedIssues(),
      heartbeat.reconcileStrandedAssignedIssues(),
    ]);

    const firstAgentQueuedRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "queued")));
    expect(firstAgentQueuedRuns).toHaveLength(ISSUE_ASSIGNMENT_RECOVERY_PER_AGENT_SWEEP_LIMIT);
    expect(firstAgentQueuedRuns.every((run) => run.contextSnapshot &&
      (run.contextSnapshot as Record<string, unknown>).issueId !== lockedIssueId)).toBe(true);
    const secondAgentQueuedRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, secondAgentId), eq(heartbeatRuns.status, "queued")));
    expect(secondAgentQueuedRuns).toHaveLength(ISSUE_ASSIGNMENT_RECOVERY_PER_AGENT_SWEEP_LIMIT);

    const candidateRows = await db
      .select({ id: issues.id, executionRunId: issues.executionRunId })
      .from(issues)
      .where(inArray(issues.id, [issueId, ...additionalIssueIds, ...secondAgentIssueIds]));
    expect(candidateRows).toHaveLength(additionalIssueIds.length + secondAgentIssueIds.length + 1);
    expect(candidateRows.every((issue) => issue.executionRunId === null)).toBe(true);

    const lockedIssue = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, lockedIssueId))
      .then((rows) => rows[0] ?? null);
    expect(lockedIssue?.executionRunId).toBe(activeRunId);
  });

  it("expires abandoned assignment recovery reservations before applying the per-agent cap", async () => {
    const { companyId, agentId } = await seedAssignedTodoNoRunFixture({
      agentStatus: "running",
    });
    const oldReservationTime = new Date(Date.now() - 2 * 60 * 60_000);
    await db.insert(agentWakeupRequests).values(
      Array.from({ length: ISSUE_ASSIGNMENT_RECOVERY_PER_AGENT_SWEEP_LIMIT }, () => ({
        companyId,
        agentId,
        source: "automation" as const,
        triggerDetail: "system",
        reason: "issue_assignment_recovery_capacity_reservation",
        status: "assignment_recovery_capacity_reserved",
        createdAt: oldReservationTime,
        updatedAt: oldReservationTime,
      })),
    );

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.assignmentDispatched).toBe(1);
    const recoveryRuns = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(recoveryRuns).toHaveLength(1);
    const staleReservations = await db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.status, "assignment_recovery_capacity_reserved"));
    expect(staleReservations).toHaveLength(0);
  });

  it("does not duplicate initial assigned todo dispatch when a queued wake already exists", async () => {
    const { companyId, agentId, issueId } = await seedAssignedTodoNoRunFixture();
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId, mutation: "assigned_todo_liveness_dispatch" },
      status: "queued",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.assignmentDispatched).toBe(0);
    expect(result.dispatchRequeued).toBe(0);
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.issueIds).toEqual([]);

    const wakeups = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeups).toHaveLength(1);
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(0);
  });

  // BLO-3220 double-dispatch fix: two wakeup paths can each insert a queued
  // heartbeat_run for the same (agent, issue) on the same tick (user-clicked
  // Retry + scheduled tick + dependency fanout, etc.). Pre-fix, the dispatcher
  // claimed and dispatched both; the second lost the k8s Job creation race
  // and surfaced as `Concurrent run blocked: orphaned Job ...` in the UI.
  it("collapses duplicate queued runs for the same (agent, issue) to one dispatch", async () => {
    const { companyId, agentId, issueId } = await seedAssignedTodoNoRunFixture();
    const olderRunId = randomUUID();
    const newerRunId = randomUUID();
    const olderWakeupId = randomUUID();
    const newerWakeupId = randomUUID();
    const olderTime = new Date(Date.now() - 1_000);
    const newerTime = new Date();

    await db.insert(agentWakeupRequests).values([
      {
        id: olderWakeupId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "first",
        reason: "issue_assigned",
        payload: { issueId },
        status: "queued",
      },
      {
        id: newerWakeupId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "second",
        reason: "issue_assigned",
        payload: { issueId },
        status: "queued",
      },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        id: olderRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "first",
        status: "queued",
        wakeupRequestId: olderWakeupId,
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
        createdAt: olderTime,
        updatedAt: olderTime,
      },
      {
        id: newerRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "second",
        status: "queued",
        wakeupRequestId: newerWakeupId,
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
        createdAt: newerTime,
        updatedAt: newerTime,
      },
    ]);

    // BLO-46812: the landed cancel must be counted exactly once.
    const readSuppressed = async () => {
      const { body } = await renderMetrics();
      const m = body.match(/^paperclip_heartbeat_duplicate_dispatch_suppressed_total (\S+)$/m);
      return Number(m?.[1]);
    };
    const suppressedBefore = await readSuppressed();

    await heartbeat.resumeQueuedRuns();
    await waitForRunToSettle(heartbeat, olderRunId);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .orderBy(asc(heartbeatRuns.createdAt));

    const winner = runs.find((r) => r.id === olderRunId);
    const loser = runs.find((r) => r.id === newerRunId);
    expect((await readSuppressed()) - suppressedBefore).toBe(1);
    // Older row wins per startNextQueuedRunForAgent's createdAt-ASC tie-break.
    // We only assert the winner was claimed past `queued` — the dedupe gate's
    // job is to ensure exactly one row leaves the queued state per (agent,
    // issue). Where the winner's mocked-adapter run ultimately lands is
    // executeRun-setup territory covered by other tests.
    //
    // Don't assert `runs.length` (BLO-6119): the file-level mock-adapter
    // response includes `summary`, which makes `isProductiveSuccessfulRun`
    // true on the winner's completion. That fires `handleSuccessfulRunHandoff`
    // and `finalizeIssueCommentPolicy` (wakeReason was issue_assigned with
    // no comment posted by the mock) as fire-and-forget corrective wakes,
    // each of which can enqueue a 3rd row before the test reads the table.
    // Per-row assertions on (winner, loser) independently of total count is
    // the proven pattern from 6a056f8f. Local repro is flaky (passes ~50%
    // of runs); CI surfaces it more consistently.
    expect(winner).toBeDefined();
    expect(loser).toBeDefined();
    expect(winner?.status).not.toBe("queued");
    expect(winner?.status).not.toBe("cancelled");
    expect(loser?.status).toBe("cancelled");
    expect(loser?.errorCode).toBe("duplicate_dispatch_suppressed");
    expect(loser?.error).toContain("sibling run is already dispatched");
    expect(loser?.resultJson).toMatchObject({
      stopReason: "duplicate_dispatch_suppressed",
      timeoutSource: "duplicate_dispatch_gate",
      timeoutFired: false,
    });

    const loserWakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, newerWakeupId))
      .then((rows) => rows[0] ?? null);
    expect(loserWakeup?.status).toBe("skipped");
  });

  // PEN-6407. The gate above is keyed on the ISSUE and was blind to WHY each
  // run was woken, so a `github_*` webhook wake was cancelled because an
  // unrelated `issue_commented` run happened to hold the row. Measured over
  // `heartbeat_runs`: 22 of 23 such kills on 2026-11-06 had a non-github
  // incumbent, and all 9 github wakes on `Blockcast/paperclip#3452` died this
  // way across a 3h24m review strand.
  //
  // A webhook delivery is the only carrier of its event — there is no
  // successor wake to re-read it from — so the cross-class case must survive
  // the hold rather than be destroyed by it.
  it("defers a github wake arriving against a non-github incumbent instead of cancelling it", async () => {
    const { companyId, agentId, issueId } = await seedAssignedTodoNoRunFixture();
    const incumbentRunId = randomUUID();
    const webhookRunId = randomUUID();
    const incumbentWakeupId = randomUUID();
    const webhookWakeupId = randomUUID();
    const incumbentTime = new Date(Date.now() - 1_000);
    const webhookTime = new Date();

    await db.insert(agentWakeupRequests).values([
      {
        id: incumbentWakeupId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "comment",
        reason: "issue_commented",
        payload: { issueId },
        status: "queued",
      },
      {
        id: webhookWakeupId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "webhook",
        reason: "github_pr_review_requested",
        payload: { issueId },
        status: "queued",
      },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        id: incumbentRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "comment",
        status: "queued",
        wakeupRequestId: incumbentWakeupId,
        contextSnapshot: { issueId, wakeReason: "issue_commented" },
        createdAt: incumbentTime,
        updatedAt: incumbentTime,
      },
      {
        id: webhookRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "webhook",
        status: "queued",
        wakeupRequestId: webhookWakeupId,
        contextSnapshot: { issueId, wakeReason: "github_pr_review_requested" },
        createdAt: webhookTime,
        updatedAt: webhookTime,
      },
    ]);

    const readSuppressed = async () => {
      const { body } = await renderMetrics();
      const m = body.match(/^paperclip_heartbeat_duplicate_dispatch_suppressed_total (\S+)$/m);
      return Number(m?.[1]);
    };
    const suppressedBefore = await readSuppressed();

    await heartbeat.resumeQueuedRuns();
    await waitForRunToSettle(heartbeat, incumbentRunId);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .orderBy(asc(heartbeatRuns.createdAt));

    const incumbent = runs.find((r) => r.id === incumbentRunId);
    const deferred = runs.find((r) => r.id === webhookRunId);
    expect(incumbent).toBeDefined();
    expect(deferred).toBeDefined();
    expect(incumbent?.status).not.toBe("queued");
    expect(incumbent?.status).not.toBe("cancelled");

    // The assertion is that the EVENT SURVIVED, not that the row sat still.
    // Deferring means leaving it `queued`; the incumbent's completion then
    // calls startNextQueuedRunForAgent again, which may legitimately claim it
    // before this read. Pinning an exact status here would be asserting a race.
    expect(deferred?.status).not.toBe("cancelled");
    expect(deferred?.errorCode).not.toBe("duplicate_dispatch_suppressed");
    expect(await readSuppressed()).toBe(suppressedBefore);

    // The wake must not be retired either: `skipped` is what the cancel path
    // writes, and a skipped wakeup is how the delivery becomes unrecoverable.
    const deferredWakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, webhookWakeupId))
      .then((rows) => rows[0] ?? null);
    expect(deferredWakeup?.status).not.toBe("skipped");
  });

  // PEN-6407 review follow-up. The deferral leaves the row `queued`, and a
  // queued row is the FIRST coalesce target (`sameScopeQueuedRun` heads the
  // `??` chain in `enqueueWakeup`). `mergeCoalescedContextSnapshot` spreads
  // `{...existing, ...incoming}`, so without a sticky marker the next
  // `issue_commented` wake overwrites `wakeReason` and the webhook is cancelled
  // as an ordinary duplicate on the following pass — the #3452 outcome, through
  // a second door. That is the NORMAL case on this strand, not an unlucky one:
  // the hold is long precisely because comments keep arriving.
  it("keeps github provenance when a comment wake coalesces onto a deferred github row", async () => {
    const { companyId, agentId, issueId } = await seedAssignedTodoNoRunFixture();
    const webhookRunId = randomUUID();
    const webhookWakeupId = randomUUID();

    await db.insert(agentWakeupRequests).values({
      id: webhookWakeupId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "webhook",
      reason: "github_pr_review_requested",
      payload: { issueId },
      status: "queued",
    });

    await db.insert(heartbeatRuns).values({
      id: webhookRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "webhook",
      status: "queued",
      wakeupRequestId: webhookWakeupId,
      contextSnapshot: {
        issueId,
        wakeReason: "github_pr_review_requested",
        githubPrNumber: 3452,
        githubRepoFullName: "Blockcast/paperclip",
      },
      createdAt: new Date(Date.now() - 1_000),
      updatedAt: new Date(Date.now() - 1_000),
    });

    // The real enqueue path, not a hand-built merge: this is the seam where a
    // unit test on mergeCoalescedContextSnapshot can pass while the wiring is
    // wrong.
    await heartbeat.enqueueWakeup(agentId, {
      source: "assignment",
      triggerDetail: "comment",
      reason: "issue_commented",
      payload: { issueId },
      contextSnapshot: { issueId, wakeReason: "issue_commented" },
    });

    const row = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, webhookRunId))
      .then((rows) => rows[0] ?? null);
    expect(row).toBeDefined();

    const snapshot = (row?.contextSnapshot ?? {}) as Record<string, unknown>;
    // Proves the coalesce actually happened onto THIS row. Without this the
    // assertion below could pass simply because nothing touched the row.
    expect(snapshot.wakeReason).toBe("issue_commented");
    // …and that the github provenance survived it.
    expect(snapshot.carriesGithubWake).toBe(true);
  });

  // PEN-6407 control arm. The deferral above must not have disabled the gate:
  // a github wake arriving against a GITHUB incumbent is a same-class
  // duplicate, which is the case the guard was built for and should keep
  // collapsing. Without this, "nothing was cancelled" is equally consistent
  // with "the gate stopped working".
  it("still collapses a github wake arriving against a github incumbent", async () => {
    const { companyId, agentId, issueId } = await seedAssignedTodoNoRunFixture();
    const olderRunId = randomUUID();
    const newerRunId = randomUUID();
    const olderWakeupId = randomUUID();
    const newerWakeupId = randomUUID();
    const olderTime = new Date(Date.now() - 1_000);
    const newerTime = new Date();

    await db.insert(agentWakeupRequests).values([
      {
        id: olderWakeupId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "webhook-first",
        reason: "github_pr_review_requested",
        payload: { issueId },
        status: "queued",
      },
      {
        id: newerWakeupId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "webhook-second",
        reason: "github_pr_review_requested",
        payload: { issueId },
        status: "queued",
      },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        id: olderRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "webhook-first",
        status: "queued",
        wakeupRequestId: olderWakeupId,
        contextSnapshot: { issueId, wakeReason: "github_pr_review_requested" },
        createdAt: olderTime,
        updatedAt: olderTime,
      },
      {
        id: newerRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "webhook-second",
        status: "queued",
        wakeupRequestId: newerWakeupId,
        contextSnapshot: { issueId, wakeReason: "github_pr_review_requested" },
        createdAt: newerTime,
        updatedAt: newerTime,
      },
    ]);

    await heartbeat.resumeQueuedRuns();
    await waitForRunToSettle(heartbeat, olderRunId);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .orderBy(asc(heartbeatRuns.createdAt));

    const loser = runs.find((r) => r.id === newerRunId);
    expect(loser?.status).toBe("cancelled");
    expect(loser?.errorCode).toBe("duplicate_dispatch_suppressed");
  });

  it("defers external-lifecycle queued dispatch while a terminating k8s pod still holds the agent slot", async () => {
    const { companyId, agentId, issueId } = await seedAssignedTodoNoRunFixture({
      adapterType: "opencode_k8s",
    });
    const queuedWakeupId = randomUUID();
    const queuedRunId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: queuedWakeupId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: queuedWakeupId,
      contextSnapshot: { issueId },
      createdAt: new Date("2026-06-11T19:45:40.000Z"),
      updatedAt: new Date("2026-06-11T19:45:40.000Z"),
    });
    mockHasActiveJobForAgent.mockResolvedValueOnce(true);
    mockAdapterExecute.mockClear();

    await heartbeat.resumeQueuedRuns();

    const run = await heartbeat.getRun(queuedRunId);
    expect(mockHasActiveJobForAgent).toHaveBeenCalledWith(
      agentId,
      expect.objectContaining({ isRunTerminal: expect.any(Function) }),
    );
    expect(run?.status).toBe("queued");
    expect(mockAdapterExecute.mock.calls.some(([ctx]) => ctx.runId === queuedRunId)).toBe(false);
  });

  it("reaps orphaned k8s runs before dispatching queued work for the same issue", async () => {
    const stale = new Date(Date.now() - 16 * 60 * 1000);
    const { companyId, agentId, issueId, runId: orphanRunId } = await seedRunFixture({
      adapterType: "claude_k8s",
      agentStatus: "running",
      includeIssue: true,
      lastOutputAt: stale,
    });
    await seedAdapterInvokeEvent({ companyId, agentId, runId: orphanRunId });
    mockListLiveAgentJobRunIds.mockResolvedValueOnce(new Set());

    const queuedWakeupId = randomUUID();
    const queuedRunId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: queuedWakeupId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_continuation_needed",
      payload: { issueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: queuedWakeupId,
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_continuation_needed",
        retryReason: "issue_continuation_needed",
      },
      createdAt: new Date("2026-03-19T00:10:00.000Z"),
      updatedAt: new Date("2026-03-19T00:10:00.000Z"),
    });

    await heartbeat.resumeQueuedRuns();
    await waitForValue(async () => {
      const run = await heartbeat.getRun(queuedRunId);
      return run && run.status !== "queued" ? run : null;
    });

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    const orphanRun = runs.find((run) => run.id === orphanRunId);
    const queuedRun = runs.find((run) => run.id === queuedRunId);
    expect(orphanRun).toMatchObject({
      status: "failed",
      errorCode: "process_lost",
    });
    expect(queuedRun?.status).not.toBe("queued");
    expect(queuedRun?.errorCode).not.toBe("duplicate_dispatch_suppressed");
    await heartbeat.cancelRun(queuedRunId);
  });

  it("cancels a queued stale routine duplicate when another open issue owns the execution lock", async () => {
    const { companyId, agentId, issueId: duplicateIssueId } = await seedAssignedTodoNoRunFixture();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const ownerIssueId = randomUUID();
    const ownerRunId = randomUUID();
    const duplicateRunId = randomUUID();
    const duplicateWakeupId = randomUUID();
    const routineId = randomUUID();
    const dispatchFingerprint = "routine-dispatch-fingerprint";

    await db.insert(heartbeatRuns).values({
      id: ownerRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "owner",
      status: "queued",
      contextSnapshot: { issueId: ownerIssueId, wakeReason: "issue_assigned" },
    });

    await db.insert(issues).values({
      id: ownerIssueId,
      companyId,
      title: "Owner routine execution",
      status: "blocked",
      priority: "medium",
      assigneeAgentId: agentId,
      executionRunId: ownerRunId,
      originKind: "routine_execution",
      originId: routineId,
      originFingerprint: dispatchFingerprint,
      issueNumber: 2,
      identifier: `${issuePrefix}-2`,
    });

    await db
      .update(issues)
      .set({
        title: "Stale duplicate routine execution",
        status: "todo",
        assigneeAgentId: agentId,
        originKind: "routine_execution",
        originId: routineId,
        originFingerprint: dispatchFingerprint,
        executionRunId: null,
      })
      .where(eq(issues.id, duplicateIssueId));

    await db.insert(agentWakeupRequests).values({
      id: duplicateWakeupId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "duplicate",
      reason: "issue_assigned",
      payload: { issueId: duplicateIssueId },
      status: "queued",
      runId: duplicateRunId,
    });
    await db.insert(heartbeatRuns).values({
      id: duplicateRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "duplicate",
      status: "queued",
      wakeupRequestId: duplicateWakeupId,
      contextSnapshot: { issueId: duplicateIssueId, wakeReason: "issue_assigned" },
    });

    await heartbeat.__test_executeRunForTesting(duplicateRunId);

    const duplicateRun = await heartbeat.getRun(duplicateRunId);
    expect(duplicateRun).toMatchObject({
      status: "cancelled",
      errorCode: "routine_execution_duplicate_suppressed",
    });
    expect(duplicateRun?.resultJson).toMatchObject({
      stopReason: "routine_execution_duplicate_suppressed",
      timeoutSource: "routine_execution_duplicate_gate",
    });

    const duplicateWakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, duplicateWakeupId))
      .then((rows) => rows[0] ?? null);
    expect(duplicateWakeup?.status).toBe("skipped");

    const duplicateIssue = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, duplicateIssueId))
      .then((rows) => rows[0] ?? null);
    expect(duplicateIssue?.executionRunId).toBeNull();

    const ownerIssue = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, ownerIssueId))
      .then((rows) => rows[0] ?? null);
    expect(ownerIssue?.executionRunId).toBe(ownerRunId);
  });

  it("skips budget-blocked assigned todo work with no prior run and continues the sweep", async () => {
    const blocked = await seedAssignedTodoNoRunFixture();
    const unblocked = await seedAssignedTodoNoRunFixture();
    await db.insert(budgetPolicies).values({
      companyId: blocked.companyId,
      scopeType: "agent",
      scopeId: blocked.agentId,
      metric: "billed_cents",
      windowKind: "calendar_month_utc",
      amount: 1,
      hardStopEnabled: true,
      isActive: true,
    });
    await db.insert(costEvents).values({
      companyId: blocked.companyId,
      agentId: blocked.agentId,
      issueId: blocked.issueId,
      provider: "test",
      biller: "test",
      billingType: "tokens",
      model: "test-model",
      costCents: 1,
      occurredAt: new Date(),
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.assignmentDispatched).toBe(1);
    expect(result.dispatchRequeued).toBe(0);
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.issueIds).toEqual([unblocked.issueId]);

    const blockedWakeups = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, blocked.agentId));
    expect(blockedWakeups).toHaveLength(0);
    const blockedRuns = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, blocked.agentId));
    expect(blockedRuns).toHaveLength(0);

    const blockedIssue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, blocked.issueId))
      .then((rows) => rows[0] ?? null);
    expect(blockedIssue?.status).toBe("todo");

    const unblockedWakeups = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, unblocked.agentId));
    expect(unblockedWakeups).toHaveLength(1);
    expect(unblockedWakeups[0]).toMatchObject({
      reason: "issue_assigned",
      payload: expect.objectContaining({
        issueId: unblocked.issueId,
        mutation: "assigned_todo_liveness_dispatch",
      }),
    });
    expect(unblockedWakeups[0]?.payload as Record<string, unknown>).not.toHaveProperty("modelProfile");
    const unblockedRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, unblocked.agentId));
    expect(unblockedRuns).toHaveLength(1);
    if (unblockedRuns[0]?.id) {
      await waitForRunToSettle(heartbeat, unblockedRuns[0].id);
    }
  });

  it("does not dispatch assigned todo work with no prior run when the agent is paused", async () => {
    const { agentId, issueId } = await seedAssignedTodoNoRunFixture({ agentStatus: "paused" });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.assignmentDispatched).toBe(0);
    expect(result.dispatchRequeued).toBe(0);
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.issueIds).toEqual([]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("todo");
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(0);
  });

  it("re-enqueues assigned todo work when the last issue run died and no wake remains", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "failed",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.assignmentDispatched).toBe(0);
    expect(result.dispatchRequeued).toBe(1);
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);

    const retryRun = runs.find((row) => row.id !== runId);
    expect(retryRun?.id).toBeTruthy();
    expect((retryRun?.contextSnapshot as Record<string, unknown>)?.retryReason).toBe("assignment_recovery");
    expect(retryRun?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");
    if (retryRun) {
      await waitForRunToSettle(heartbeat, retryRun.id);
    }
  });

  it("re-enqueues an already stranded execution-review participant during reconciliation", async () => {
    const { agentId, issueId, runId, wakeupRequestId, stageId } = await seedInReviewParticipantRunFixture();
    const finishedAt = new Date("2026-03-19T00:05:00.000Z");
    await db
      .update(heartbeatRuns)
      .set({
        status: "succeeded",
        startedAt: new Date("2026-03-19T00:00:00.000Z"),
        finishedAt,
        updatedAt: finishedAt,
      })
      .where(eq(heartbeatRuns.id, runId));
    await db
      .update(agentWakeupRequests)
      .set({
        status: "completed",
        finishedAt,
        updatedAt: finishedAt,
      })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    const heartbeat = createHeartbeat();

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.reviewParticipantRequeued).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    const retryRun = runs.find((row) => row.id !== runId);
    expect(["queued", "running"]).toContain(retryRun?.status);
    expect(retryRun).toMatchObject({
      retryOfRunId: runId,
    });
    expect(retryRun?.contextSnapshot).toMatchObject({
      issueId,
      taskId: issueId,
      wakeReason: "execution_review_participant_recovery",
      retryReason: "execution_review_participant_recovery",
      source: "issue.execution_review_recovery",
      retryOfRunId: runId,
      currentStageId: stageId,
      currentStageType: "review",
      reviewRecoveryInstruction: expect.stringContaining("Submit the review decision now"),
    });
    expect(retryRun?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");
  });

  it("does not apply a prior-stage job_missing failure to a later stage with the same reviewer", async () => {
    const { agentId, issueId, runId, wakeupRequestId } = await seedInReviewParticipantRunFixture();
    const nextStageId = randomUUID();
    const finishedAt = new Date("2026-03-19T00:05:00.000Z");
    await db.update(heartbeatRuns).set({
      status: "failed",
      error: "External lifecycle Job is missing while heartbeat run is still running",
      errorCode: "job_missing",
      startedAt: new Date("2026-03-19T00:00:00.000Z"),
      finishedAt,
      updatedAt: finishedAt,
    }).where(eq(heartbeatRuns.id, runId));
    await db.update(agentWakeupRequests).set({
      status: "failed",
      finishedAt,
      updatedAt: finishedAt,
    }).where(eq(agentWakeupRequests.id, wakeupRequestId));
    await db.update(issues).set({
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
      executionState: {
        status: "pending",
        currentStageId: nextStageId,
        currentStageIndex: 1,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId, userId: null },
        returnAssignee: { type: "agent", agentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, issueId));

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ reviewParticipantRequeued: 0, escalated: 0, skipped: 1 });
    const [issue, recoveryRuns] = await Promise.all([
      db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null),
      db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.agentId, agentId),
        sql`${heartbeatRuns.contextSnapshot} ->> 'currentStageId' = ${nextStageId}`,
      )),
    ]);
    expect(issue?.status).toBe("in_review");
    expect(recoveryRuns).toHaveLength(0);
  });

  it("re-enqueues a stranded execution-review participant when another agent has the latest issue run", async () => {
    const { companyId, agentId, issueId, runId, wakeupRequestId, stageId } =
      await seedInReviewParticipantRunFixture();
    const otherAgentId = randomUUID();
    const otherRunId = randomUUID();
    const finishedAt = new Date("2026-03-19T00:05:00.000Z");

    await db
      .update(heartbeatRuns)
      .set({
        status: "succeeded",
        startedAt: new Date("2026-03-19T00:00:00.000Z"),
        finishedAt,
        updatedAt: finishedAt,
      })
      .where(eq(heartbeatRuns.id, runId));
    await db
      .update(agentWakeupRequests)
      .set({
        status: "completed",
        finishedAt,
        updatedAt: finishedAt,
      })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));

    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "CodexImplementor",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: otherRunId,
      companyId,
      agentId: otherAgentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "succeeded",
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_commented",
      },
      startedAt: new Date("2026-03-19T00:10:00.000Z"),
      finishedAt: new Date("2026-03-19T00:15:00.000Z"),
      createdAt: new Date(Date.now() + 1_000),
      updatedAt: new Date("2026-03-19T00:15:00.000Z"),
    });

    const heartbeat = createHeartbeat();
    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.reviewParticipantRequeued).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const retryRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((runs) =>
        runs.find((row) =>
          row.id !== runId &&
          (row.contextSnapshot as Record<string, unknown> | null)?.retryReason ===
            "execution_review_participant_recovery"
        ) ?? null
      );
    expect(retryRun).toMatchObject({
      retryOfRunId: runId,
    });
    expect(retryRun?.contextSnapshot).toMatchObject({
      issueId,
      currentStageId: stageId,
      currentStageType: "review",
    });
  });

  it("re-enqueues a stranded execution-review participant when another agent has a queued issue wake", async () => {
    const { companyId, agentId, issueId, runId, wakeupRequestId } =
      await seedInReviewParticipantRunFixture();
    const otherAgentId = randomUUID();
    const otherWakeId = randomUUID();
    const finishedAt = new Date("2026-03-19T00:05:00.000Z");

    await db
      .update(heartbeatRuns)
      .set({
        status: "succeeded",
        startedAt: new Date("2026-03-19T00:00:00.000Z"),
        finishedAt,
        updatedAt: finishedAt,
      })
      .where(eq(heartbeatRuns.id, runId));
    await db
      .update(agentWakeupRequests)
      .set({
        status: "completed",
        finishedAt,
        updatedAt: finishedAt,
      })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));

    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "CodexImplementor",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(agentWakeupRequests).values({
      id: otherWakeId,
      companyId,
      agentId: otherAgentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId },
      status: "queued",
    });

    const heartbeat = createHeartbeat();
    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.reviewParticipantRequeued).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const wakeups = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeups.some((wakeup) =>
      wakeup.reason === "execution_review_participant_recovery" &&
        wakeup.status !== "skipped"
    )).toBe(true);
  });

  it("retries a pending execution-review participant when another agent has an active issue run", async () => {
    const { companyId, agentId, issueId, runId } = await seedInReviewParticipantRunFixture();
    const otherAgentId = randomUUID();
    const otherRunId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "CodexImplementor",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: otherRunId,
      companyId,
      agentId: otherAgentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "running",
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_commented",
      },
      startedAt: new Date("2026-03-19T00:01:00.000Z"),
      updatedAt: new Date("2026-03-19T00:01:00.000Z"),
    });

    const heartbeat = createHeartbeat();
    await heartbeat.resumeQueuedRuns();
    const reviewRecoveryRun = await waitForValue(async () => {
      const runs = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, agentId));
      return runs.find((row) =>
        (row.contextSnapshot as Record<string, unknown> | null)?.retryReason ===
          "execution_review_participant_recovery"
      ) ?? null;
    }, 8_000);

    expect(reviewRecoveryRun).toMatchObject({
      companyId,
      agentId,
      retryOfRunId: runId,
    });
  });

  it("does not immediately recover a generic on-demand run used for an in-review agent API update", async () => {
    const { agentId, issueId, runId } = await seedInReviewParticipantRunFixture({
      wakeReason: "manual",
    });
    const heartbeat = createHeartbeat();

    await heartbeat.resumeQueuedRuns();
    const settledRun = await waitForRunToSettle(heartbeat, runId, 8_000);
    expect(settledRun?.status).toBe("succeeded");

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs.some((row) =>
      (row.contextSnapshot as Record<string, unknown> | null)?.retryReason ===
        "execution_review_participant_recovery"
    )).toBe(false);

    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_review");
    expect(issue?.assigneeAgentId).toBe(agentId);
  });

  it.each(["job_missing", "k8s_pod_schedule_failed"])(
    "preserves a newer review execution after %s without replaying deliverable work",
    async (errorCode) => {
      mockAdapterExecute.mockResolvedValueOnce({
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorCode,
        errorMessage: "External lifecycle execution ended ambiguously",
        provider: "test",
        model: "test-model",
      });
      const { agentId, issueId, runId, stageId } = await seedInReviewParticipantRunFixture();
      const heartbeat = createHeartbeat();

      await heartbeat.resumeQueuedRuns();
      const settledRun = await waitForRunToSettle(heartbeat, runId, 8_000);
      expect(settledRun).toMatchObject({ status: "failed", errorCode });
      expect(settledRun?.contextSnapshot).toMatchObject({
        executionStage: { stageId, stageType: "review" },
      });

      const [issue, runs, recoveryActions] = await Promise.all([
        db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null),
        db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)),
        db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId)),
      ]);
      expect(runs.some((row) =>
        (row.contextSnapshot as Record<string, unknown> | null)?.retryReason ===
          "execution_review_participant_recovery" &&
        (row.contextSnapshot as Record<string, unknown> | null)?.allowDeliverableWork !== false
      )).toBe(false);
      expect(issue).toMatchObject({
        status: "in_review",
        executionState: {
          currentStageId: stageId,
          currentParticipant: { type: "agent", agentId },
        },
      });
      expect(runs.some((row) => row.id !== runId)).toBe(true);
      expect(recoveryActions).toHaveLength(0);
    },
  );

  it("does not let an older terminal review run block a newer run in the same stage", async () => {
    const { companyId, agentId, issueId, runId, stageId } = await seedInReviewParticipantRunFixture();
    const newerRunId = randomUUID();
    const headSha = "075a9aeff53a229199ab0583e916f33c22459983";
    await db.update(heartbeatRuns).set({
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "execution_review_requested",
        executionStage: { stageId, stageType: "review" },
        reviewKind: "pr_review",
        taskKey: `pr_review:Blockcast/paperclip:1048:${headSha}`,
        githubRepoFullName: "Blockcast/paperclip",
        githubPrNumber: 1048,
        githubHeadSha: headSha,
      },
    }).where(eq(heartbeatRuns.id, runId));
    mockAdapterExecute.mockImplementationOnce(async () => {
      await db.insert(heartbeatRuns).values({
        id: newerRunId,
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "running",
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "execution_review_requested",
          executionStage: { stageId, stageType: "review" },
        },
      });
      await db.update(issues).set({ executionRunId: newerRunId }).where(eq(issues.id, issueId));
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorCode: "job_missing",
        errorMessage: "The older external lifecycle Job disappeared",
        provider: "test",
        model: "test-model",
      };
    });
    const heartbeat = createHeartbeat();
    const previousGateContext = process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
    process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = "review/ally-complete";

    let settledRun: Awaited<ReturnType<typeof heartbeat.getRun>>;
    try {
      await heartbeat.resumeQueuedRuns();
      settledRun = await waitForRunToSettle(heartbeat, runId, 8_000);
    } finally {
      if (previousGateContext === undefined) {
        delete process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT;
      } else {
        process.env.PAPERCLIP_PR_REVIEW_GATE_STATUS_CONTEXT = previousGateContext;
      }
    }
    expect(settledRun).toMatchObject({ status: "failed", errorCode: "job_missing" });

    const [issue, actions, gateDeliveries] = await Promise.all([
      db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null),
      db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId)),
      db.select().from(githubCommitStatusDeliveries).where(
        eq(githubCommitStatusDeliveries.sourceRunId, runId),
      ),
    ]);
    expect(issue).toMatchObject({ status: "in_review", executionRunId: newerRunId });
    expect(actions).toHaveLength(0);
    expect(gateDeliveries).toHaveLength(0);
  });

  it("does not let a late prior-stage failure recover a later stage with the same reviewer", async () => {
    const { agentId, issueId, runId } = await seedInReviewParticipantRunFixture();
    const nextStageId = randomUUID();
    mockAdapterExecute.mockImplementationOnce(async () => {
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      const executionState = issue?.executionState as Record<string, unknown>;
      await db.update(issues).set({
        executionState: { ...executionState, currentStageId: nextStageId, currentStageIndex: 1 },
      }).where(eq(issues.id, issueId));
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorCode: "adapter_failed",
        errorMessage: "The prior review stage failed after the next stage started",
        provider: "test",
        model: "test-model",
      };
    });
    const heartbeat = createHeartbeat();

    await heartbeat.resumeQueuedRuns();
    const settledRun = await waitForRunToSettle(heartbeat, runId, 8_000);
    expect(settledRun).toMatchObject({ status: "failed", errorCode: "adapter_failed" });

    const [issue, runs] = await Promise.all([
      db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null),
      db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)),
    ]);
    expect(issue).toMatchObject({ status: "in_review", executionRunId: null });
    expect((issue?.executionState as Record<string, unknown>)?.currentStageId).toBe(nextStageId);
    expect(runs.filter((row) =>
      (row.contextSnapshot as Record<string, unknown> | null)?.retryReason ===
        "execution_review_participant_recovery"
    )).toHaveLength(0);
  });

  it("retries a pending execution-review participant once before blocking with a recovery action", async () => {
    const { companyId, agentId, issueId, runId, stageId } = await seedInReviewParticipantRunFixture();
    const heartbeat = createHeartbeat();

    await heartbeat.resumeQueuedRuns();
    const reviewRecoveryRun = await waitForValue(async () => {
      const runs = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, agentId));
      return runs.find((row) =>
        (row.contextSnapshot as Record<string, unknown> | null)?.retryReason ===
          "execution_review_participant_recovery" &&
        row.status !== "queued" &&
        row.status !== "running"
      ) ?? null;
    }, 8_000);
    expect(reviewRecoveryRun).toBeTruthy();
    expect(reviewRecoveryRun).toMatchObject({
      companyId,
      agentId,
      retryOfRunId: runId,
      status: "succeeded",
    });
    expect(reviewRecoveryRun?.contextSnapshot).toMatchObject({
      issueId,
      taskId: issueId,
      wakeReason: "execution_review_participant_recovery",
      retryReason: "execution_review_participant_recovery",
      source: "issue.execution_review_recovery",
      retryOfRunId: runId,
      currentStageId: stageId,
      currentStageType: "review",
      reviewRecoveryInstruction: expect.stringContaining("Submit the review decision now"),
    });
    expect(reviewRecoveryRun?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");

    const sourceIssue = await waitForValue(async () => {
      const row = await db
        .select()
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      return row?.status === "blocked" ? row : null;
    }, 8_000);
    expect(sourceIssue).toMatchObject({
      status: "blocked",
      assigneeAgentId: agentId,
      executionRunId: null,
    });

    const recoveryAction = await expectSourceScopedStrandedRecoveryAction({
      companyId,
      agentId,
      issueId,
      runId: reviewRecoveryRun!.id,
      previousStatus: "in_review",
      retryReason: "execution_review_participant_recovery",
      cause: "execution_review_participant_recovery",
    });
    expect(recoveryAction.evidence).toMatchObject({
      latestRunId: reviewRecoveryRun?.id,
      latestRunStatus: "succeeded",
      latestRunErrorCode: null,
      recoveryCause: "execution_review_participant_recovery",
    });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    const recoveryComment = comments.find((comment) =>
      comment.body.includes("pending execution-review participant once") &&
        comment.body.includes(`Recovery action: \`${recoveryAction.id}\``),
    );
    expect(recoveryComment).toBeTruthy();

    const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
    expect(activity.some((event) =>
      (event.details as Record<string, unknown> | null)?.source ===
        "recovery.reconcile_execution_review_participant",
    )).toBe(true);
  });

  it("blocks failed execution-review recovery under the reviewer when the source assignee differs", async () => {
    const { companyId, agentId, issueId, runId, wakeupRequestId, stageId } =
      await seedInReviewParticipantRunFixture({
        wakeReason: "execution_review_participant_recovery",
        retryReason: "execution_review_participant_recovery",
      });
    const sourceAssigneeAgentId = randomUUID();
    const finishedAt = new Date("2026-03-19T00:05:00.000Z");

    await db.insert(agents).values({
      id: sourceAssigneeAgentId,
      companyId,
      name: "CodexImplementor",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db
      .update(issues)
      .set({
        assigneeAgentId: sourceAssigneeAgentId,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId, userId: null },
          returnAssignee: { type: "agent", agentId: sourceAssigneeAgentId, userId: null },
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      })
      .where(eq(issues.id, issueId));
    await db
      .update(heartbeatRuns)
      .set({
        status: "failed",
        startedAt: new Date("2026-03-19T00:00:00.000Z"),
        finishedAt,
        updatedAt: finishedAt,
        errorCode: "adapter_failed",
        error: "review recovery failed before submitting a decision",
      })
      .where(eq(heartbeatRuns.id, runId));
    await db
      .update(agentWakeupRequests)
      .set({
        status: "failed",
        claimedAt: new Date("2026-03-19T00:00:00.000Z"),
        finishedAt,
        updatedAt: finishedAt,
        error: "review recovery failed before submitting a decision",
      })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    const heartbeat = createHeartbeat();

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.reviewParticipantRequeued).toBe(0);
    expect(result.escalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const sourceIssue = await waitForValue(async () => {
      const row = await db
        .select()
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      return row?.status === "blocked" ? row : null;
    });
    expect(sourceIssue).toMatchObject({
      status: "blocked",
      assigneeAgentId: agentId,
    });

    const recoveryAction = await expectSourceScopedStrandedRecoveryAction({
      companyId,
      agentId,
      issueId,
      runId,
      previousStatus: "in_review",
      retryReason: "execution_review_participant_recovery",
      cause: "execution_review_participant_recovery",
      previousOwnerAgentId: sourceAssigneeAgentId,
      returnOwnerAgentId: sourceAssigneeAgentId,
    });
    expect(recoveryAction.evidence).toMatchObject({
      latestRunId: runId,
      latestRunStatus: "failed",
      latestRunErrorCode: "adapter_failed",
      recoveryCause: "execution_review_participant_recovery",
    });
  });

  it("records non-retryable review-participant recovery under the reviewer cause", async () => {
    const { companyId, agentId, issueId, runId, wakeupRequestId, stageId } =
      await seedInReviewParticipantRunFixture();
    const sourceAssigneeAgentId = randomUUID();
    const finishedAt = new Date("2026-03-19T00:05:00.000Z");

    await db.insert(agents).values({
      id: sourceAssigneeAgentId,
      companyId,
      name: "CodexImplementor",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.update(issues).set({
      assigneeAgentId: sourceAssigneeAgentId,
      executionRunId: null,
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId, userId: null },
        returnAssignee: { type: "agent", agentId: sourceAssigneeAgentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, issueId));
    await db.update(heartbeatRuns).set({
      status: "failed",
      startedAt: new Date("2026-03-19T00:00:00.000Z"),
      finishedAt,
      updatedAt: finishedAt,
      errorCode: "job_missing",
      error: "External lifecycle Job disappeared after adapter invocation",
    }).where(eq(heartbeatRuns.id, runId));
    await db.update(agentWakeupRequests).set({
      status: "failed",
      claimedAt: new Date("2026-03-19T00:00:00.000Z"),
      finishedAt,
      updatedAt: finishedAt,
      error: "External lifecycle Job disappeared after adapter invocation",
    }).where(eq(agentWakeupRequests.id, wakeupRequestId));

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ reviewParticipantRequeued: 0, escalated: 1 });
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(action).toMatchObject({
      cause: "execution_review_participant_recovery",
      ownerAgentId: agentId,
      previousOwnerAgentId: sourceAssigneeAgentId,
      returnOwnerAgentId: sourceAssigneeAgentId,
    });
  });

  it.each([
    ["another reviewer", "agent"],
    ["a prior review stage", "stage"],
    ["another wake reason", "reason"],
  ] as const)(
    "does not let a queued recovery wake for %s suppress non-retryable escalation",
    async (_label, mismatch) => {
      const { companyId, agentId, issueId, runId, wakeupRequestId, stageId } =
        await seedInReviewParticipantRunFixture();
      const replacementAgentId = mismatch === "agent" ? randomUUID() : agentId;
      const replacementStageId = mismatch === "stage" ? randomUUID() : stageId;
      const replacementReason = mismatch === "reason"
        ? "issue_commented"
        : "execution_review_participant_recovery";
      const finishedAt = new Date("2026-03-19T00:05:00.000Z");

      if (replacementAgentId !== agentId) {
        await db.insert(agents).values({
          id: replacementAgentId,
          companyId,
          name: "OtherReviewer",
          role: "engineer",
          status: "idle",
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        });
      }
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
      await db.update(heartbeatRuns).set({
        status: "failed",
        startedAt: new Date("2026-03-19T00:00:00.000Z"),
        finishedAt,
        updatedAt: finishedAt,
        errorCode: "job_missing",
        error: "External lifecycle Job disappeared after adapter invocation",
      }).where(eq(heartbeatRuns.id, runId));
      await db.update(agentWakeupRequests).set({
        status: "failed",
        claimedAt: new Date("2026-03-19T00:00:00.000Z"),
        finishedAt,
        updatedAt: finishedAt,
        error: "External lifecycle Job disappeared after adapter invocation",
      }).where(eq(agentWakeupRequests.id, wakeupRequestId));
      await db.insert(agentWakeupRequests).values({
        companyId,
        agentId: replacementAgentId,
        source: "automation",
        triggerDetail: "system",
        reason: replacementReason,
        payload: {
          issueId,
          currentStageId: replacementStageId,
          currentStageType: "review",
        },
        status: "queued",
      });

      const result = await createHeartbeat().reconcileStrandedAssignedIssues();

      expect(result).toMatchObject({ reviewParticipantRequeued: 0, escalated: 1 });
      const [issue, action] = await Promise.all([
        db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null),
        db.select().from(issueRecoveryActions).where(
          eq(issueRecoveryActions.sourceIssueId, issueId),
        ).then((rows) => rows[0] ?? null),
      ]);
      expect(issue?.status).toBe("blocked");
      expect(action).toMatchObject({
        cause: "execution_review_participant_recovery",
        ownerAgentId: agentId,
      });
    },
  );

  it("lets an exact queued participant-stage recovery wake suppress duplicate escalation", async () => {
    const { companyId, agentId, issueId, runId, wakeupRequestId, stageId } =
      await seedInReviewParticipantRunFixture();
    const finishedAt = new Date("2026-03-19T00:05:00.000Z");
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    await db.update(heartbeatRuns).set({
      status: "failed",
      startedAt: new Date("2026-03-19T00:00:00.000Z"),
      finishedAt,
      updatedAt: finishedAt,
      errorCode: "job_missing",
      error: "External lifecycle Job disappeared after adapter invocation",
    }).where(eq(heartbeatRuns.id, runId));
    await db.update(agentWakeupRequests).set({
      status: "failed",
      claimedAt: new Date("2026-03-19T00:00:00.000Z"),
      finishedAt,
      updatedAt: finishedAt,
      error: "External lifecycle Job disappeared after adapter invocation",
    }).where(eq(agentWakeupRequests.id, wakeupRequestId));
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "execution_review_participant_recovery",
      payload: {
        issueId,
        currentStageId: stageId,
        currentStageType: "review",
      },
      status: "queued",
    });

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ reviewParticipantRequeued: 0, escalated: 0 });
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_review");
    expect(await db.select().from(issueRecoveryActions).where(
      eq(issueRecoveryActions.sourceIssueId, issueId),
    )).toHaveLength(0);
  });

  it("keeps a finalizer-created continuation in_progress until its queued retry dispatches", async () => {
    const { agentId, issueId, runId, wakeupRequestId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
    });
    const startedAt = new Date("2026-03-19T00:00:00.000Z");

    // Recreate the normal finalization shape rather than using the stranded
    // sweep fixture as-is: the source run is live and owns both lock columns,
    // and checkout recorded the tier it promoted. cancelRun drives the real
    // releaseIssueExecutionAndPromote -> queued continuation -> dispatcher path.
    await db
      .update(heartbeatRuns)
      .set({
        status: "running",
        startedAt,
        finishedAt: null,
        error: null,
        errorCode: null,
        updatedAt: startedAt,
      })
      .where(eq(heartbeatRuns.id, runId));
    await db
      .update(agentWakeupRequests)
      .set({
        status: "running",
        claimedAt: startedAt,
        finishedAt: null,
        error: null,
        updatedAt: startedAt,
      })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    await db
      .update(issues)
      .set({
        checkoutRunId: runId,
        executionRunId: runId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: startedAt,
        checkoutRestoreStatus: "todo",
      })
      .where(eq(issues.id, issueId));

    mockAdapterExecute.mockImplementationOnce(async () => {
      // Give the continuation an explicit disposition so this regression stays
      // focused on dispatch. A successful run with detected progress and no
      // disposition now intentionally enters the successful-handoff workflow
      // and remains in_progress.
      await db
        .update(issues)
        .set({
          status: "todo",
          checkoutRestoreStatus: null,
          updatedAt: new Date(),
        })
        .where(eq(issues.id, issueId));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Parked the continuation after confirming dispatch.",
        resultJson: { summary: "Parked the continuation after confirming dispatch." },
        provider: "test",
        model: "test-model",
      };
    });

    await heartbeat.cancelRun(runId, "exercise finalizer continuation recovery");

    const continuation = await waitForValue(async () => {
      const rows = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, agentId));
      return rows.find((row) => row.id !== runId) ?? null;
    });
    if (!continuation) throw new Error("Expected finalizer to queue a continuation retry");

    expect(continuation.contextSnapshot).toMatchObject({
      issueId,
      retryOfRunId: runId,
      retryReason: "issue_continuation_needed",
    });

    // Before the regression fix, the source finalizer restored this row to
    // `todo` before it created the retry. claimQueuedRun then cancelled the
    // retry for no longer being `in_progress`, so the adapter never ran.
    const settledContinuation = await waitForRunToSettle(heartbeat, continuation.id, 10_000);
    expect(settledContinuation?.status).toBe("succeeded");
    expect(mockAdapterExecute.mock.calls.some(([context]) => context.runId === continuation.id)).toBe(true);

    const sourceAfter = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(sourceAfter).toMatchObject({ status: "todo", checkoutRestoreStatus: null });
  });

  it.each([
    ["failed", "adapter_failed"],
    ["failed", "process_lost"],
    ["timed_out", "adapter_timed_out"],
  ] as const)(
    "re-enqueues stranded in-progress work after a %s/%s run before escalating",
    async (runStatus, runErrorCode) => {
      const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus,
        runErrorCode,
      });

      const result = await heartbeat.reconcileStrandedAssignedIssues();
      expect(result.dispatchRequeued).toBe(0);
      expect(result.continuationRequeued).toBe(1);
      expect(result.escalated).toBe(0);
      expect(result.issueIds).toEqual([issueId]);

      const runs = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, agentId));
      expect(runs).toHaveLength(2);

      const retryRun = runs.find((row) => row.id !== runId);
      expect(retryRun?.contextSnapshot as Record<string, unknown> | undefined).toMatchObject({
        issueId,
        taskId: issueId,
        retryReason: "issue_continuation_needed",
        retryOfRunId: runId,
        source: "issue.continuation_recovery",
      });
      expect(retryRun?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");

      const recoveries = await db
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.originKind, "stranded_issue_recovery"),
            eq(issues.originId, issueId),
          ),
        );
      expect(recoveries).toHaveLength(0);

      if (retryRun?.id) {
        await waitForRunToSettle(heartbeat, retryRun.id);
      }
    },
  );

  it.each([
    "wake_assignee",
    "wake_assignee_on_accept",
  ] as const)("skips stranded recovery when a pending %s interaction exists", async (continuationPolicy) => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
    });

    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy,
      createdByAgentId: agentId,
      payload: { version: 1, prompt: "Approve the plan?" },
    });

    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.skipped).toBeGreaterThanOrEqual(1);

    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");
  });

  it.each([
    { rejectedLater: false, requeued: 1 },
    // BLO-67760: the run would drop this approval, so replaying it could never settle.
    { rejectedLater: true, requeued: 0 },
  ])("requeues a stranded in_review accepted continuation (voided by a later rejection: $rejectedLater)", async ({ rejectedLater, requeued }) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const interactionId = randomUUID();
    const resolvedAt = new Date("2026-03-19T00:05:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Accepted plan never resumed",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      createdByAgentId: agentId,
      resolvedByUserId: "responsible-user",
      resolvedAt,
      updatedAt: resolvedAt,
      createdAt: resolvedAt,
      payload: { version: 1, prompt: "Approve the plan?", target: { type: "issue_document", issueId, key: "plan" } },
      result: { outcome: "accepted" },
    });
    if (rejectedLater) {
      await db.insert(issueThreadInteractions).values({
        companyId,
        issueId,
        kind: "request_confirmation",
        status: "rejected",
        continuationPolicy: "none",
        createdAt: new Date(resolvedAt.getTime() + 60_000),
        resolvedAt: new Date(resolvedAt.getTime() + 120_000),
        payload: { version: 1, prompt: "Approve the revised plan?", target: { type: "issue_document", issueId, key: "plan" } },
        result: { outcome: "rejected" },
      });
    }

    const heartbeat = createHeartbeat();
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.continuationRequeued).toBe(requeued);
    if (rejectedLater) {
      const replayed = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, agentId));
      expect(replayed.map((row) => (row.contextSnapshot as Record<string, unknown>).interactionId))
        .not.toContain(interactionId);
      return;
    }
    expect(result.issueIds).toEqual([issueId]);

    const run = await db
      .select({
        agentId: heartbeatRuns.agentId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        retryOfRunId: heartbeatRuns.retryOfRunId,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(run?.agentId).toBe(agentId);
    expect(run?.retryOfRunId).toBeNull();
    expect(run?.contextSnapshot).toMatchObject({
      issueId,
      taskId: issueId,
      wakeReason: "issue_continuation_needed",
      retryReason: "issue_continuation_needed",
      source: "issue.interaction_continuation_recovery",
      interactionId,
      interactionKind: "request_confirmation",
      interactionStatus: "accepted",
      interactionContinuationPolicy: "wake_assignee_on_accept",
      interactionResolvedAt: resolvedAt.toISOString(),
    });
  });

  it("blocks accepted interaction continuation after job_missing without replaying it", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      runErrorCode: "job_missing",
      retryReason: "issue_continuation_needed",
    });
    const interactionId = randomUUID();
    const resolvedAt = new Date("2026-03-18T23:59:00.000Z");
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      createdByAgentId: agentId,
      resolvedByUserId: "responsible-user",
      resolvedAt,
      updatedAt: resolvedAt,
      payload: { version: 1, prompt: "Approve the plan?" },
      result: { outcome: "accepted" },
    });
    await db.update(heartbeatRuns).set({
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_continuation_needed",
        retryReason: "issue_continuation_needed",
        mutation: "interaction",
        interactionId,
      },
    }).where(eq(heartbeatRuns.id, runId));

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ continuationRequeued: 0, escalated: 1 });
    const [issue, runs] = await Promise.all([
      db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null),
      db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)),
    ]);
    expect(issue?.status).toBe("blocked");
    expect(runs.some((run) => run.id === runId)).toBe(true);
    expect(runs.filter((run) =>
      (run.contextSnapshot as Record<string, unknown> | null)?.source ===
        "issue.interaction_continuation_recovery"
    )).toHaveLength(0);
  });

  it("blocks accepted interaction continuation after reassignment without replaying prior-owner work", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      runErrorCode: "job_missing",
      retryReason: "issue_continuation_needed",
    });
    const nextAgentId = randomUUID();
    const interactionId = randomUUID();
    const resolvedAt = new Date("2026-03-18T23:59:00.000Z");
    await db.insert(agents).values({
      id: nextAgentId,
      companyId,
      name: "NextOwner",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      createdByAgentId: agentId,
      resolvedByUserId: "responsible-user",
      resolvedAt,
      updatedAt: resolvedAt,
      payload: { version: 1, prompt: "Approve the plan?" },
      result: { outcome: "accepted" },
    });
    await db.update(heartbeatRuns).set({
      contextSnapshot: { issueId, interactionId },
    }).where(eq(heartbeatRuns.id, runId));
    await db.update(issues).set({ assigneeAgentId: nextAgentId }).where(eq(issues.id, issueId));

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ continuationRequeued: 0, escalated: 1 });
    const [issue, nextOwnerRuns] = await Promise.all([
      db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null),
      db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, nextAgentId)),
    ]);
    expect(issue?.status).toBe("blocked");
    expect(nextOwnerRuns.some((run) =>
      (run.contextSnapshot as Record<string, unknown> | null)?.source ===
        "issue.interaction_continuation_recovery"
    )).toBe(false);
    expect(nextOwnerRuns).toHaveLength(1);
    expect(nextOwnerRuns[0]?.contextSnapshot).toMatchObject({
      allowDeliverableWork: false,
      recoveryIntent: "status_only",
    });
  });

  it.each([
    { status: "cancelled", errorCode: "issue_continuation_waiting_on_review" },
    { status: "failed", errorCode: "setup_failed" },
  ])("escalates accepted interaction continuation recovery after three $errorCode runs", async ({ status, errorCode }) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const interactionId = randomUUID();
    const resolvedAt = new Date("2026-03-19T00:05:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Accepted plan cancellation loop",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      createdByAgentId: agentId,
      resolvedByUserId: "responsible-user",
      resolvedAt,
      updatedAt: resolvedAt,
      payload: { version: 1, prompt: "Approve the plan?" },
      result: { outcome: "accepted" },
    });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const finishedAt = new Date(resolvedAt.getTime() + attempt * 60_000);
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status,
        errorCode,
        error: "The same outcome on every attempt",
        contextSnapshot: {
          issueId,
          taskId: issueId,
          source: "issue.interaction_continuation_recovery",
          wakeReason: "issue_continuation_needed",
          retryReason: "issue_continuation_needed",
          mutation: "interaction",
          interactionId,
          continuationRecoveryInteractionId: interactionId,
          interactionResolvedAt: resolvedAt.toISOString(),
        },
        createdAt: finishedAt,
        startedAt: finishedAt,
        finishedAt,
        updatedAt: finishedAt,
      });
    }

    const heartbeat = createHeartbeat();
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.continuationRequeued).toBe(0);
    expect(result.waitingOnReviewResolved).toBe(0);
    expect(result.escalated).toBe(1);
    expect(result.issueIds).toContain(issueId);

    const [issue, continuationRuns, comments] = await Promise.all([
      db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null),
      db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          sql`${heartbeatRuns.contextSnapshot} ->> 'retryReason' = 'issue_continuation_needed'`,
        )),
      db.select({ body: issueComments.body }).from(issueComments).where(eq(issueComments.issueId, issueId)),
    ]);
    expect(issue?.status).toBe("blocked");
    expect(continuationRuns).toHaveLength(3);
    expect(comments.some((comment) => comment.body.includes(interactionId) && comment.body.includes(errorCode))).toBe(true);
  });

  it.each([
    { status: "cancelled", errorCode: "issue_terminal_status", runs: 3, secondsAgo: 3_600, requeued: 1 },
    { status: "failed", errorCode: "adapter_failed", runs: 2, secondsAgo: 0, requeued: 0 },
    { status: "failed", errorCode: "adapter_failed", runs: 2, secondsAgo: 3_600, requeued: 1 },
    { status: "failed", errorCode: "setup_failed", runs: 1, secondsAgo: 120, requeued: 0 },
  ])(
    "requeues $requeued accepted interaction continuation after $runs $errorCode runs $secondsAgo s ago",
    async ({ status, errorCode, runs, secondsAgo, requeued }) => {
      const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({ status: "in_progress", runStatus: "failed" });
      const interactionId = randomUUID();
      const resolvedAt = new Date(Date.now() - 7_200_000);
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));
      // Age the fixture's own run out, so it does not break the streak seeded below.
      await db.update(heartbeatRuns).set({ createdAt: new Date(0), finishedAt: new Date(0) }).where(eq(heartbeatRuns.id, runId));
      await db.insert(issueThreadInteractions).values({
        id: interactionId,
        companyId,
        issueId,
        kind: "request_confirmation",
        status: "accepted",
        continuationPolicy: "wake_assignee",
        createdByAgentId: agentId,
        resolvedAt,
        updatedAt: resolvedAt,
        payload: { version: 1, prompt: "Approve the plan?" },
        result: { outcome: "accepted" },
      });
      const finishedAt = new Date(Date.now() - secondsAgo * 1_000);
      await db.insert(heartbeatRuns).values(Array.from({ length: runs }, () => ({
        companyId,
        agentId,
        status,
        errorCode,
        contextSnapshot: {
          issueId,
          interactionId,
          continuationRecoveryInteractionId: interactionId,
          retryReason: "issue_continuation_needed",
          source: "issue.interaction_continuation_recovery",
        },
        createdAt: finishedAt,
        finishedAt,
      })));

      const result = await createHeartbeat().reconcileStrandedAssignedIssues();

      expect(result.escalated).toBe(0);
      expect(result.continuationRequeued).toBe(requeued);
    },
  );

  it.each([
    { name: "counts heartbeat retries of the chain", retryReason: "transient_failure", wake: null, inChain: true, escalated: 1 },
    { name: "counts chain runs that absorbed a later wake", retryReason: "issue_continuation_needed", wake: { source: "issue.status_changed" }, inChain: true, escalated: 1 },
    { name: "counts chain runs queued before the chain key existed", retryReason: "issue_continuation_needed", wake: null, inChain: false, escalated: 1 },
    { name: "ignores same-code runs outside the chain", retryReason: "issue_continuation_needed", wake: { source: "heartbeat.release" }, inChain: false, escalated: 0 },
    { name: "counts chain runs separated by an unrelated run", retryReason: "issue_continuation_needed", wake: null, inChain: true, interrupted: true, escalated: 1 },
  ])("$name toward the accepted interaction cap", async ({ retryReason, wake, inChain, interrupted, escalated }) => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({ status: "in_progress", runStatus: "failed" });
    const interactionId = randomUUID();
    const resolvedAt = new Date(Date.now() - 7_200_000);
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));
    await db.update(heartbeatRuns).set({ createdAt: new Date(0), finishedAt: new Date(0) }).where(eq(heartbeatRuns.id, runId));
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee",
      createdByAgentId: agentId,
      resolvedAt,
      updatedAt: resolvedAt,
      payload: { version: 1, prompt: "Approve the plan?" },
      result: { outcome: "accepted" },
    });
    const finishedAt = new Date(Date.now() - 3_600_000);
    await db.insert(heartbeatRuns).values(Array.from({ length: 3 }, (_, index) => ({
      companyId,
      agentId,
      status: "failed",
      errorCode: "adapter_failed",
      contextSnapshot: mergeCoalescedContextSnapshot({
        issueId,
        interactionId,
        retryReason,
        source: "issue.interaction_continuation_recovery",
        ...(inChain ? { continuationRecoveryInteractionId: interactionId } : {}),
      }, wake ?? {}),
      createdAt: new Date(finishedAt.getTime() - index * 1_000),
      finishedAt: new Date(finishedAt.getTime() - index * 1_000),
    })));
    if (interrupted) {
      const between = new Date(finishedAt.getTime() - 500);
      await db.insert(heartbeatRuns).values(
        { companyId, agentId, status: "succeeded", contextSnapshot: { issueId }, createdAt: between, finishedAt: between },
      );
    }

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(escalated);
  });

  // Moves the row out of `blocked` through the real route, then restores the status and assignee
  // the case needs. Unassigned while the route runs, so the unblock queues no wake of its own.
  async function unblockThroughRoute(issueId: string, route: "patch" | "comment", unblockedAt: Date) {
    const [seeded] = await db.select().from(issues).where(eq(issues.id, issueId));
    await db.update(issues).set({ status: "blocked", assigneeAgentId: null }).where(eq(issues.id, issueId));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: "operator", source: "local_implicit" };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    const response = route === "patch"
      ? await request(app).patch(`/api/issues/${issueId}`).send({ status: "todo" })
      : await request(app).post(`/api/issues/${issueId}/comments`).send({ body: "Retry.", reopen: true });
    expect(response.status).toBeLessThan(300);
    await db.update(activityLog).set({ createdAt: unblockedAt })
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.updated")));
    await db.update(issues)
      .set({ status: seeded!.status, assigneeAgentId: seeded!.assigneeAgentId })
      .where(eq(issues.id, issueId));
  }

  it.each([
    { route: "patch", before: 2, inFlight: 0, after: 1, escalated: 0, requeued: 1 },
    { route: "comment", before: 2, inFlight: 0, after: 1, escalated: 0, requeued: 1 },
    { route: "patch", before: 0, inFlight: 1, after: 2, escalated: 0, requeued: 1 },
    { route: "patch", before: 0, inFlight: 0, after: 3, escalated: 1, requeued: 0 },
  ])(
    "counts only the $after runs created after a $route unblock toward the accepted interaction cap ($before before, $inFlight in flight)",
    async ({ route, before, inFlight, after, escalated, requeued }) => {
      const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({ status: "in_progress", runStatus: "failed" });
      const interactionId = randomUUID();
      const resolvedAt = new Date(Date.now() - 7_200_000);
      const unblockedAt = new Date(Date.now() - 2_700_000);
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));
      await unblockThroughRoute(issueId, route, unblockedAt);
      await db.update(heartbeatRuns).set({ createdAt: new Date(0), finishedAt: new Date(0) }).where(eq(heartbeatRuns.id, runId));
      await db.insert(issueThreadInteractions).values({
        id: interactionId,
        companyId,
        issueId,
        kind: "request_confirmation",
        status: "accepted",
        continuationPolicy: "wake_assignee",
        createdByAgentId: agentId,
        resolvedAt,
        updatedAt: resolvedAt,
        payload: { version: 1, prompt: "Approve the plan?" },
        result: { outcome: "accepted" },
      });
      const runAt = (offsetMs: number) => new Date(unblockedAt.getTime() + offsetMs);
      await db.insert(heartbeatRuns).values([
        ...Array.from({ length: before }, (_, index) => ({ createdAt: runAt((index - before) * 60_000) })),
        ...Array.from({ length: inFlight }, () => ({ createdAt: runAt(-30_000), finishedAt: runAt(30_000) })),
        ...Array.from({ length: after }, (_, index) => ({ createdAt: runAt((index + 1) * 60_000) })),
      ].map((run) => ({
        finishedAt: run.createdAt,
        ...run,
        companyId,
        agentId,
        status: "failed",
        errorCode: "setup_failed",
        contextSnapshot: { issueId, interactionId, continuationRecoveryInteractionId: interactionId },
      })));

      const result = await createHeartbeat().reconcileStrandedAssignedIssues();

      expect(result.escalated).toBe(escalated);
      expect(result.continuationRequeued).toBe(requeued);
    },
  );

  it.each([
    { name: "escalates alternating failure codes", runs: ["adapter_failed", "setup_failed", "adapter_failed"], status: "failed", escalated: 1, requeued: 0 },
    { name: "keeps requeueing below the cancellation ceiling", runs: Array(9).fill("cancelled"), status: "cancelled", escalated: 0, requeued: 1 },
    { name: "escalates at the cancellation ceiling", runs: Array(10).fill("cancelled"), status: "cancelled", escalated: 1, requeued: 0 },
    { name: "keeps requeueing below the interruption ceiling", runs: Array(9).fill("server_shutdown_interrupted"), status: "interrupted", escalated: 0, requeued: 1 },
    { name: "escalates at the interruption ceiling", runs: Array(10).fill("server_shutdown_interrupted"), status: "interrupted", escalated: 1, requeued: 0 },
    { name: "spaces repeated cancellations", runs: ["cancelled"], status: "cancelled", secondsAgo: 0, escalated: 0, requeued: 0 },
    { name: "spaces waits for a review", runs: ["issue_continuation_waiting_on_review"], status: "failed", secondsAgo: 0, escalated: 0, requeued: 0 },
  ])("$name of accepted interaction continuations", async ({ runs, status, secondsAgo = 3_600, escalated, requeued }) => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({ status: "in_progress", runStatus: "failed" });
    const interactionId = randomUUID();
    const resolvedAt = new Date(Date.now() - 7_200_000);
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));
    await db.update(heartbeatRuns).set({ createdAt: new Date(0), finishedAt: new Date(0) }).where(eq(heartbeatRuns.id, runId));
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee",
      createdByAgentId: agentId,
      resolvedAt,
      updatedAt: resolvedAt,
      payload: { version: 1, prompt: "Approve the plan?" },
      result: { outcome: "accepted" },
    });
    const newest = Date.now() - secondsAgo * 1_000;
    await db.insert(heartbeatRuns).values(runs.map((errorCode, index) => ({
      companyId,
      agentId,
      status,
      errorCode,
      contextSnapshot: {
        issueId,
        interactionId,
        continuationRecoveryInteractionId: interactionId,
        retryReason: "issue_continuation_needed",
        source: "issue.interaction_continuation_recovery",
      },
      createdAt: new Date(newest - index * 1_000),
      finishedAt: new Date(newest - index * 1_000),
    })));

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(escalated);
    expect(result.continuationRequeued).toBe(requeued);
  });

  it("skips accepted interaction recovery after its continuation succeeds", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const interactionId = randomUUID();
    const resolvedAt = new Date("2026-03-19T00:05:00.000Z");
    const succeededAt = new Date("2026-03-19T00:06:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Accepted plan already resumed",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      createdByAgentId: agentId,
      resolvedByUserId: "responsible-user",
      resolvedAt,
      updatedAt: resolvedAt,
      payload: { version: 1, prompt: "Approve the plan?" },
      result: { outcome: "accepted" },
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "succeeded",
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_continuation_needed",
        retryReason: "issue_continuation_needed",
        mutation: "interaction",
        interactionId,
        interactionResolvedAt: resolvedAt.toISOString(),
      },
      createdAt: succeededAt,
      startedAt: succeededAt,
      finishedAt: succeededAt,
      updatedAt: succeededAt,
    });

    const heartbeat = createHeartbeat();
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    const runs = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
  });

  it("requeues accepted interaction continuations even when a later successful run is unrelated", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const interactionId = randomUUID();
    const resolvedAt = new Date("2026-03-19T00:05:00.000Z");
    const unrelatedRunAt = new Date("2026-03-19T00:06:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Accepted plan masked by unrelated run",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      createdByAgentId: agentId,
      resolvedByUserId: "responsible-user",
      resolvedAt,
      updatedAt: resolvedAt,
      payload: { version: 1, prompt: "Approve the plan?" },
      result: { outcome: "accepted" },
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "succeeded",
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_assigned",
        source: "unrelated_followup",
      },
      startedAt: unrelatedRunAt,
      finishedAt: unrelatedRunAt,
      createdAt: unrelatedRunAt,
      updatedAt: unrelatedRunAt,
    });

    const heartbeat = createHeartbeat();
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.continuationRequeued).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const runs = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    const recoveryRun = runs.find(
      (row) => (row.contextSnapshot as Record<string, unknown> | null)?.source === "issue.interaction_continuation_recovery",
    );
    expect(recoveryRun?.contextSnapshot).toMatchObject({
      issueId,
      interactionId,
      interactionStatus: "accepted",
      source: "issue.interaction_continuation_recovery",
    });
  });

  // Scenario 5: enqueue-failure at accept time is no longer a silent permanent
  // stall. When the accept-time continuation wake is dropped (routes/issues.ts fire-and-forget
  // enqueue swallowed the error), the issue is left in_review with an accepted interaction but
  // *no* wake request and *no* run at all. Pre-P1 the recovery sweep skipped in_review issues
  // lacking an execution policy, so this limbo persisted forever. The sweep now requeues it.
  it("recovers a plan approval whose accept-time continuation wake enqueue was silently dropped", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const interactionId = randomUUID();
    const resolvedAt = new Date("2026-03-19T00:05:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Approved plan whose wake enqueue was dropped",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      createdByAgentId: agentId,
      resolvedByUserId: "responsible-user",
      resolvedAt,
      updatedAt: resolvedAt,
      payload: { version: 1, prompt: "Approve the plan?" },
      result: { outcome: "accepted" },
    });

    // Precondition of the silent-enqueue-drop bug: the accept produced no wake and no run.
    const priorWakeups = await db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.companyId, companyId));
    expect(priorWakeups).toHaveLength(0);
    const priorRuns = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.companyId, companyId));
    expect(priorRuns).toHaveLength(0);

    const heartbeat = createHeartbeat();
    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.continuationRequeued).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const run = await db
      .select({ agentId: heartbeatRuns.agentId, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(run?.agentId).toBe(agentId);
    expect(run?.contextSnapshot).toMatchObject({
      issueId,
      interactionId,
      continuationRecoveryInteractionId: interactionId,
      interactionStatus: "accepted",
      source: "issue.interaction_continuation_recovery",
    });

    const wakeup = await db
      .select({ payload: agentWakeupRequests.payload })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup).not.toBeNull();
    expect((wakeup?.payload as Record<string, unknown> | null)?.issueId).toBe(issueId);
  });

  // Scenario 3 (restart durability): a bounded continuation retry scheduled
  // before a server restart survives it. Promotion is DB-driven (scheduled_retry rows +
  // promoteDueScheduledRetries), not an in-memory setTimeout — so a brand-new heartbeat
  // service instance with empty in-memory state still promotes the due retry.
  it("promotes a scheduled plan-approval continuation retry after a simulated server restart", async () => {
    const { companyId, agentId, runId, issueId } = await seedQueuedIssueRunFixture();
    const interactionId = randomUUID();
    const now = new Date("2026-03-19T00:10:00.000Z");

    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      createdByAgentId: agentId,
      resolvedByUserId: "responsible-user",
      resolvedAt: now,
      payload: {
        version: 1,
        prompt: "Approve the plan?",
        target: { type: "issue_document", issueId, key: "plan", revisionId: randomUUID() },
      },
      result: { version: 1, outcome: "accepted" },
    });
    await db
      .update(heartbeatRuns)
      .set({
        status: "failed",
        error: "workspace validation failed before dispatch",
        errorCode: "workspace_validation_failed",
        resultJson: {},
        finishedAt: now,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: INTERACTION_CONTINUATION_INFRA_WAKE_REASON,
          retryReason: INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
          mutation: "interaction",
          interactionId,
          interactionKind: "request_confirmation",
          interactionStatus: "accepted",
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    await db
      .update(issues)
      .set({ status: "in_review", executionRunId: runId })
      .where(eq(issues.id, issueId));

    // Service instance that scheduled the retry (pre-restart).
    const preRestart = createHeartbeat();
    const scheduled = await preRestart.scheduleBoundedRetry(runId, {
      now,
      retryReason: INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
      wakeReason: INTERACTION_CONTINUATION_INFRA_WAKE_REASON,
      maxAttempts: 3,
    });
    expect(scheduled.outcome).toBe("scheduled");
    if (scheduled.outcome !== "scheduled") return;

    const beforePromotion = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, scheduled.run.id))
      .then((rows) => rows[0] ?? null);
    expect(beforePromotion?.status).toBe("scheduled_retry");

    // Simulate a server restart: no in-memory process/timer state carries over.
    runningProcesses.clear();
    const restarted = createHeartbeat();
    const promotion = await restarted.promoteDueScheduledRetries(scheduled.dueAt);
    expect(promotion).toEqual({ promoted: 1, runIds: [scheduled.run.id] });

    const promoted = await db
      .select({ status: heartbeatRuns.status, retryOfRunId: heartbeatRuns.retryOfRunId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, scheduled.run.id))
      .then((rows) => rows[0] ?? null);
    expect(promoted).toMatchObject({ status: "queued", retryOfRunId: runId });
  });

  it("still re-enqueues stranded assigned todo recovery when an old queued wake exists", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "failed",
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      status: "queued",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.assignmentDispatched).toBe(0);
    expect(result.dispatchRequeued).toBe(1);
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);

    const retryRun = runs.find((row) => row.id !== runId);
    expect((retryRun?.contextSnapshot as Record<string, unknown>)?.retryReason).toBe("assignment_recovery");
    expect(retryRun?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");
    if (retryRun) {
      await waitForRunToSettle(heartbeat, retryRun.id);
    }
  });

  it("blocks assigned todo work after the one automatic dispatch recovery was already used", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "failed",
      retryReason: "assignment_recovery",
      runErrorCode: "process_lost",
      runError: "Authorization: Bearer sk-test-recovery-secret",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.dispatchRequeued).toBe(0);
    expect(result.escalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");

    const recovery = await expectStrandedRecoveryArtifacts({
      companyId,
      agentId,
      issueId,
      runId,
      previousStatus: "todo",
      retryReason: "assignment_recovery",
      cause: "process_lost",
    });
    expect(JSON.stringify(recovery.evidence)).not.toContain("sk-test-recovery-secret");
    // Positive: errorCode is surfaced (it's a stable classifier, not
    // sensitive). Redacted message text follows it so the recovery agent
    // can see what happened without leaking the embedded bearer token.
    expect(String(recovery.evidence.latestRunFailureSummary)).toContain("`process_lost`");
    expect(String(recovery.evidence.latestRunFailureSummary)).toContain("Authorization: Bearer ***REDACTED***");

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("retried dispatch");
    // Failure summary surfaces the errorCode (and a redacted error message
    // when present) so the recovery agent can see WHY the original assignee
    // failed without inspecting the linked run. Secrets are still scrubbed
    // — see the explicit `not.toContain` assertion above where applicable.
    expect(comments[0]?.body).toContain("Latest retry failure:");
    expect(comments[0]?.body).toContain(`Recovery action: \`${recovery.id}\``);
  });

  it("assigns open unassigned blockers back to their creator agent", async () => {
    const companyId = randomUUID();
    const creatorAgentId = randomUUID();
    const blockedAssigneeAgentId = randomUUID();
    const blockerIssueId = randomUUID();
    const blockedIssueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: creatorAgentId,
        companyId,
        name: "SecurityEngineer",
        role: "engineer",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: blockedAssigneeAgentId,
        companyId,
        name: "CodexCoder",
        role: "engineer",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(issues).values([
      {
        id: blockerIssueId,
        companyId,
        title: "Fix blocker",
        status: "todo",
        priority: "high",
        createdByAgentId: creatorAgentId,
        responsibleUserId: "responsible-user",
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
      },
      {
        id: blockedIssueId,
        companyId,
        title: "Blocked work",
        status: "blocked",
        priority: "high",
        assigneeAgentId: blockedAssigneeAgentId,
        responsibleUserId: "responsible-user",
        issueNumber: 2,
        identifier: `${issuePrefix}-2`,
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
      createdByAgentId: creatorAgentId,
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.orphanBlockersAssigned).toBe(1);
    expect(result.issueIds).toContain(blockerIssueId);

    const blocker = await db
      .select()
      .from(issues)
      .where(eq(issues.id, blockerIssueId))
      .then((rows) => rows[0] ?? null);
    expect(blocker?.assigneeAgentId).toBe(creatorAgentId);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, blockerIssueId));
    expect(comments[0]?.body).toContain("Assigned Orphan Blocker");
    expect(comments[0]?.body).toContain(`[${issuePrefix}-2](/${issuePrefix}/issues/${issuePrefix}-2)`);

    const wakeups = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, creatorAgentId));
    expect(wakeups).toEqual([
      expect.objectContaining({
        reason: "issue_assigned",
        payload: expect.objectContaining({
          issueId: blockerIssueId,
          mutation: "unassigned_blocker_recovery",
        }),
      }),
    ]);

    const runId = wakeups[0]?.runId;
    if (runId) {
      await waitForRunToSettle(heartbeat, runId);
    }
  });

  it("re-enqueues continuation for stranded in-progress work with no active run", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.dispatchRequeued).toBe(0);
    expect(result.continuationRequeued).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);

    const retryRun = runs.find((row) => row.id !== runId);
    expect(retryRun?.id).toBeTruthy();
    expect((retryRun?.contextSnapshot as Record<string, unknown>)?.retryReason).toBe("issue_continuation_needed");
    expect(retryRun?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");
    if (retryRun) {
      await waitForRunToSettle(heartbeat, retryRun.id);
    }
  });

  it("does not continue seeded in-progress work that has no run linkage", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Seeded in-flight work",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: null,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      startedAt: new Date("2026-03-19T00:00:00.000Z"),
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.dispatchRequeued).toBe(0);
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.skipped).toBe(1);

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(0);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.status).toBe("in_progress");
    expect(issue?.executionRunId).toBeNull();
  });

  it("classifies actionable plan-only recovery and enqueues one liveness continuation", async () => {
    mockAdapterExecute.mockResolvedValueOnce({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "I will inspect the repo next and then implement the fix.",
      provider: "test",
      model: "test-model",
      resultJson: { summary: "I will inspect the repo next and then implement the fix." },
    });
    const { agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
    });

    await heartbeat.reconcileStrandedAssignedIssues();

    const livenessWake = await waitForValue(async () => {
      const rows = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
      return rows.find((row) => row.reason === "run_liveness_continuation") ?? null;
    });
    expect(livenessWake).toBeTruthy();
    expect(livenessWake?.payload).toMatchObject({
      issueId,
      livenessState: "plan_only",
      continuationAttempt: 1,
    });

    const sourceRunId = (livenessWake?.payload as Record<string, unknown> | null)?.sourceRunId;
    expect(sourceRunId).toBeTruthy();
    const sourceRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, String(sourceRunId)))
      .then((rows) => rows[0] ?? null);
    if (sourceRun?.id) {
      await waitForRunToSettle(heartbeat, sourceRun.id, 5_000);
    }
    expect(sourceRun?.id).not.toBe(runId);
    expect(sourceRun?.livenessState).toBe("plan_only");
  });

  it("treats a plan document update as progress and does not enqueue liveness continuation", async () => {
    const { agentId, companyId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
    });
    mockAdapterExecute.mockImplementationOnce(async (ctx: { runId: string }) => {
      const documentId = randomUUID();
      const revisionId = randomUUID();
      await db.insert(documents).values({
        id: documentId,
        companyId,
        title: "Plan",
        format: "markdown",
        latestBody: "# Plan\n\n- Inspect files\n- Implement fix",
        latestRevisionId: revisionId,
        latestRevisionNumber: 1,
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
      });
      await db.insert(documentRevisions).values({
        id: revisionId,
        companyId,
        documentId,
        revisionNumber: 1,
        title: "Plan",
        format: "markdown",
        body: "# Plan\n\n- Inspect files\n- Implement fix",
        createdByAgentId: agentId,
        createdByRunId: ctx.runId,
      });
      await db.insert(issueDocuments).values({
        companyId,
        issueId,
        documentId,
        key: "plan",
      });
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Plan:\n- Inspect files\n- Implement fix",
        provider: "test",
        model: "test-model",
        resultJson: { summary: "Plan:\n- Inspect files\n- Implement fix" },
      };
    });

    await heartbeat.reconcileStrandedAssignedIssues();

    const retryRun = await waitForValue(async () => {
      const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
      return rows.find((row) => row.id !== runId && row.livenessState === "advanced") ?? null;
    }, 120_000);
    if (retryRun?.id) {
      await waitForRunToSettle(heartbeat, retryRun.id, 5_000);
    }
    expect(retryRun?.livenessState).toBe("advanced");

    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakes.some((row) => row.reason === "run_liveness_continuation")).toBe(false);
  });
  it("blocks stranded in-progress work after the continuation retry was already used", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      // BLO-16182: default-classified code — escalates at one attempt
      // (process_lost is now transient / 3-attempt).
      runErrorCode: "adapter_exit_code",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");

    const recovery = await expectStrandedRecoveryArtifacts({
      companyId,
      agentId,
      issueId,
      runId,
      previousStatus: "in_progress",
      retryReason: "issue_continuation_needed",
    });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("retried continuation");
    // Failure summary surfaces the errorCode (and a redacted error message
    // when present) so the recovery agent can see WHY the original assignee
    // failed without inspecting the linked run. Secrets are still scrubbed
    // — see the explicit `not.toContain` assertion above where applicable.
    expect(comments[0]?.body).toContain("Latest retry failure:");
    expect(comments[0]?.body).toContain(`Recovery action: \`${recovery.id}\``);
  });

  it("emits issue.escalation.needs_human_decision once when stranded assigned recovery blocks the issue", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      // BLO-16182: default-classified code — escalates at one attempt
      // (process_lost is now transient / 3-attempt).
      runErrorCode: "adapter_exit_code",
    });

    const firstResult = await heartbeat.reconcileStrandedAssignedIssues();
    expect(firstResult.escalated).toBe(1);

    const event = await waitForValue(async () => {
      await drainOutbox();
      return emittedPluginEvents.find(
        (item) => item.eventType === "issue.escalation.needs_human_decision" && item.entityId === issueId,
      ) ?? null;
    });

    expect(event).toMatchObject({
      eventType: "issue.escalation.needs_human_decision",
      actorType: "system",
      actorId: "system",
      entityType: "issue",
      entityId: issueId,
      companyId,
      payload: expect.objectContaining({
        issueId,
        identifier: expect.stringMatching(/^T[A-F0-9]{6}-1$/),
        title: "Recover stranded assigned work",
        assigneeAgentId: agentId,
        assigneeAgentName: "CodexCoder",
        blockedByIssueIds: [],
        originSweep: "recovery.reconcile_stranded_assigned_issue",
        transitionedAt: expect.any(String),
      }),
    });
    expect(new Date(String((event?.payload as { transitionedAt?: string } | undefined)?.transitionedAt)).toString()).not.toBe("Invalid Date");

    for (let index = 0; index < 2; index += 1) {
      const repeatResult = await heartbeat.reconcileStrandedAssignedIssues();
      expect(repeatResult.escalated).toBe(0);
    }

    await drainOutbox();
    const matchingEvents = emittedPluginEvents.filter(
      (item) => item.eventType === "issue.escalation.needs_human_decision" && item.entityId === issueId,
    );
    expect(matchingEvents).toHaveLength(1);
  });

  it("keeps dependency-blocked work on its non-invokable assignee without creating takeover recovery", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
    });
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Unresolved dependency",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 2,
      identifier: `BLOCK-${blockerIssueId.slice(0, 8)}`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: issueId,
      type: "blocks",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(0);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue).toMatchObject({ status: "blocked", assigneeAgentId: agentId });
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId))).toHaveLength(0);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakes.some((wake) => wake.reason === "source_scoped_recovery_action")).toBe(false);
  });

  it("does not oscillate dependency-ready work when a paused assignee cannot receive a wake", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
    });
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Resolved dependency",
      status: "done",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 2,
      identifier: `BLOCK-${blockerIssueId.slice(0, 8)}`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: issueId,
      type: "blocks",
    });

    for (let index = 0; index < 2; index += 1) {
      const result = await heartbeat.reconcileStrandedAssignedIssues();
      expect(result.escalated).toBe(0);
      const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
      expect(issue).toMatchObject({ status: "in_progress", assigneeAgentId: agentId });
    }

    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId))).toHaveLength(0);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakes.some((wake) => wake.status === "queued")).toBe(false);
  });

  it("requeues dependency-blocked review work to its assignee when its blocker resolves before recovery reconciliation", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
    });
    const reviewerAgentId = randomUUID();
    const stageId = randomUUID();
    await db.insert(agents).values({
      id: reviewerAgentId,
      companyId,
      name: "RecoveryReviewer",
      role: "reviewer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.update(issues).set({
      status: "in_review",
      checkoutRunId: null,
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
        returnAssignee: { type: "agent", agentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, issueId));
    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Dependency resolved during recovery",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 2,
      identifier: `BLOCK-${blockerIssueId.slice(0, 8)}`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: issueId,
      type: "blocks",
    });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, blockerIssueId));

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(0);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue).toMatchObject({ status: "todo", assigneeAgentId: agentId });
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakes).toContainEqual(expect.objectContaining({
      reason: "issue_blockers_resolved",
      idempotencyKey: `issue_blockers_resolved:${issueId}:${blockerIssueId}`,
    }));
    const reviewerWakes = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, reviewerAgentId));
    expect(reviewerWakes.some((wake) => wake.reason === "issue_blockers_resolved")).toBe(false);
  });

  it("leaves dependency-ready review work unchanged when its assignee wake is declined", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      runErrorCode: "issue_dependencies_blocked",
    });
    await db.update(issues).set({ status: "in_review", checkoutRunId: null }).where(eq(issues.id, issueId));
    await db.update(agents).set({
      runtimeConfig: { heartbeat: { wakeOnDemand: false } },
    }).where(eq(agents.id, agentId));
    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Resolved dependency whose wake is declined",
      status: "done",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 2,
      identifier: `BLOCK-${blockerIssueId.slice(0, 8)}`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: issueId,
      type: "blocks",
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(0);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue).toMatchObject({ status: "in_review", assigneeAgentId: agentId });
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakes.some((wake) => wake.status === "queued")).toBe(false);
  });

  // BLO-29604. BLO-19123's F2 (`3830d7bc`) added an arm keyed on
  // `errorCode === "issue_dependencies_blocked" && (status === "in_review" || !agentInvokable)`
  // that `continue`s before the review-participant block. Both of that arm's outputs need a
  // blocker row: `blocked` needs an unresolved one, and its wake is keyed on
  // `blockerIssueIds[0]`. With ZERO blocker rows it was a no-op that still `continue`d, so a
  // review-stage strand got no recovery action, no blockers-resolved wake, and no scheduler
  // dispatch (an `in_review` issue with a pending stage is never re-dispatched).
  //
  // That zero-blocker shape is the common one, not the edge case: it is 24/24 of the
  // escalations BLO-27463 measured 2026-08-09..18, because provider rate-limit/quota parks
  // are finalized carrying this error code on issues that never had a dependency at all.
  //
  // These three cases are the whole ladder — requeue while the reviewer can run, escalate
  // when it cannot, escalate once the requeue itself has failed.
  async function seedZeroBlockerReviewDependencyStrand() {
    const fixture = await seedInReviewParticipantRunFixture();
    const { companyId, agentId, issueId, runId, wakeupRequestId, stageId } = fixture;
    const sourceAssigneeAgentId = randomUUID();
    const finishedAt = new Date("2026-03-19T00:05:00.000Z");
    const providerCapacityError =
      "Latest retry failure: provider rate-limit/quota window — the provider advertised " +
      "availability no earlier than 2026-08-13T01:17:00.262Z (surfaced as `issue_dependencies_blocked`).";

    await db.insert(agents).values({
      id: sourceAssigneeAgentId,
      companyId,
      name: "CodexImplementor",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.update(issues).set({
      assigneeAgentId: sourceAssigneeAgentId,
      executionRunId: null,
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId, userId: null },
        returnAssignee: { type: "agent", agentId: sourceAssigneeAgentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, issueId));
    // Deliberately no issueRelations row: readiness is true and the blocker set is empty.
    await db.update(heartbeatRuns).set({
      status: "cancelled",
      startedAt: new Date("2026-03-19T00:00:00.000Z"),
      finishedAt,
      updatedAt: finishedAt,
      errorCode: "issue_dependencies_blocked",
      error: providerCapacityError,
    }).where(eq(heartbeatRuns.id, runId));
    await db.update(agentWakeupRequests).set({
      status: "cancelled",
      claimedAt: new Date("2026-03-19T00:00:00.000Z"),
      finishedAt,
      updatedAt: finishedAt,
      error: "provider rate-limit/quota window (surfaced as `issue_dependencies_blocked`)",
    }).where(eq(agentWakeupRequests.id, wakeupRequestId));

    return { ...fixture, sourceAssigneeAgentId };
  }

  it("requeues a zero-blocker in_review dependency-blocked participant instead of leaving it untouched (BLO-29604)", async () => {
    const { companyId, agentId, issueId, runId, stageId, sourceAssigneeAgentId } =
      await seedZeroBlockerReviewDependencyStrand();

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    // The dispatcher's refusal has expired — readiness is satisfied — so the reviewer is
    // exactly who should run. Requeue rather than parking the stage `blocked` under a
    // manager who cannot submit the decision.
    expect(result.reviewParticipantRequeued).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const retryRun = await db.select().from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((rows) => rows.find((row) => row.id !== runId) ?? null);
    expect(["queued", "running"]).toContain(retryRun?.status);
    expect(retryRun?.contextSnapshot).toMatchObject({
      issueId,
      wakeReason: "execution_review_participant_recovery",
      retryReason: "execution_review_participant_recovery",
      currentStageId: stageId,
      reviewRecoveryInstruction: expect.stringContaining("Submit the review decision now"),
    });

    // F2's guarantee is intact: no ownership transfer, no takeover artifact, and the review
    // stage is still pending rather than laundered into `blocked`.
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after).toMatchObject({ status: "in_review", assigneeAgentId: sourceAssigneeAgentId });
    expect(await db.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, companyId),
      eq(issueRecoveryActions.sourceIssueId, issueId),
    ))).toHaveLength(0);
  });

  it("escalates a zero-blocker in_review dependency-blocked strand whose participant cannot be invoked (BLO-29604)", async () => {
    const { companyId, agentId, issueId, sourceAssigneeAgentId } =
      await seedZeroBlockerReviewDependencyStrand();
    // The `!agentInvokable` half of F2's arm. Requeueing is impossible here, so the
    // acceptance criterion's other limb applies: an action attributed to the participant
    // stage. Note the action's `ownerAgentId` is NOT the participant — it cannot be, that
    // is the premise — so `cause` is what carries the attribution. What matters is that
    // the strand stops being silence.
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);
    const actions = await db.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, companyId),
      eq(issueRecoveryActions.sourceIssueId, issueId),
    ));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      cause: "execution_review_participant_recovery",
      returnOwnerAgentId: sourceAssigneeAgentId,
    });
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after.status).toBe("blocked");
  });

  it("escalates a zero-blocker in_review dependency-blocked strand once its own requeue has failed (BLO-29604)", async () => {
    const { companyId, agentId, issueId, runId } = await seedZeroBlockerReviewDependencyStrand();
    const heartbeat = createHeartbeat();

    expect((await heartbeat.reconcileStrandedAssignedIssues()).reviewParticipantRequeued).toBe(1);

    // Fail the requeued run the same way. `didAutomaticRecoveryFail` keys on the stamped
    // retryReason, so the ladder terminates here instead of requeueing forever.
    const failedAt = new Date("2026-03-19T00:15:00.000Z");
    const retryRun = await db.select().from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((rows) => rows.find((row) => row.id !== runId) ?? null);
    expect(retryRun).toBeTruthy();
    await db.update(heartbeatRuns).set({
      status: "cancelled",
      finishedAt: failedAt,
      updatedAt: failedAt,
      errorCode: "issue_dependencies_blocked",
    }).where(eq(heartbeatRuns.id, retryRun!.id));
    await db.update(agentWakeupRequests).set({
      status: "cancelled",
      finishedAt: failedAt,
      updatedAt: failedAt,
    }).where(eq(agentWakeupRequests.runId, retryRun!.id));

    const second = await heartbeat.reconcileStrandedAssignedIssues();

    expect(second.reviewParticipantRequeued).toBe(0);
    expect(second.escalated).toBe(1);
    const actions = await db.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, companyId),
      eq(issueRecoveryActions.sourceIssueId, issueId),
    ));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ cause: "execution_review_participant_recovery" });
  });

  // BLO-1498/BLO-5691: when an in-progress run fails with a non-retryable
  // workspace precondition, the recovery sweep must escalate to `blocked` on
  // the FIRST failure. Retrying would re-hit the same precondition and produce
  // another doomed run.
  it.each(["workspace_import_conflict", "workspace_repo_mismatch", "workspace_base_ref_unresolvable"])(
    "blocks stranded in-progress work immediately on non-retryable %s (no retry burnt)",
    async (runErrorCode) => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      // Crucially: no retryReason, so didAutomaticRecoveryFail() is FALSE.
      // The non-retryable errorCode is what must trigger escalation.
      runErrorCode,
      runError: "Workspace import into /srv/paperclip/workspace hit 1 path conflict: release-eng-tmp/magma-blo-1475/orc8r/cloud/go/serde/doc.go",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");

    // Recovery artifact still gets created so the recovery owner has somewhere
    // to act, but no continuation wake is queued for the source agent.
    await expectStrandedRecoveryArtifacts({
      companyId,
      agentId,
      issueId,
      runId,
      previousStatus: "in_progress",
      retryReason: "unknown",
    });
    const wakeRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeRows.some((row) => row.reason === "issue_continuation_needed")).toBe(false);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(`non-retryable code \`${runErrorCode}\``);
    expect(comments[0]?.body).toContain("Retrying would re-hit the same environment precondition");
  });

  // BLO-1498: same non-retryable rule applies to assigned `todo` work that
  // failed in dispatch. We must not burn the single dispatch retry against a
  // precondition that won't change.
  it.each(["workspace_import_conflict", "workspace_repo_mismatch", "workspace_base_ref_unresolvable"])(
    "blocks assigned todo work immediately on non-retryable %s (no retry burnt)",
    async (runErrorCode) => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "failed",
      runErrorCode,
      runError: "Workspace import into /srv/paperclip/workspace hit 1 path conflict",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.dispatchRequeued).toBe(0);
    expect(result.escalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");

    await expectStrandedRecoveryArtifacts({
      companyId,
      agentId,
      issueId,
      runId,
      previousStatus: "todo",
      retryReason: "unknown",
    });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(`non-retryable code \`${runErrorCode}\``);
  });

  // BLO-5681 / BLO-10889 (BLO-10866 WS2): when a stranded source issue's
  // latest terminal failure is a structural zero-token pre-model startup
  // wedge (context_overflow / context_length_exceeded / startup_error_pre_model),
  // do NOT spawn a stranded_issue_recovery wrapper — a wrapper inherits the
  // same wedged session and produces another zero-token failed run. Instead
  // of escalating straight to `blocked` on the FIRST occurrence, clear the
  // agent's persisted task session and retry ONCE (BLO-10889) — a fresh
  // session breaks the BLO-5378 → BLO-5676-style loop when the wedge really
  // was session-poisoning, without giving up the same-agent self-heal that
  // BLO-10866 identified as missing.
  it("resets the task session and retries once on a zero-token context_overflow startup failure, instead of blocking immediately (BLO-10889)", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      runErrorCode: "context_overflow",
      runError: "Context window exceeded before first model turn",
      runUsageJson: { inputTokens: 0, outputTokens: 0 },
    });

    // Simulate a persisted task session for this issue so we can prove it
    // gets cleared rather than resumed by the retry.
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "codex_local",
      taskKey: issueId,
      sessionParamsJson: { sessionId: "poisoned-session-1" },
      sessionDisplayId: "poisoned-session-1",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.zeroTokenStartupFailureBlocked).toBe(0);
    expect(result.zeroTokenSessionResetRetried).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    // Issue stays in_progress — this is a retry, not an escalation.
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");

    // No stranded_issue_recovery wrapper — same rationale as BLO-5681, the
    // retry is a direct wake on the same agent/issue, not a sub-issue.
    const recoveryWrappers = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, "stranded_issue_recovery"),
          eq(issues.originId, issueId),
        ),
      );
    expect(recoveryWrappers).toHaveLength(0);

    // The poisoned task session was cleared.
    const remainingSessions = await db
      .select()
      .from(agentTaskSessions)
      .where(and(eq(agentTaskSessions.companyId, companyId), eq(agentTaskSessions.agentId, agentId)));
    expect(remainingSessions).toHaveLength(0);

    // A fresh retry wake WAS dispatched (unlike BLO-5681's no-wrapper case,
    // which suppresses the wake entirely because a reset makes the retry safe).
    const wakeRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeRows.some((row) => row.reason === "issue_zero_token_session_reset")).toBe(true);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("zero-token startup wedge");
    expect(comments[0]?.body).toContain("reset");
  });

  it("startup reconciliation clears a stale opencode_k8s session and queues immediate recovery", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      runErrorCode: "adapter_failed",
      runError: "Session unavailable",
      adapterType: "opencode_k8s",
      agentStatus: "error",
    });

    const historicalTaskKey = randomUUID();
    const failedRun = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]!);
    const { adapterType: _adapterType, ...legacyContextSnapshot } = failedRun.contextSnapshot ?? {};
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: { ...legacyContextSnapshot, taskKey: historicalTaskKey },
        sessionIdBefore: "stale-opencode-session",
      })
      .where(eq(heartbeatRuns.id, runId));

    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "opencode_k8s",
      taskKey: historicalTaskKey,
      sessionParamsJson: { sessionId: "stale-opencode-session" },
      sessionDisplayId: "stale-opencode-session",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.zeroTokenSessionResetRetried).toBe(1);
    expect(result.escalated).toBe(0);
    await expect(
      db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId)),
    ).resolves.toHaveLength(0);

    const wakeRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeRows.some((row) => row.reason === "issue_zero_token_session_reset")).toBe(true);
    const retryRun = await db
      .select({ retryOfRunId: heartbeatRuns.retryOfRunId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, runId))
      .then((rows) => rows[0] ?? null);
    expect(retryRun?.retryOfRunId).toBe(runId);
  });

  it("accounts for a session reset attempt before a fast claimant can schedule another retry", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      runErrorCode: "session_unavailable",
      runError: "Session unavailable",
      adapterType: "opencode_k8s",
    });

    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "opencode_k8s",
      taskKey: issueId,
      sessionParamsJson: { sessionId: "stale-racing-session" },
      sessionDisplayId: "stale-racing-session",
    });

    let raced = false;
    let observedAttempt: number | null = null;
    let secondScheduleOutcome: string | null = null;
    let raceHeartbeat!: ReturnType<typeof heartbeatService>;
    raceHeartbeat = createHeartbeat({
      penstockAvailabilityGate: allowPenstockGate,
      skipQueuedRunDispatch: true,
      beforeQueuedRunDispatchForTest: async (queuedRun) => {
        if (raced || queuedRun.contextSnapshot?.retryReason !== "zero_token_session_reset") return;
        raced = true;
        observedAttempt = queuedRun.scheduledRetryAttempt;
        await expect(
          db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId)),
        ).resolves.toHaveLength(0);

        await db
          .update(issues)
          .set({ executionRunId: queuedRun.id })
          .where(eq(issues.id, issueId));
        const failedReset = await db
          .update(heartbeatRuns)
          .set({
            status: "failed",
            errorCode: "session_unavailable",
            error: "Session unavailable",
            usageJson: { inputTokens: 0, outputTokens: 0 },
            finishedAt: new Date(),
          })
          .where(eq(heartbeatRuns.id, queuedRun.id))
          .returning()
          .then((rows) => rows[0]!);
        const firstSchedule = await raceHeartbeat.scheduleBoundedRetry(failedReset.id, {
          retryReason: "session_unavailable",
          wakeReason: "session_unavailable_retry",
          maxAttempts: 2,
          delayMs: 30_000,
        });
        if (firstSchedule.outcome !== "scheduled") {
          throw new Error(`Expected the fast claimant to schedule attempt 2: ${JSON.stringify(firstSchedule)}`);
        }

        await db
          .update(heartbeatRuns)
          .set({
            status: "failed",
            errorCode: "session_unavailable",
            error: "Session unavailable",
            usageJson: { inputTokens: 0, outputTokens: 0 },
            finishedAt: new Date(),
          })
          .where(eq(heartbeatRuns.id, firstSchedule.run.id));
        const secondSchedule = await raceHeartbeat.scheduleBoundedRetry(firstSchedule.run.id, {
          retryReason: "session_unavailable",
          wakeReason: "session_unavailable_retry",
          maxAttempts: 2,
          delayMs: 30_000,
        });
        secondScheduleOutcome = secondSchedule.outcome;
      },
    });

    const result = await raceHeartbeat.reconcileStrandedAssignedIssues();

    expect(result.zeroTokenSessionResetRetried).toBe(1);
    expect(observedAttempt).toBe(1);
    expect(secondScheduleOutcome).toBe("retry_exhausted");
    const retryRuns = await db
      .select({ attempt: heartbeatRuns.scheduledRetryAttempt })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(retryRuns.filter((run) => run.attempt > 0).map((run) => run.attempt).sort()).toEqual([1, 2]);
  });

  it("does not clear the current assignee session from an older assignee failure", async () => {
    const { companyId, agentId: previousAgentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      runErrorCode: "adapter_failed",
      runError: "Session unavailable",
      adapterType: "opencode_k8s",
    });
    const currentAgentId = randomUUID();
    await db.insert(agents).values({
      id: currentAgentId,
      companyId,
      name: "CurrentOpenCodeAgent",
      role: "engineer",
      status: "idle",
      adapterType: "opencode_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.update(issues).set({ assigneeAgentId: currentAgentId }).where(eq(issues.id, issueId));
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId: currentAgentId,
      adapterType: "opencode_k8s",
      taskKey: issueId,
      sessionParamsJson: { sessionId: "healthy-current-session" },
      sessionDisplayId: "healthy-current-session",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.zeroTokenSessionResetRetried).toBe(0);
    await expect(
      db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, currentAgentId)),
    ).resolves.toHaveLength(1);
    const wakeRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, currentAgentId));
    expect(wakeRows.some((row) => row.reason === "issue_zero_token_session_reset")).toBe(false);
    expect(previousAgentId).not.toBe(currentAgentId);
  });

  it("does not treat legacy session-unavailable text as an OpenCode failure for other adapters", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      runErrorCode: "adapter_failed",
      runError: "Session unavailable",
      adapterType: "claude_k8s",
    });
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "claude_k8s",
      taskKey: issueId,
      sessionParamsJson: { sessionId: "healthy-claude-session" },
      sessionDisplayId: "healthy-claude-session",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.zeroTokenSessionResetRetried).toBe(0);
    await expect(
      db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId)),
    ).resolves.toHaveLength(1);
  });

  it("does not reclassify a historical non-OpenCode failure after adapter reconfiguration", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      runErrorCode: "adapter_failed",
      runError: "Session unavailable",
      adapterType: "claude_k8s",
    });
    const historicalTaskKey = randomUUID();
    const failedRun = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]!);
    const { adapterType: _adapterType, ...legacyContextSnapshot } = failedRun.contextSnapshot ?? {};
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: { ...legacyContextSnapshot, taskKey: historicalTaskKey },
        sessionIdBefore: "historical-claude-session",
      })
      .where(eq(heartbeatRuns.id, runId));
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "claude_k8s",
      taskKey: historicalTaskKey,
      sessionParamsJson: { sessionId: "historical-claude-session" },
      sessionDisplayId: "historical-claude-session",
    });
    await db.update(agents).set({ adapterType: "opencode_k8s" }).where(eq(agents.id, agentId));

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.zeroTokenSessionResetRetried).toBe(0);
    expect(result.escalated).toBe(1);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");
  });

  it("does not clear a reconfigured adapter session after a typed OpenCode failure", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      runErrorCode: "session_unavailable",
      runError: "Session unavailable",
      adapterType: "opencode_k8s",
    });
    await db.update(agents).set({ adapterType: "claude_k8s" }).where(eq(agents.id, agentId));
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "claude_k8s",
      taskKey: issueId,
      sessionParamsJson: { sessionId: "healthy-claude-session" },
      sessionDisplayId: "healthy-claude-session",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.zeroTokenSessionResetRetried).toBe(0);
    expect(result.escalated).toBe(1);
    await expect(
      db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId)),
    ).resolves.toHaveLength(1);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");
  });

  it("blocks an exhausted ordinary session-unavailable chain without starting a reset chain", async () => {
    const { agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "session_unavailable",
      runErrorCode: "session_unavailable",
      runError: "Session unavailable",
      runUsageJson: { inputTokens: 0, outputTokens: 0 },
      adapterType: "opencode_k8s",
      scheduledRetryAttempt: 2,
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.zeroTokenSessionResetRetried).toBe(0);
    expect(result.zeroTokenStartupFailureBlocked).toBe(1);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");
    const wakeRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeRows.some((row) => row.reason === "issue_zero_token_session_reset")).toBe(false);
  });

  it("blocks an exhausted session-unavailable reset chain without another wake", async () => {
    const { agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "zero_token_session_reset",
      runErrorCode: "session_unavailable",
      runError: "Session unavailable",
      runUsageJson: { inputTokens: 0, outputTokens: 0 },
      adapterType: "opencode_k8s",
      scheduledRetryAttempt: 2,
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.zeroTokenSessionResetRetried).toBe(0);
    expect(result.zeroTokenStartupFailureBlocked).toBe(1);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");
    const wakeRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeRows.some((row) => row.reason === "issue_zero_token_session_reset")).toBe(false);
    expect(wakeRows.some((row) => row.reason === "session_unavailable_retry")).toBe(false);
  });

  // BLO-10889: if the reset-and-retry attempt ALSO fails with the same
  // zero-token signature, the wedge isn't session-poisoning (or the reset
  // didn't help) — fall back to the original BLO-5681 blocked-escalation
  // instead of resetting forever.
  it("escalates to blocked when the reset-and-retry attempt itself fails with zero tokens again (BLO-10889)", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "zero_token_session_reset",
      runErrorCode: "context_overflow",
      runError: "Context window exceeded before first model turn",
      runUsageJson: { inputTokens: 0, outputTokens: 0 },
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.continuationRequeued).toBe(0);
    expect(result.zeroTokenSessionResetRetried).toBe(0);
    expect(result.escalated).toBe(1);
    expect(result.zeroTokenStartupFailureBlocked).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");

    const recoveryWrappers = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, "stranded_issue_recovery"),
          eq(issues.originId, issueId),
        ),
      );
    expect(recoveryWrappers).toHaveLength(0);

    // No further retry wake — the one-shot reset already happened.
    const wakeRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeRows.some((row) => row.reason === "issue_continuation_needed")).toBe(false);
    expect(wakeRows.some((row) => row.reason === "issue_zero_token_session_reset")).toBe(false);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("context_overflow");
    expect(comments[0]?.body).toContain("burned zero tokens");
    expect(comments[0]?.body).toContain("BLO-5681");
  });

  // BLO-5681 / BLO-10889: same reset-and-retry-then-escalate shape fires in
  // the assigned-todo branch. An absent usage blob counts as zero work, so a
  // startup_error_pre_model failure with no usageJson at all still routes
  // through the reset-and-retry path on its first occurrence.
  it("resets the task session and retries once on a zero-token startup_error_pre_model failure for an assigned todo issue (BLO-10889)", async () => {
    const { companyId, issueId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "failed",
      runErrorCode: "startup_error_pre_model",
      runError: "Adapter crashed before the first model turn",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.dispatchRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.zeroTokenStartupFailureBlocked).toBe(0);
    expect(result.zeroTokenSessionResetRetried).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("todo");

    const recoveryWrappers = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, "stranded_issue_recovery"),
          eq(issues.originId, issueId),
        ),
      );
    expect(recoveryWrappers).toHaveLength(0);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("zero-token startup wedge");
    expect(comments[0]?.body).toContain("reset");
  });

  it("blocks assigned todo work when the reset-and-retry attempt itself fails with zero tokens again (BLO-10889)", async () => {
    const { companyId, issueId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "failed",
      retryReason: "zero_token_session_reset",
      runErrorCode: "startup_error_pre_model",
      runError: "Adapter crashed before the first model turn",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.dispatchRequeued).toBe(0);
    expect(result.zeroTokenSessionResetRetried).toBe(0);
    expect(result.escalated).toBe(1);
    expect(result.zeroTokenStartupFailureBlocked).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");

    const recoveryWrappers = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, "stranded_issue_recovery"),
          eq(issues.originId, issueId),
        ),
      );
    expect(recoveryWrappers).toHaveLength(0);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("startup_error_pre_model");
    expect(comments[0]?.body).toContain("skipped automatic dispatch recovery");
  });

  // BLO-5681 counterfactual: a transient `rate_limit_exhausted` retry
  // failure must STILL create a source-scoped recovery action. The zero-token
  // gate must not over-trigger on transient failure codes that happen to
  // report zero usage on the failing attempt.
  it("still creates a recovery action for a transient rate_limit_exhausted continuation retry, even at zero tokens (BLO-5681 counterfactual)", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      runErrorCode: "rate_limit_exhausted",
      runError: "Provider rate limit exhausted",
      runUsageJson: { inputTokens: 0, outputTokens: 0 },
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.escalated).toBe(1);
    expect(result.zeroTokenStartupFailureBlocked).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");

    // Source-scoped recovery action path is unchanged: the action still exists,
    // but no issue-backed wrapper is created for the source.
    await expectStrandedRecoveryArtifacts({
      companyId,
      agentId,
      issueId,
      runId,
      previousStatus: "in_progress",
      retryReason: "issue_continuation_needed",
    });
  });

  it("redacts error-code-only stranded recovery failures in issue copy", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      runErrorCode: "adapter_exit_code",
      runError: null,
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.escalated).toBe(1);

    const recovery = await expectStrandedRecoveryArtifacts({
      companyId,
      agentId,
      issueId,
      runId,
      previousStatus: "in_progress",
      retryReason: "issue_continuation_needed",
    });
    expect(String(recovery.evidence.latestRunFailureSummary)).toContain("Latest retry failure:");
    expect(String(recovery.evidence.latestRunFailureSummary)).toContain("`adapter_exit_code`");
    expect(String(recovery.evidence.latestRunFailureSummary)).not.toContain("- Failure: none recorded");

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    // Failure summary surfaces the errorCode (and a redacted error message
    // when present) so the recovery agent can see WHY the original assignee
    // failed without inspecting the linked run. Secrets are still scrubbed
    // — see the explicit `not.toContain` assertion above where applicable.
    expect(comments[0]?.body).toContain("Latest retry failure:");
    expect(comments[0]?.body).not.toContain("- Failure: none recorded");
  });

  it("renders the original assignee's MCPs and capability blurb in the recovery prompt", async () => {
    // BLO-3182 reproducer: original assignee has MCPs (figma, webflow) the
    // recovery agent doesn't. The prompt must surface these so the recovery
    // agent doesn't reflexively reassign.
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      runErrorCode: "adapter_exit_code",
      runError: null,
    });
    // Decorate the seeded agent with mcpServers + a capability blurb,
    // mirroring the live UXDesigner config that BLO-3182 was originally
    // assigned to.
    await db
      .update(agents)
      .set({
        capabilities: "Owns frontend execution + Webflow CMS edits.",
        adapterConfig: {
          mcpServers: {
            figma: { url: "http://figma-mcp.example", type: "http" },
            webflow: { url: "http://webflow-mcp.example", type: "http" },
          },
        },
      })
      .where(eq(agents.id, agentId));

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.escalated).toBe(1);

    const recovery = await expectStrandedRecoveryArtifacts({
      companyId,
      agentId,
      issueId,
      runId,
      previousStatus: "in_progress",
      retryReason: "issue_continuation_needed",
    });
    expect(recovery.evidence.originalAssigneeMcpKeys).toEqual(["figma", "webflow"]);
    expect(recovery.evidence.originalAssigneeCapabilities).toContain("Owns frontend execution + Webflow CMS edits.");
    // Reminder line nudges the recovery agent to compare capabilities
    // before reassigning.
    expect(recovery.nextAction).toContain("Restore a live execution path");
  });

  it("keeps retrying transient adapter_failed continuation runs before the cap", async () => {
    const { agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      runErrorCode: "adapter_failed",
      runError: "ssh: connection reset",
    });
    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.continuationRequeued).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);
    const retryRun = runs.find((row) => row.id !== runId);
    expect(retryRun?.contextSnapshot as Record<string, unknown> | undefined).toMatchObject({
      issueId,
      retryReason: "issue_continuation_needed",
      source: "issue.continuation_recovery",
    });
    if (retryRun) {
      await waitForRunToSettle(heartbeat, retryRun.id);
    }
  });

  it("reuses the raced stranded recovery action when duplicate active recovery creation conflicts", async () => {
    const { companyId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      // BLO-16182: default-classified code — escalates at one attempt
      // (process_lost is now transient / 3-attempt).
      runErrorCode: "adapter_exit_code",
    });

    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => heartbeat.reconcileStrandedAssignedIssues()),
    );
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);

    // BLO-19124: this race spends the entire per-owner wake budget — 8 concurrent reserves
    // against `defaultRecoveryActionMaxAttempts` — and reaching that budget is now TERMINAL:
    // the wake path retires the row to `escalated` and stamps the bound that retired it.
    //
    // The invariant this test exists to protect is DEDUPE (one row, not eight), and that is
    // unchanged. Only the query needed widening: `escalated` still holds
    // `issue_recovery_actions_active_source_uq`, so counting both active statuses is still
    // counting exactly the rows the uniqueness constraint governs, whereas filtering on
    // `active` alone reads a correctly-retired row as a missing one.
    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(
        eq(issueRecoveryActions.companyId, companyId),
        eq(issueRecoveryActions.sourceIssueId, issueId),
        inArray(issueRecoveryActions.status, ["active", "escalated"]),
      ));
    expect(actions).toHaveLength(1);
    // BLO-33410: a BOUND, not an equality. `attemptCount` is not a gate — the reserve does a
    // read-modify-write (`existing.attemptCount + 1`, issue-recovery-actions.ts), so it counts
    // sweeps that landed, and the budget bounds WAKES rather than increments. 8 racing sweeps
    // can therefore carry it past `defaultRecoveryActionMaxAttempts`; the old
    // `.toBe(Math.min(8, defaultRecoveryActionMaxAttempts))` demanded exactly 5 of 8 land and
    // failed ~2 runs in 3 on unchanged master (measured 6 and 7). 8 is the real ceiling — one
    // increment per concurrent caller — so this still fails if a retry path double-increments.
    expect(actions[0]?.attemptCount).toBeGreaterThanOrEqual(1);
    expect(actions[0]?.attemptCount).toBeLessThanOrEqual(8);
    // Pin the retirement to `retiringBound`, the durable record of WHY the row retired —
    // never to `attemptCount`.
    //
    // BLO-35010: the BLO-33410 branch keyed this on `attemptCount >= budget` and so asserted
    // that a retired row must read at or above the budget. It does not. Retirement runs
    // through `retireAndReleaseWakeAttempt`, which REFUNDS the reserved attempt in the same
    // statement that escalates, and a sweep whose `enqueueWakeup` returns null refunds too —
    // so a correctly-escalated row routinely reads BELOW the budget and the `else` arm then
    // demanded `active` of it (`expected 'escalated' to be 'active'`, run 35544923341).
    // `retiringBound` is written with `coalesce`, first writer wins permanently, and no
    // refund touches it.
    //
    // What the two lines below DO and DO NOT catch, stated honestly because a guard whose
    // claimed mutation passes is documentation (BLO-34263), and the weaker version of that
    // mistake is what this PR is fixing.
    //
    // The pairing catches a MISMATCH only: escalated with no bound, or a bound with no
    // escalation. It is silent on retirement never firing at all — that reads as
    // `null` + `active` and passes. Which bound fired is deliberately not pinned here: both
    // are reachable under this race and neither may satisfy the other's expectation, so
    // `attempt_budget` discrimination lives in the deterministic
    // `issue-recovery-actions.test.ts` cases and `timeout_horizon` in the test below.
    //
    // The set membership is documentation, not a guard: `[null, attempt_budget,
    // timeout_horizon]` is every value this call site can write, and the other two enum
    // members are only written alongside a terminal status that this query's
    // `inArray(status, ["active","escalated"])` filter already excludes. Kept only so the
    // reachable set is written down next to the pairing that consumes it.
    const retiringBound = actions[0]?.retiringBound ?? null;
    expect([null, "attempt_budget", "timeout_horizon"]).toContain(retiringBound);
    expect(actions[0]?.status).toBe(retiringBound === null ? "active" : "escalated");
    await expect(sourceBlockerIssueIds(companyId, issueId)).resolves.toEqual([]);
  });

  it("retires a stranded recovery action on the wall-clock horizon with its attempt budget unspent", async () => {
    // BLO-35010: the regime the race test above cannot reach deterministically — whether it
    // enters this one is scheduling-dependent — and the regime BLO-33410's `attemptCount`
    // branch asserted was unreachable. Per BLO-19124 it is the DOMINANT production shape: 0
    // of 245 rows ever reached the attempt budget, every observed retirement came from the
    // horizon, and the retirement's own refund puts the count back below the budget.
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      runErrorCode: "adapter_exit_code",
    });

    // The state a long-lived action reaches: horizon burned, budget barely touched. Seeded
    // rather than swept into, because the sweep escalates the issue out of the stranded set
    // on its first pass — one sweep is the only entry this path gets. The sweep reuses this
    // row rather than inserting a second one because `getActiveForIssue` keys reuse on
    // `(companyId, sourceIssueId, status IN active)` alone; `fingerprint` is NOT load-bearing
    // here — the upsert overwrites it with `input.fingerprint` unconditionally, and with an
    // `active` status and an owner set `shouldReuseStrandedRecoveryAction` returns false
    // whether or not it matches. It is written in the shape the sweep computes only so the
    // fixture reads like a real row.
    //
    // `evidence.sourceScopedWakeHorizonAt` is load-bearing, not decoration. Horizon
    // preservation reads it first (`issue-recovery-actions.ts:452`); without it the upsert
    // falls through to `existing.maxAttempts !== null ? existingTimeoutAt : null` (`:459`),
    // whose own comment scopes it to "rows written before the evidence key existed". That
    // arm happens to yield the same past date today, so the test would pass — but deleting
    // a transitional backfill would then flip `isNewlyBoundedSequence`, re-arm `timeoutAt`
    // from now, and fail this test as though production had regressed. A row the sweep
    // creates carries the key (`:642-647`); seeding it routes preservation through the
    // steady-state path the assertions below actually claim to exercise.
    const seededHorizonAt = new Date(Date.now() - 60_000);
    const [seeded] = await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issueId,
      kind: "stranded_assigned_issue",
      status: "active",
      ownerAgentId: agentId,
      previousOwnerAgentId: agentId,
      returnOwnerAgentId: agentId,
      cause: "stranded_assigned_issue",
      fingerprint: `source_scoped_recovery:${companyId}:${issueId}:stranded_assigned_issue:${agentId}`,
      nextAction: "Restore a live execution path.",
      attemptCount: 1,
      maxAttempts: defaultRecoveryActionMaxAttempts,
      evidence: { sourceScopedWakeHorizonAt: seededHorizonAt.toISOString() },
      timeoutAt: seededHorizonAt,
    }).returning();
    expect(seeded?.retiringBound).toBeNull();

    await heartbeat.reconcileStrandedAssignedIssues();

    const rows = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(
        eq(issueRecoveryActions.companyId, companyId),
        eq(issueRecoveryActions.sourceIssueId, issueId),
      ));
    // Length before index: the query has no ORDER BY, so with a second row present `rows[0]`
    // is arbitrary and the id check below would fail ~half of runs instead of every run —
    // a flake introduced by the test that exists to remove one.
    expect(rows).toHaveLength(1);
    const retired = rows[0] ?? null;
    expect(retired?.id).toBe(seeded!.id);
    expect(retired?.status).toBe("escalated");
    expect(retired?.retiringBound).toBe("timeout_horizon");
    // The point of the row: retired, with the budget demonstrably NOT reached. Either of the
    // upsert's two arms gets there — the sweep increments to 2 and `retireAndReleaseWakeAttempt`
    // refunds to 1 in the same statement that escalates, or, if the routed owner differs from
    // the seeded one, `isNewOwnerSequence` RESETS the count to 1 and the refund lands it at 0.
    // Both are below the budget, which is what BLO-33410's `attemptCount` branch called
    // unreachable.
    //
    // Bounded at 1, not at the budget: the two arms above are the complete reachable set, so
    // `toBeLessThan(defaultRecoveryActionMaxAttempts)` would admit 2-4 and let the comment
    // drift from the code. One sweep is one upsert and one refund, so this is deterministic —
    // the same standard this PR applies to the race test's set membership.
    expect(retired?.attemptCount).toBeLessThanOrEqual(1);
    expect(retired?.attemptCount).toBeLessThan(defaultRecoveryActionMaxAttempts);
  });

  it("blocks stranded recovery issues in place instead of creating nested recovery issues", async () => {
    const sourceIssueId = randomUUID();
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
    });
    await db
      .update(issues)
      .set({
        title: "Recover stalled issue PAP-1",
        originKind: "stranded_issue_recovery",
        originId: sourceIssueId,
      })
      .where(eq(issues.id, issueId));
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Original stranded source",
      status: "blocked",
      priority: "medium",
      issueNumber: 2,
      identifier: `${issuePrefix}-2`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId,
      relatedIssueId: sourceIssueId,
      type: "blocks",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.dispatchRequeued).toBe(0);
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const recoveryIssue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(recoveryIssue?.status).toBe("blocked");
    expect(recoveryIssue?.assigneeAgentId).toBe(agentId);
    expect(recoveryIssue?.originKind).toBe("stranded_issue_recovery");
    expect(recoveryIssue?.originId).toBe(sourceIssueId);

    const nestedRecoveries = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery"), eq(issues.originId, issueId)));
    expect(nestedRecoveries).toHaveLength(0);

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.id).toBe(runId);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("stopped automatic stranded-work recovery");
    // Failure summary surfaces the errorCode (and a redacted error message
    // when present) so the recovery agent can see WHY the original assignee
    // failed without inspecting the linked run. Secrets are still scrubbed
    // — see the explicit `not.toContain` assertion above where applicable.
    expect(comments[0]?.body).toContain("Latest retry failure:");
    expect(comments[0]?.body).toContain("recovery issues do not create nested `stranded_issue_recovery` issues");
    await expect(sourceBlockerIssueIds(companyId, sourceIssueId)).resolves.toEqual([issueId]);
  });

  it("does not create recovery blockers for provider quota exhaustion", async () => {
    const { companyId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      retryReason: "issue_continuation_needed",
      runErrorCode: "provider_quota_exhausted",
      runError: "provider quota exhausted; resets later",
    });
    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.dispatchRequeued).toBe(0);
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    expect(result.issueIds).not.toContain(issueId);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");
    expect(issue?.checkoutRunId).toBe(runId);

    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery"), eq(issues.originId, issueId)));
    expect(recoveryIssues).toHaveLength(0);

    await expect(sourceBlockerIssueIds(companyId, issueId)).resolves.toEqual([]);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  });

  it("keeps repeated recovery failures on the same canonical recovery issue", async () => {
    const sourceIssueId = randomUUID();
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
    });
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Original stranded source",
      status: "blocked",
      priority: "medium",
      issueNumber: 2,
      identifier: `${issuePrefix}-2`,
    });
    await db
      .update(issues)
      .set({
        title: "Recover stalled issue PAP-1",
        originKind: "stranded_issue_recovery",
        originId: sourceIssueId,
      })
      .where(eq(issues.id, issueId));
    await db.insert(issueRelations).values({
      companyId,
      issueId,
      relatedIssueId: sourceIssueId,
      type: "blocks",
    });

    const firstResult = await heartbeat.reconcileStrandedAssignedIssues();
    expect(firstResult.escalated).toBe(1);
    expect(firstResult.issueIds).toEqual([issueId]);

    const secondRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: secondRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "failed",
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_assigned",
        source: "stranded_issue_recovery",
      },
      startedAt: new Date("2030-03-19T00:10:00.000Z"),
      finishedAt: new Date("2030-03-19T00:15:00.000Z"),
      createdAt: new Date("2030-03-19T00:10:00.000Z"),
      updatedAt: new Date("2030-03-19T00:15:00.000Z"),
      errorCode: "adapter_failed",
      error: "adapter failed while retrying recovery issue",
    });
    await db
      .update(issues)
      .set({
        status: "in_progress",
        checkoutRunId: secondRunId,
        executionRunId: null,
      })
      .where(eq(issues.id, issueId));

    const secondResult = await heartbeat.reconcileStrandedAssignedIssues();
    expect(secondResult.dispatchRequeued).toBe(0);
    expect(secondResult.continuationRequeued).toBe(0);
    expect(secondResult.escalated).toBe(1);
    expect(secondResult.issueIds).toEqual([issueId]);

    const recoveryIssuesForSource = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery"), eq(issues.originId, sourceIssueId)));
    expect(recoveryIssuesForSource.map((issue) => issue.id)).toEqual([issueId]);

    const nestedRecoveries = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery"), eq(issues.originId, issueId)));
    expect(nestedRecoveries).toHaveLength(0);
    await expect(sourceBlockerIssueIds(companyId, sourceIssueId)).resolves.toEqual([issueId]);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(2);
    expect(comments[1]?.body).toContain("Latest retry failure:");
  });

  it("does not escalate paused-tree recovery when the automatic continuation retry was cancelled by the hold", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "cancelled",
      retryReason: "issue_continuation_needed",
      activePauseHold: true,
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.dispatchRequeued).toBe(0);
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.issueIds).toEqual([]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");
    expect(issue?.checkoutRunId).toBeTruthy();

    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);

    const blockerRelations = await db
      .select()
      .from(issueRelations)
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.relatedIssueId, issueId),
          eq(issueRelations.type, "blocks"),
        ),
      );
    expect(blockerRelations).toHaveLength(0);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);

    const wakeups = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeups).toHaveLength(1);
  });

  it("records productive continuation instead of recovery when the latest automatic continuation succeeded", async () => {
    const { agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      retryReason: "issue_continuation_needed",
      livenessState: "advanced",
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.continuationRequeued).toBe(0);
    expect(result.productiveContinuationObserved).toBe(1);
    expect(result.successfulContinuationObserved).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);
    const retryRun = runs.find((row) => row.id !== runId);
    expect(retryRun?.contextSnapshot as Record<string, unknown> | undefined).toMatchObject({
      issueId,
      taskId: issueId,
      retryReason: "issue_continuation_needed",
      retryOfRunId: runId,
      source: "issue.productive_terminal_continuation_recovery",
    });
    expect(retryRun?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");

    const wakeups = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeups).toHaveLength(2);
  });


  it("does not accept unmanaged local-background wait evidence as a live continuation path", async () => {
    const localWaitEvidence = {
      summary: "Started a local polling watcher and will check the log later.",
      externalWait: {
        kind: "local_background",
        pid: 12345,
        logPath: "run/watch.log",
        durable: false,
      },
    };
    const { agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      livenessState: "advanced",
      resultJson: localWaitEvidence,
    });
    const heartbeat = createHeartbeat();

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.continuationRequeued).toBe(1);
    expect(result.escalated).toBe(0);
    expect(result.issueIds).toEqual([issueId]);

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    const retryRun = runs.find((row) => row.id !== runId);
    expect(retryRun?.contextSnapshot as Record<string, unknown> | undefined).toMatchObject({
      issueId,
      retryReason: "issue_continuation_needed",
      retryOfRunId: runId,
      source: "issue.productive_terminal_continuation_recovery",
    });
    expect(retryRun?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");
  });

  it("escalates repeated unmanaged local-background waits instead of retrying forever", async () => {
    const localWaitEvidence = {
      summary: "Still waiting on the local background watcher.",
      externalWait: {
        kind: "local_background",
        pid: 12345,
        logPath: "run/watch.log",
        durable: false,
      },
    };
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      retryReason: "issue_continuation_needed",
      runSource: "issue.productive_terminal_continuation_recovery",
      livenessState: "advanced",
      resultJson: localWaitEvidence,
    });
    const heartbeat = createHeartbeat();

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");

    await expectSourceScopedStrandedRecoveryAction({
      companyId,
      agentId,
      issueId,
      runId,
      previousStatus: "in_progress",
      retryReason: "issue_continuation_needed",
    });

    const followupRuns = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(followupRuns).toHaveLength(2);
  });

  it("preserves a persisted issue monitor as the durable external-wait path", async () => {
    // BLO-24782: this check instant is relative to the real clock, not the literal
    // `2026-03-19T01:00:00Z` that matched `seedStrandedIssueFixture`'s notional now. The
    // intent is "a monitor scheduled an hour out is a durable wait", but the sweep
    // compares against the wall clock, so the literal had silently aged into a
    // five-months-past instant. The old `if (issue.monitorNextCheckAt) return true`
    // accepted any non-null value, which is exactly why the fixture never had to be
    // honest about time -- and is the same looseness this issue removes.
    const monitorNextCheckAt = new Date(Date.now() + 60 * 60_000);
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      livenessState: "advanced",
      monitorNextCheckAt,
      resultJson: {
        summary: "Waiting for the deploy to settle; monitor is scheduled.",
        externalWait: { kind: "issue_monitor", durable: true },
      },
    });
    const heartbeat = createHeartbeat();

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.skipped).toBe(1);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");
    expect(issue?.monitorNextCheckAt?.toISOString()).toBe(monitorNextCheckAt.toISOString());

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);
  });

  it("preserves a delegated blocker edge as the durable external-wait path", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      livenessState: "advanced",
      resultJson: {
        summary: "Delegated the external account check to a child task.",
        externalWait: { kind: "delegated_child", durable: true },
      },
    });
    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      parentId: issueId,
      title: "Check external account approval",
      status: "todo",
      priority: "medium",
      assigneeUserId: "external-owner",
      responsibleUserId: "responsible-user",
      issueNumber: 2,
      identifier: "PAP-2",
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: issueId,
      type: "blocks",
    });
    const heartbeat = createHeartbeat();

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.skipped).toBe(1);

    const source = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(source?.status).toBe("in_progress");
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
  });

  it("blocks stranded in-progress work after a productive continuation retry was already used", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      retryReason: "issue_continuation_needed",
      livenessState: null,
    });
    // Seed 4 additional non-productive succeeded runs (5 total counting
    // the fixture's run). createdAt offsets so the lookback orders them
    // most-recent-first and walks them all before bailing.
    const baseTs = new Date("2026-03-19T00:05:00.000Z");
    for (let i = 0; i < 4; i++) {
      const ts = new Date(baseTs.getTime() + (i + 1) * 60_000);
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "succeeded",
        contextSnapshot: { issueId, taskId: issueId },
        startedAt: ts,
        finishedAt: ts,
        createdAt: ts,
        updatedAt: ts,
        livenessState: null,
      });
    }

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);
    expect(result.continuationRequeued).toBe(0);
    expect(result.productiveContinuationObserved).toBe(0);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("consecutive succeeded heartbeat runs producing no actionable output");
    expect(comments[0]?.body).toContain("No response requested.");
    expect(comments[0]?.body).toContain("`blocked`");
  });

  it("escalates when liveness reads `advanced` but the run summary admits no change (BLO-3182 RCA #2)", async () => {
    // 2026-05-06 RCA: UXDesigner waking on heartbeat-timer for BLO-3182
    // had livenessState=advanced ("Run produced concrete action evidence:
    // 1 activity event(s)") because the agent fetched the inbox or read
    // a comment, but the run's own resultJson.summary said "No change.
    // Exiting." The pre-RCA streak counter trusted liveness as the
    // oracle, so the streak never accumulated and the no-op loop
    // escalation never fired. Override: explicit no-op summaries count
    // as non-productive even when liveness disagrees.
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      retryReason: "issue_continuation_needed",
      livenessState: "advanced",
      resultJson: { summary: "No change. Exiting.", result: "No change. Exiting." },
    });
    const baseTs = new Date("2026-03-19T00:05:00.000Z");
    for (let i = 0; i < 4; i++) {
      const ts = new Date(baseTs.getTime() + (i + 1) * 60_000);
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "succeeded",
        contextSnapshot: { issueId, taskId: issueId },
        startedAt: ts,
        finishedAt: ts,
        createdAt: ts,
        updatedAt: ts,
        livenessState: "advanced",
        resultJson: { summary: "No change. Exiting.", result: "No change. Exiting." },
      });
    }

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");
  });

  it("does NOT escalate when one productive run breaks the non-productive streak", async () => {
    // Same setup as above but the most-recent run is productive
    // (livenessState=advanced) — the no-op detector should treat the
    // streak as broken and skip without escalation, even if older runs
    // were non-productive.
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      retryReason: "issue_continuation_needed",
      livenessState: "advanced",
    });
    // Seed 4 older non-productive succeeded runs at earlier timestamps.
    const earlyTs = new Date("2026-03-18T00:00:00.000Z");
    for (let i = 0; i < 4; i++) {
      const ts = new Date(earlyTs.getTime() + i * 60_000);
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "succeeded",
        contextSnapshot: { issueId, taskId: issueId },
        startedAt: ts,
        finishedAt: ts,
        createdAt: ts,
        updatedAt: ts,
        livenessState: null,
      });
    }

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(0);
    expect(result.productiveContinuationObserved).toBe(1);
    expect(result.successfulContinuationObserved).toBe(0);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");

  });

  it.each(["patch", "comment"] as const)("BLO-7521: does NOT re-escalate after a %s unblock, even with 5 pre-unblock non-productive runs", async (route) => {
    // BLO-7521 reproducer: CEO/operator manually flips an issue from
    // `blocked` to `todo` (or `in_progress`). The pre-unblock history
    // already contains >= NON_PRODUCTIVE_RUN_NOOP_THRESHOLD consecutive
    // non-productive succeeded runs from the prior wedge. Before the fix,
    // the next sweep cycle read all of those historical runs and re-blocked
    // the issue within ~45-90 seconds of the operator flip, defeating the
    // manual recovery. Fix: scope the lookback to runs created AFTER the
    // most recent move out of `blocked` recorded in activity_log.
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      retryReason: "issue_continuation_needed",
      livenessState: null,
    });
    // Seed 4 additional pre-unblock non-productive succeeded runs (5 total
    // counting the fixture's run). Same timestamps as the BLO-3182 test.
    const baseTs = new Date("2026-03-19T00:05:00.000Z");
    for (let i = 0; i < 4; i++) {
      const ts = new Date(baseTs.getTime() + (i + 1) * 60_000);
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "succeeded",
        contextSnapshot: { issueId, taskId: issueId },
        startedAt: ts,
        finishedAt: ts,
        createdAt: ts,
        updatedAt: ts,
        livenessState: null,
      });
    }
    // Operator unblock landed AFTER all 5 non-productive runs.
    await db.update(heartbeatRuns).set({ createdAt: baseTs }).where(eq(heartbeatRuns.id, runId));
    await unblockThroughRoute(issueId, route, new Date(baseTs.getTime() + 10 * 60_000));

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    // The scoped lookback finds zero runs after `unblockedAt`, so the streak
    // count is 0, well below the threshold. No escalation. The sweep falls
    // through to the normal continuation-recovery path instead.
    expect(result.escalated).toBe(0);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");
  });

  it("BLO-7521: in-place recovery escalator skips when the failed run predates the manual unblock", async () => {
    // BLO-7521 reproducer arm 2: a `stranded_issue_recovery` origin issue
    // whose latest run is an unsuccessful terminal failure. Before the fix,
    // the in-place escalator (`escalateStrandedRecoveryIssueInPlace`) had
    // no gate — any recovery-origin issue with a failed latest run got
    // instant-re-blocked, even if an operator had just unblocked it and
    // the failed run predates the unblock. Fix: skip escalation when the
    // latest run's createdAt <= the most recent unblock timestamp.
    const sourceIssueId = randomUUID();
    const { companyId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
    });
    await db
      .update(issues)
      .set({
        title: "Recover stalled issue PAP-1",
        originKind: "stranded_issue_recovery",
        originId: sourceIssueId,
      })
      .where(eq(issues.id, issueId));
    // Pin the failed run's createdAt to a fixed instant so we can place the
    // operator unblock strictly after it. The fixture relies on the schema's
    // defaultNow() for createdAt, which would otherwise race against our
    // unblockedAt comparison.
    const failedRunCreatedAt = new Date("2026-03-19T00:00:00.000Z");
    await db
      .update(heartbeatRuns)
      .set({ createdAt: failedRunCreatedAt })
      .where(eq(heartbeatRuns.id, runId));
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Original stranded source",
      status: "done",
      priority: "medium",
      issueNumber: 2,
      identifier: `${issuePrefix}-2`,
    });
    // Operator unblock recorded AFTER the failed run createdAt above.
    const unblockedAt = new Date("2026-03-19T01:00:00.000Z");
    await db.insert(activityLog).values({
      id: randomUUID(),
      companyId,
      actorType: "user",
      actorId: "operator",
      action: "issue.updated",
      entityType: "issue",
      entityId: issueId,
      details: { _previous: { status: "blocked" }, status: "in_progress" },
      createdAt: unblockedAt,
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();

    // Latest failed run (createdAt 2026-03-19T00:00Z by the fixture) predates
    // the unblock (01:00Z), so the in-place escalator should skip — not
    // re-block — giving the agent a fresh run window.
    expect(result.escalated).toBe(0);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");
  });

  it("BLO-53492: a reconciler unblock does not re-escalate a recovery issue off the same failed run", async () => {
    // The 4-step cycle: (1) a recovery issue's run fails; (2) the sweep escalates it
    // in place to `blocked` with no blocker edge and no recovery action; (3) the
    // BLO-21523 reconciler flips it back to `todo`, logging
    // `issue.stranded_blocked_reconciled`; (4) the next sweep re-reads the SAME
    // failed run. Before the fix step 4 re-blocked it, forever.
    const sourceIssueId = randomUUID();
    const { companyId, issueId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "failed",
    });
    await db
      .update(issues)
      .set({ title: "Recover stalled issue PAP-1", originKind: "stranded_issue_recovery", originId: sourceIssueId })
      .where(eq(issues.id, issueId));
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Original stranded source",
      status: "done",
      priority: "medium",
      issueNumber: 2,
      identifier: `${issuePrefix}-2`,
    });

    const first = await heartbeat.reconcileStrandedAssignedIssues();
    expect(first.escalated).toBe(1);
    const blocked = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(blocked?.status).toBe("blocked");

    // What `stranded-blocked-issue-reconciler.ts` writes.
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issueId));
    await db.insert(activityLog).values({
      id: randomUUID(),
      companyId,
      actorType: "system",
      actorId: "stranded-blocked-issue-reconciler",
      action: "issue.stranded_blocked_reconciled",
      entityType: "issue",
      entityId: issueId,
      details: { statusBefore: "blocked", statusAfter: "todo" },
    });

    const second = await heartbeat.reconcileStrandedAssignedIssues();
    expect(second.escalated).toBe(0);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("todo");
  });

  // BLO-8050: generalize the BLO-7521 "operator-just-unblocked" gate across
  // the escalation callsites. Without these gates, an issue with a stale
  // failing run gets re-flipped to `blocked` on the next sweep even though
  // the operator's unblock was supposed to grant a fresh run window.
  // Each row exercises one (status × escalation predicate) combination.
  //
  // Scope, because it is narrower than it looks: every row below seeds a
  // `failed` run carrying an `errorCode`. The exhausted-successful-handoff
  // arm (BLO-31913) needs a `succeeded` run with handoff markers on
  // `contextSnapshot`, so no row here reaches it and its gate is pinned by
  // its own test earlier in this file. Adding a row for it would also assert
  // the wrong counter -- this table checks `escalated` /
  // `zeroTokenStartupFailureBlocked`, while that arm increments
  // `successfulRunHandoffEscalated`, so a naive row would pass either way.
  // This table is therefore not the inventory of gated callsites; the grep in
  // `latestRunPredatesLatestUnblock`'s docstring is.
  it.each([
    {
      label: "todo + non-retryable terminal run",
      issueStatus: "todo" as const,
      runStatus: "failed" as const,
      runErrorCode: "workspace_import_conflict",
      retryReason: null,
      runUsageJson: null,
    },
    {
      label: "todo + non-retryable continuation failure",
      issueStatus: "todo" as const,
      runStatus: "failed" as const,
      runErrorCode: "job_missing",
      retryReason: null,
      runUsageJson: null,
    },
    {
      label: "todo + zero-token startup failure run",
      issueStatus: "todo" as const,
      runStatus: "failed" as const,
      runErrorCode: "context_overflow",
      retryReason: null,
      runUsageJson: { inputTokens: 0, outputTokens: 0 },
    },
    {
      label: "todo + automatic-recovery-failed run",
      issueStatus: "todo" as const,
      runStatus: "failed" as const,
      runErrorCode: "process_lost",
      retryReason: "assignment_recovery" as const,
      runUsageJson: null,
    },
    {
      label: "in_progress + non-retryable terminal run",
      issueStatus: "in_progress" as const,
      runStatus: "failed" as const,
      runErrorCode: "workspace_import_conflict",
      retryReason: null,
      runUsageJson: null,
    },
    {
      label: "in_progress + zero-token startup failure run",
      issueStatus: "in_progress" as const,
      runStatus: "failed" as const,
      runErrorCode: "context_overflow",
      retryReason: null,
      runUsageJson: { inputTokens: 0, outputTokens: 0 },
    },
    {
      label: "in_progress + automatic-recovery-failed run",
      issueStatus: "in_progress" as const,
      runStatus: "failed" as const,
      runErrorCode: "process_lost",
      retryReason: "issue_continuation_needed" as const,
      runUsageJson: null,
    },
  ])(
    "BLO-8050: $label — skips re-escalation when failed run predates the manual unblock",
    async ({ issueStatus, runStatus, runErrorCode, retryReason, runUsageJson }) => {
      const { issueId, runId } = await seedStrandedIssueFixture({
        status: issueStatus,
        runStatus,
        runErrorCode,
        retryReason: retryReason ?? undefined,
        runUsageJson: runUsageJson ?? undefined,
      });
      // Pin failed run timestamp so the operator unblock can be placed strictly
      // after it. Without this the fixture's defaultNow() would race the
      // unblockedAt comparison and the gate wouldn't fire deterministically.
      const failedRunCreatedAt = new Date("2026-03-19T00:00:00.000Z");
      await db
        .update(heartbeatRuns)
        .set({ createdAt: failedRunCreatedAt })
        .where(eq(heartbeatRuns.id, runId));
      await unblockThroughRoute(issueId, "patch", new Date("2026-03-19T01:00:00.000Z"));

      const result = await heartbeat.reconcileStrandedAssignedIssues();

      // Pre-fix: this branch would call escalateStrandedAssignedIssue (or
      // escalateZeroTokenStartupFailureIssue) and flip the issue back to
      // `blocked`, defeating the manual unblock. Post-fix: the gate sees
      // latestRun.createdAt <= unblockedAt and skips.
      expect(result.escalated).toBe(0);
      expect(result.zeroTokenStartupFailureBlocked).toBe(0);
      const issue = await db
        .select()
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      expect(issue?.status).toBe(issueStatus);
    },
  );

  it.each([
    { label: "recovery's own escalation row", details: { previousStatus: "blocked", status: "blocked" } },
    { label: "a route write that stays blocked", details: { _previous: { status: "blocked" }, status: "blocked" } },
    { label: "a plugin write without a status patch", details: { _previous: { status: "blocked" }, patch: {} } },
  ])("does not treat $label as an operator unblock", async ({ details }) => {
    const { companyId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      runErrorCode: "workspace_import_conflict",
    });
    await db.update(heartbeatRuns).set({ createdAt: new Date("2026-03-19T00:00:00.000Z") })
      .where(eq(heartbeatRuns.id, runId));
    await db.insert(activityLog).values({
      companyId,
      actorType: "system",
      actorId: "system",
      action: "issue.updated",
      entityType: "issue",
      entityId: issueId,
      details,
      createdAt: new Date("2026-03-19T01:00:00.000Z"),
    });

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(1);
  });

  it.each([
    { actors: ["agent", "plugin", "system"], honoured: true },
    { actors: ["agent", "agent", "agent", "agent"], honoured: false },
    { actors: ["agent", "agent", "agent", "linear-webhook"], honoured: false },
    { actors: ["agent", "agent", "agent", "user", "agent"], honoured: true },
  ])("honours the last of the unblocks by $actors: $honoured", async ({ actors, honoured }) => {
    const { companyId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "failed",
      runErrorCode: "workspace_import_conflict",
    });
    const hour = (n: number) => new Date(Date.UTC(2026, 2, 19, n));
    // The failed run sits just before the last unblock, after every earlier one.
    await db.update(heartbeatRuns).set({ createdAt: new Date(hour(actors.length - 1).getTime() - 60_000) })
      .where(eq(heartbeatRuns.id, runId));
    await db.insert(activityLog).values(actors.map((actor, index) => ({
      companyId,
      actorType: actor === "linear-webhook" ? "user" : actor,
      actorId: actor,
      action: "issue.updated",
      entityType: "issue",
      entityId: issueId,
      details: { _previous: { status: "blocked" }, status: "in_progress" },
      createdAt: hour(index),
    })));

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(honoured ? 0 : 1);
  });

  // BLO-48133: the gate no longer bare-skips -- no escalation on pre-unblock
  // evidence, but blocked->in_review still needs a live path, so requeue.
  it("requeues (not escalates) a review participant when the failure predates an operator unblock", async () => {
    const { companyId, agentId, issueId, runId, wakeupRequestId } =
      await seedInReviewParticipantRunFixture();
    const failedAt = new Date("2026-03-19T00:05:00.000Z");
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    await db.update(heartbeatRuns).set({
      status: "failed",
      createdAt: failedAt,
      startedAt: failedAt,
      finishedAt: failedAt,
      updatedAt: failedAt,
      errorCode: "job_missing",
      error: "External lifecycle Job disappeared after adapter invocation",
    }).where(eq(heartbeatRuns.id, runId));
    await db.update(agentWakeupRequests).set({
      status: "failed",
      claimedAt: failedAt,
      finishedAt: failedAt,
      updatedAt: failedAt,
      error: "External lifecycle Job disappeared after adapter invocation",
    }).where(eq(agentWakeupRequests.id, wakeupRequestId));
    await db.insert(activityLog).values({
      id: randomUUID(),
      companyId,
      actorType: "user",
      actorId: "operator",
      action: "issue.updated",
      entityType: "issue",
      entityId: issueId,
      details: { _previous: { status: "blocked" }, status: "in_review" },
      createdAt: new Date("2026-03-19T01:00:00.000Z"),
    });

    const result = await createHeartbeat().reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ reviewParticipantRequeued: 1, escalated: 0 });
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue).toMatchObject({ status: "in_review", assigneeAgentId: agentId });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
  });

  // BLO-32819: one test per escalation arm the audit found ungated and gated.
  // Each seeds terminal evidence strictly BEFORE an operator unblock and
  // asserts no re-escalation. Every one was shown to fail with its gate block
  // deleted from `recovery/service.ts` -- a row here that cannot fail pins
  // nothing, so re-run that check when touching these arms.
  describe("BLO-32819: stale-unblock gate on previously ungated escalation arms", () => {
    const preUnblockRunAt = new Date("2026-03-19T00:00:00.000Z");
    const unblockAt = new Date("2026-03-19T01:00:00.000Z");

    async function recordUnblock(companyId: string, issueId: string, status: string) {
      await db.insert(activityLog).values({
        id: randomUUID(),
        companyId,
        actorType: "user",
        actorId: "operator",
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        details: { _previous: { status: "blocked" }, status },
        createdAt: unblockAt,
      });
    }

    async function expectNotReescalated(
      result: Awaited<ReturnType<ReturnType<typeof createHeartbeat>["reconcileStrandedAssignedIssues"]>>,
      issueId: string,
      status: string,
      sweep: () => ReturnType<ReturnType<typeof createHeartbeat>["reconcileStrandedAssignedIssues"]> =
        () => createHeartbeat({ penstockAvailabilityGate: allowPenstockGate }).reconcileStrandedAssignedIssues(),
    ) {
      // Branch-specific counter too: the handoff arm increments
      // `successfulRunHandoffEscalated`, not `escalated`.
      expect(result.escalated).toBe(0);
      expect(result.successfulRunHandoffEscalated).toBe(0);
      const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
      expect(issue?.status).toBe(status);
      expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId)))
        .toHaveLength(0);
      // BLO-48133: not escalating is only half the guarantee. A bare skip left these rows
      // with no run and no wake forever (the unblock PATCH only wakes on `blocked` ->
      // `todo`), so each gate must instead leave a live execution path: one queued wake
      // whose run will postdate the unblock.
      const staleUnblockRuns = () => db.select().from(heartbeatRuns).where(and(
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
        sql`${heartbeatRuns.contextSnapshot} ->> 'source' = 'issue.stale_unblock_recovery'`,
      ));
      const requeued = await staleUnblockRuns();
      expect(requeued).toHaveLength(1);
      // A pending review stage is a participant wake, counted where the native
      // participant-recovery arm counts it; anything else is a plain continuation.
      const pendingStageId = (issue?.executionState as { currentStageId?: string } | null)?.currentStageId ?? null;
      expect((requeued[0]!.contextSnapshot as { currentStageId?: string } | null)?.currentStageId ?? null)
        .toBe(pendingStageId);
      expect(result.continuationRequeued).toBe(pendingStageId ? 0 : 1);
      expect(result.reviewParticipantRequeued).toBe(pendingStageId ? 1 : 0);
      expect(requeued[0]!.createdAt.getTime()).toBeGreaterThan(unblockAt.getTime());
      expect(requeued[0]?.agentId).toBe(
        (issue?.executionState as { currentParticipant?: { agentId?: string } } | null)?.currentParticipant?.agentId ??
          issue?.assigneeAgentId,
      );

      // Self-limiting across sweeps: while the wake is pending the next sweep must not
      // stack a second one, and once its run is terminal it postdates the unblock, so the
      // gate cannot match again for this unblock.
      const second = await sweep();
      expect(second.continuationRequeued + second.reviewParticipantRequeued).toBe(0);
      expect(await staleUnblockRuns()).toHaveLength(1);
      const finishedAt = new Date();
      await db.update(heartbeatRuns).set({ status: "succeeded", startedAt: finishedAt, finishedAt })
        .where(eq(heartbeatRuns.id, requeued[0]!.id));
      if (requeued[0]!.wakeupRequestId) {
        await db.update(agentWakeupRequests).set({ status: "completed", claimedAt: finishedAt, finishedAt })
          .where(eq(agentWakeupRequests.id, requeued[0]!.wakeupRequestId));
      }
      await db.update(issues).set({ executionRunId: null, executionLockedAt: null, checkoutRunId: null })
        .where(eq(issues.id, issueId));
      await sweep();
      expect(await staleUnblockRuns()).toHaveLength(1);
    }

    it("non-in_review configuration_incomplete adapter failure", async () => {
      const { companyId, issueId, runId } = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "failed",
        runErrorCode: "configuration_incomplete",
        runError: "configuration incomplete: env.UNBOUND_API_KEY is unbound",
      });
      await db.update(heartbeatRuns).set({ createdAt: preUnblockRunAt }).where(eq(heartbeatRuns.id, runId));
      await recordUnblock(companyId, issueId, "in_progress");

      const result = await createHeartbeat({ penstockAvailabilityGate: allowPenstockGate })
        .reconcileStrandedAssignedIssues();
      await expectNotReescalated(result, issueId, "in_progress");
    });

    it("in_progress exhausted successful-run handoff", async () => {
      const { companyId, issueId, runId } = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "succeeded",
      });
      const sourceRunId = randomUUID();
      await db
        .update(heartbeatRuns)
        .set({
          createdAt: preUnblockRunAt,
          contextSnapshot: {
            issueId,
            taskId: issueId,
            wakeReason: "finish_successful_run_handoff",
            sourceRunId,
            resumeFromRunId: sourceRunId,
            handoffRequired: true,
            handoffReason: "successful_run_missing_state",
            missingDisposition: "clear_next_step",
            handoffAttempt: 1,
            maxHandoffAttempts: 1,
          },
        })
        .where(eq(heartbeatRuns.id, runId));
      await recordUnblock(companyId, issueId, "in_progress");

      const result = await createHeartbeat({ penstockAvailabilityGate: allowPenstockGate })
        .reconcileStrandedAssignedIssues();
      await expectNotReescalated(result, issueId, "in_progress");
    });

    it("repeated productive continuation recovery", async () => {
      const { companyId, issueId, runId } = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "succeeded",
        livenessState: "advanced",
      });
      await db
        .update(heartbeatRuns)
        .set({
          createdAt: preUnblockRunAt,
          contextSnapshot: {
            issueId,
            taskId: issueId,
            wakeReason: "issue_continuation_needed",
            retryReason: "issue_continuation_needed",
            source: "issue.productive_terminal_continuation_recovery",
          },
        })
        .where(eq(heartbeatRuns.id, runId));
      await recordUnblock(companyId, issueId, "in_progress");

      const result = await createHeartbeat({ penstockAvailabilityGate: allowPenstockGate })
        .reconcileStrandedAssignedIssues();
      await expectNotReescalated(result, issueId, "in_progress");
    });

    async function seedFailedParticipant(errorCode: string, retryReason?: string) {
      const fixture = await seedInReviewParticipantRunFixture(retryReason
        ? { wakeReason: retryReason, retryReason }
        : undefined);
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, fixture.issueId));
      await db.update(heartbeatRuns).set({
        status: "failed",
        createdAt: preUnblockRunAt,
        startedAt: preUnblockRunAt,
        finishedAt: preUnblockRunAt,
        updatedAt: preUnblockRunAt,
        errorCode,
        error: errorCode === "configuration_incomplete"
          ? "configuration incomplete: env.UNBOUND_API_KEY is unbound"
          : "Process lost",
      }).where(eq(heartbeatRuns.id, fixture.runId));
      await db.update(agentWakeupRequests).set({
        status: "failed",
        claimedAt: preUnblockRunAt,
        finishedAt: preUnblockRunAt,
        updatedAt: preUnblockRunAt,
      }).where(eq(agentWakeupRequests.id, fixture.wakeupRequestId));
      await recordUnblock(fixture.companyId, fixture.issueId, "in_review");
      return fixture;
    }

    it("in_review participant configuration_incomplete adapter failure", async () => {
      const { issueId } = await seedFailedParticipant("configuration_incomplete");
      const sweep = () => createHeartbeat().reconcileStrandedAssignedIssues();
      const result = await sweep();
      await expectNotReescalated(result, issueId, "in_review", sweep);
    });

    it("in_review participant whose automatic recovery already failed", async () => {
      const { issueId } = await seedFailedParticipant("process_lost", "execution_review_participant_recovery");
      const sweep = () => createHeartbeat().reconcileStrandedAssignedIssues();
      const result = await sweep();
      await expectNotReescalated(result, issueId, "in_review", sweep);
    });

    it("accepted-interaction continuation cancelled waiting on review three times", async () => {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const issueId = randomUUID();
      const interactionId = randomUUID();
      const resolvedAt = new Date("2026-03-19T00:05:00.000Z");
      const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
      await db.insert(companies).values({
        id: companyId,
        name: "Paperclip",
        issuePrefix,
        defaultResponsibleUserId: "responsible-user",
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "CodexCoder",
        role: "engineer",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
        permissions: {},
      });
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Accepted plan cancellation loop",
        status: "in_review",
        priority: "medium",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
      });
      await db.insert(issueThreadInteractions).values({
        id: interactionId,
        companyId,
        issueId,
        kind: "request_confirmation",
        status: "accepted",
        continuationPolicy: "wake_assignee_on_accept",
        createdByAgentId: agentId,
        resolvedByUserId: "responsible-user",
        resolvedAt,
        updatedAt: resolvedAt,
        payload: { version: 1, prompt: "Approve the plan?" },
        result: { outcome: "accepted" },
      });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const finishedAt = new Date(resolvedAt.getTime() + attempt * 60_000);
        await db.insert(heartbeatRuns).values({
          id: randomUUID(),
          companyId,
          agentId,
          invocationSource: "automation",
          triggerDetail: "system",
          status: "cancelled",
          errorCode: "issue_continuation_waiting_on_review",
          error: "Continuation summary still says to wait for review",
          contextSnapshot: {
            issueId,
            taskId: issueId,
            wakeReason: "issue_continuation_needed",
            retryReason: "issue_continuation_needed",
            source: "issue.interaction_continuation_recovery",
            mutation: "interaction",
            interactionId,
            continuationRecoveryInteractionId: interactionId,
            interactionResolvedAt: resolvedAt.toISOString(),
          },
          createdAt: finishedAt,
          startedAt: finishedAt,
          finishedAt,
          updatedAt: finishedAt,
        });
      }
      await recordUnblock(companyId, issueId, "in_review");

      const sweep = () => createHeartbeat().reconcileStrandedAssignedIssues();
      const result = await sweep();
      await expectNotReescalated(result, issueId, "in_review", sweep);
    });
  });

  it("does not treat a productive terminal run as healthy when in-progress work has no live path", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      livenessState: "advanced",
    });
    const sourceIssue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(sourceIssue).toMatchObject({
      status: "in_progress",
      assigneeAgentId: agentId,
      assigneeUserId: null,
      executionRunId: null,
    });

    const activeRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.status, ["queued", "running"])));
    expect(activeRuns).toHaveLength(0);

    const liveWakeups = await db
      .select()
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"])));
    expect(liveWakeups).toHaveLength(0);

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.productiveContinuationObserved).toBe(0);
    expect(result.continuationRequeued + result.escalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    const followupRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
    expect(comments).toHaveLength(0);
    expect(recoveryIssues).toHaveLength(0);
    expect(followupRuns).toHaveLength(2);
    const retryRun = followupRuns.find((row) => row.id !== runId);
    expect(retryRun?.contextSnapshot as Record<string, unknown> | undefined).toMatchObject({
      issueId,
      taskId: issueId,
      retryReason: "issue_continuation_needed",
      retryOfRunId: runId,
      source: "issue.productive_terminal_continuation_recovery",
    });
    expect(retryRun?.contextSnapshot as Record<string, unknown>).not.toHaveProperty("modelProfile");
  });

  it("exempts stranded-recovery escalation when assignee posted a recent comment (GGU-809)", async () => {
    const { companyId, agentId, issueId, runId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      retryReason: "issue_continuation_needed",
      runSource: "issue.productive_terminal_continuation_recovery",
      livenessState: "advanced",
    });
    // Recent agent-authored comment should suppress the repeat-productive
    // escalation and let the normal continuation-retry path proceed.
    await db.insert(issueComments).values({
      companyId,
      issueId,
      authorAgentId: agentId,
      body: "frame 02/08 generated, attaching shortly",
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.escalated).toBe(0);
    expect(result.recentProgressExempted).toBe(1);
    expect(result.continuationRequeued).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("in_progress");

    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);
    const retryRun = runs.find((row) => row.id !== runId);
    expect(retryRun?.contextSnapshot as Record<string, unknown> | undefined).toMatchObject({
      issueId,
      retryReason: "issue_continuation_needed",
      source: "issue.productive_terminal_continuation_recovery",
    });
  });

  it("still escalates stranded-recovery work when the recent comment is older than the exemption window (GGU-809)", async () => {
    const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
      status: "in_progress",
      runStatus: "succeeded",
      retryReason: "issue_continuation_needed",
      runSource: "issue.productive_terminal_continuation_recovery",
      livenessState: "advanced",
    });
    // Comment older than the exemption window must NOT suppress escalation.
    const stale = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await db.insert(issueComments).values({
      companyId,
      issueId,
      authorAgentId: agentId,
      body: "old progress note",
      createdAt: stale,
      updatedAt: stale,
    });
    heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.escalated).toBe(1);
    expect(result.recentProgressExempted).toBe(0);
    expect(result.continuationRequeued).toBe(0);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("blocked");
  });

  it("does not reconcile user-assigned work through the agent stranded-work recovery path", async () => {
    const { issueId, runId } = await seedStrandedIssueFixture({
      status: "todo",
      runStatus: "failed",
      assignToUser: true,
    });

    const result = await heartbeat.reconcileStrandedAssignedIssues();
    expect(result.dispatchRequeued).toBe(0);
    expect(result.continuationRequeued).toBe(0);
    expect(result.escalated).toBe(0);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("todo");

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(runs).toHaveLength(1);
  });

  // BLO-16850: the orphaned-managed-pod sweep force-deletes still-Running
  // external-lifecycle agent pods whose heartbeat run has finalized
  // (terminal/absent) with no live Job. Default-safe: when listManagedAgentPods
  // is kube-blind (null), the sweep is a no-op (all other recovery tests leave
  // mockListManagedAgentPods at its null default).
  describe("reapOrphanedRuns: orphaned managed-pod sweep (BLO-16850)", () => {
    function orphanPod(over: Partial<{
      name: string; uid: string; runId: string; agentId: string;
      adapterType: string; phase: string; isActiveOrTerminating: boolean;
      deletionTimestamp: Date | null; createdAt: Date | null;
    }>) {
      const sixMinAgo = new Date(Date.now() - 6 * 60 * 1000);
      return {
        name: over.name ?? "agent-opencode-orphan-xyz",
        uid: over.uid ?? "orphan-pod-uid",
        runId: over.runId ?? randomUUID(),
        agentId: over.agentId ?? randomUUID(),
        adapterType: over.adapterType ?? "opencode_k8s",
        phase: over.phase ?? "Running",
        isActiveOrTerminating: over.isActiveOrTerminating ?? true,
        deletionTimestamp: over.deletionTimestamp ?? null,
        createdAt: over.createdAt === undefined ? sixMinAgo : over.createdAt,
      };
    }

    it("force-deletes a Running managed pod whose run has finalized (terminal) and has no live Job", async () => {
      const { runId, agentId } = await seedRunFixture({
        adapterType: "opencode_k8s",
        runStatus: "failed",
        includeIssue: false,
      });
      mockListManagedAgentPods.mockResolvedValueOnce([
        orphanPod({ runId, agentId, name: "agent-opencode-x", uid: "u1" }),
      ]);

      await heartbeat.reapOrphanedRuns();

      expect(mockDeleteAgentPodExact).toHaveBeenCalledWith({
        name: "agent-opencode-x", uid: "u1", runId, agentId,
      });
    });

    it("does NOT reap a pod whose run is still running", async () => {
      const { runId, agentId } = await seedRunFixture({
        adapterType: "opencode_k8s",
        runStatus: "running",
        includeIssue: false,
      });
      mockListManagedAgentPods.mockResolvedValueOnce([orphanPod({ runId, agentId })]);
      // A running external-lifecycle run makes hasExternalCandidates true, so the
      // reaper consults the listLiveAgentJobRunIds fallback; return an empty set
      // so liveJobRunIds is a real (empty) set rather than null.
      mockListLiveAgentJobRunIds.mockResolvedValueOnce(new Set());

      await heartbeat.reapOrphanedRuns();

      expect(mockDeleteAgentPodExact).not.toHaveBeenCalled();
    });

    it("does NOT reap a pod whose run id is in liveJobRunIds (live Job)", async () => {
      const { runId, agentId } = await seedRunFixture({
        adapterType: "opencode_k8s",
        runStatus: "failed",
        includeIssue: false,
      });
      mockListManagedAgentPods.mockResolvedValueOnce([
        orphanPod({ runId, agentId, name: "agent-opencode-live", uid: "u3" }),
      ]);
      // The run is terminal in the DB, but a live Job still exists for it. A
      // terminal run is not in activeRuns, so hasExternalCandidates is false and
      // the listLiveAgentJobRunIds fallback never fires; surface the live Job
      // through the primary jobRunStatuses path instead (an "active" entry =>
      // liveJobRunIds contains runId). Same protection branch, reliable trigger.
      mockListAgentJobRunStatuses.mockResolvedValueOnce(
        new Map([[runId, { phase: "active" as const, name: "agent-opencode-live", uid: "u3" }]]),
      );

      await heartbeat.reapOrphanedRuns();

      expect(mockDeleteAgentPodExact).not.toHaveBeenCalled();
    });

    it("does NOT reap a pod younger than the grace window", async () => {
      const { runId, agentId } = await seedRunFixture({
        adapterType: "opencode_k8s",
        runStatus: "failed",
        includeIssue: false,
      });
      mockListManagedAgentPods.mockResolvedValueOnce([
        orphanPod({ runId, agentId, createdAt: new Date() }), // just created
      ]);

      await heartbeat.reapOrphanedRuns();

      expect(mockDeleteAgentPodExact).not.toHaveBeenCalled();
    });

    it("is a no-op when the managed-pod list is unavailable (kube-blind)", async () => {
      mockListManagedAgentPods.mockResolvedValueOnce(null);

      await heartbeat.reapOrphanedRuns();

      expect(mockDeleteAgentPodExact).not.toHaveBeenCalled();
    });

    it("also reaps an orphaned pod whose run ROW is entirely gone", async () => {
      // No heartbeatRuns row inserted -> run absent -> terminal-or-absent branch.
      // Use real UUIDs so the inArray(heartbeatRuns.id, ...) lookup does not fail
      // the uuid column cast; the absent row is what exercises the branch.
      const ghostRunId = randomUUID();
      const ghostAgentId = randomUUID();
      mockListManagedAgentPods.mockResolvedValueOnce([
        orphanPod({ runId: ghostRunId, agentId: ghostAgentId, name: "agent-opencode-ghost", uid: "gu" }),
      ]);

      await heartbeat.reapOrphanedRuns();

      expect(mockDeleteAgentPodExact).toHaveBeenCalledWith({
        name: "agent-opencode-ghost", uid: "gu", runId: ghostRunId, agentId: ghostAgentId,
      });
    });
  });

  // BLO-8677: suppression of repeated non-assignee (CTO/manager) wakes when
  // no new issue activity has occurred since the last recovery attempt.
  describe("source-scoped stranded recovery: non-assignee wake suppression (BLO-8677)", () => {
    async function seedWithCto(input?: {
      existingAction?: { lastAttemptAt: Date; attemptCount?: number };
      issueLastActivityAt?: Date;
    }) {
      const fixture = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "failed",
        retryReason: "issue_continuation_needed",
        // BLO-16182: exercises generic escalation/wake routing, not process_lost's
        // transient budget — use a default-classified code so it escalates at one
        // attempt (process_lost is now transient / 3-attempt).
        runErrorCode: "adapter_exit_code",
      });
      const { companyId, agentId, issueId } = fixture;

      const ctoAgentId = randomUUID();
      await db.insert(agents).values({
        id: ctoAgentId,
        companyId,
        name: "CTO",
        role: "cto",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });

      if (input?.existingAction) {
        await db.insert(issueRecoveryActions).values({
          companyId,
          sourceIssueId: issueId,
          kind: "stranded_assigned_issue",
          status: "active",
          ownerType: "agent",
          ownerAgentId: ctoAgentId,
          previousOwnerAgentId: agentId,
          returnOwnerAgentId: agentId,
          cause: "stranded_assigned_issue",
          fingerprint: `source_scoped_recovery:${companyId}:${issueId}:stranded_assigned_issue:${agentId}`,
          evidence: {},
          // PEN-5714: deliberately the PRE-PEN-5707 bare form. This fixture stands in
          // for a row written before the route was named, which is what a real
          // upgraded database contains. Do not "fix" it to call
          // buildManualResolutionGuidance -- the guard test scopes its sweep to the
          // emitting services precisely so legacy data like this can stay realistic.
          nextAction:
            "Restore a live execution path, fix the runtime/adapter failure, or record an intentional manual resolution.",
          attemptCount: input.existingAction.attemptCount ?? 1,
          lastAttemptAt: input.existingAction.lastAttemptAt,
        });
      }

      if (input?.issueLastActivityAt !== undefined) {
        await db.update(issues).set({ lastActivityAt: input.issueLastActivityAt }).where(eq(issues.id, issueId));
      }

      return { ...fixture, ctoAgentId };
    }

    async function getRecoveryWakeups(agentId: string) {
      return db
        .select()
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.agentId, agentId),
            eq(agentWakeupRequests.reason, "source_scoped_recovery_action"),
          ),
        );
    }

    it("first attempt: always wakes the CTO owner without suppression", async () => {
      const { agentId, issueId, ctoAgentId } = await seedWithCto();

      const result = await heartbeat.reconcileStrandedAssignedIssues();
      expect(result.escalated).toBe(1);
      expect(result.issueIds).toEqual([issueId]);

      const ctoWakeups = await getRecoveryWakeups(ctoAgentId);
      expect(ctoWakeups).toHaveLength(1);
      const ctoPayload = ctoWakeups[0]?.payload as Record<string, unknown> | null;
      expect(ctoPayload).not.toMatchObject({ suppressedNonAssigneeWake: true });

      const assigneeWakeups = await getRecoveryWakeups(agentId);
      expect(assigneeWakeups).toHaveLength(0);
    });

    it("second attempt with no new issue activity: suppresses CTO wake and routes to assignee", async () => {
      const now = Date.now();
      const lastAttemptAt = new Date(now - 60_000); // 1 min ago
      const issueLastActivityAt = new Date(now - 300_000); // 5 min ago (before lastAttemptAt → no new activity)

      const { companyId, agentId, issueId, ctoAgentId } = await seedWithCto({
        existingAction: { lastAttemptAt },
        issueLastActivityAt,
      });

      const result = await heartbeat.reconcileStrandedAssignedIssues();
      expect(result.escalated).toBe(1);
      expect(result.issueIds).toEqual([issueId]);

      const ctoWakeups = await getRecoveryWakeups(ctoAgentId);
      expect(ctoWakeups).toHaveLength(0);

      const assigneeWakeups = await getRecoveryWakeups(agentId);
      expect(assigneeWakeups).toHaveLength(1);
      const assigneePayload = assigneeWakeups[0]?.payload as Record<string, unknown> | null;
      expect(assigneePayload).toMatchObject({ suppressedNonAssigneeWake: true });

      const action = await db
        .select()
        .from(issueRecoveryActions)
        .where(
          and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)),
        )
        .then((rows) => rows[0] ?? null);
      expect(action?.attemptCount).toBe(2);
    });

    it("second attempt with new issue activity since last attempt: allows CTO wake", async () => {
      const now = Date.now();
      const lastAttemptAt = new Date(now - 300_000); // 5 min ago
      const issueLastActivityAt = new Date(now - 60_000); // 1 min ago (after lastAttemptAt → new activity)

      const { agentId, issueId, ctoAgentId } = await seedWithCto({
        existingAction: { lastAttemptAt },
        issueLastActivityAt,
      });

      const result = await heartbeat.reconcileStrandedAssignedIssues();
      expect(result.escalated).toBe(1);
      expect(result.issueIds).toEqual([issueId]);

      const ctoWakeups = await getRecoveryWakeups(ctoAgentId);
      expect(ctoWakeups).toHaveLength(1);
      const ctoPayload = ctoWakeups[0]?.payload as Record<string, unknown> | null;
      expect(ctoPayload).not.toMatchObject({ suppressedNonAssigneeWake: true });

      const assigneeWakeups = await getRecoveryWakeups(agentId);
      expect(assigneeWakeups).toHaveLength(0);
    });

    it("owner-is-assignee: no suppression even at high attemptCount and no new activity", async () => {
      // When no manager/CTO exists, the owner falls back to the assignee itself.
      // ownerIsNonAssignee is false in that case, so suppression must not fire.
      const now = Date.now();
      const lastAttemptAt = new Date(now - 300_000);
      const issueLastActivityAt = new Date(now - 600_000);

      const fixture = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "failed",
        retryReason: "issue_continuation_needed",
        // BLO-16182: default-classified code so it escalates at one attempt
        // (process_lost is now transient / 3-attempt); this test targets wake
        // suppression, not the transient budget.
        runErrorCode: "adapter_exit_code",
      });
      const { agentId, issueId, companyId } = fixture;

      await db.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId: issueId,
        kind: "stranded_assigned_issue",
        status: "active",
        ownerType: "agent",
        ownerAgentId: agentId,
        previousOwnerAgentId: agentId,
        returnOwnerAgentId: agentId,
        cause: "stranded_assigned_issue",
        fingerprint: `source_scoped_recovery:${companyId}:${issueId}:stranded_assigned_issue:${agentId}`,
        evidence: {},
        nextAction: "Restore a live execution path.",
        attemptCount: 3,
        lastAttemptAt,
      });
      await db.update(issues).set({ lastActivityAt: issueLastActivityAt }).where(eq(issues.id, issueId));

      const result = await heartbeat.reconcileStrandedAssignedIssues();
      expect(result.escalated).toBe(1);

      const assigneeWakeups = await getRecoveryWakeups(agentId);
      expect(assigneeWakeups).toHaveLength(1);
      const payload = assigneeWakeups[0]?.payload as Record<string, unknown> | null;
      expect(payload).not.toMatchObject({ suppressedNonAssigneeWake: true });
    });

    it("parks review-waiting continuation cancellations in_review and clears active recovery", async () => {
      const { companyId, agentId, issueId } = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "cancelled",
        retryReason: "issue_continuation_needed",
        runErrorCode: "issue_continuation_waiting_on_review",
      });
      const recoveryActionId = randomUUID();
      await db.update(issues)
        .set({ monitorNextCheckAt: new Date(Date.now() + 60_000) })
        .where(eq(issues.id, issueId));
      await db.insert(issueRecoveryActions).values({
        id: recoveryActionId,
        companyId,
        sourceIssueId: issueId,
        kind: "stranded_assigned_issue",
        status: "active",
        ownerType: "agent",
        ownerAgentId: agentId,
        previousOwnerAgentId: agentId,
        returnOwnerAgentId: agentId,
        cause: "stranded_assigned_issue",
        fingerprint: `source_scoped_recovery:${companyId}:${issueId}:stranded_assigned_issue:${agentId}`,
        evidence: {},
        nextAction: "Restore a live execution path.",
        attemptCount: 1,
        lastAttemptAt: new Date(Date.now() - 60_000),
      });

      const result = await heartbeat.reconcileStrandedAssignedIssues();
      expect(result.reviewWaitingParked).toBe(1);
      expect(result.escalated).toBe(0);
      expect(result.issueIds).toEqual([issueId]);

      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(issue?.status).toBe("in_review");

      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, recoveryActionId));
      expect(action).toMatchObject({
        status: "resolved",
        outcome: "restored",
      });

      const recoveryWakeups = await getRecoveryWakeups(agentId);
      expect(recoveryWakeups).toHaveLength(0);
    });

    it("does not park non-continuation failures with the review-waiting error code", async () => {
      const { issueId } = await seedStrandedIssueFixture({
        status: "in_progress",
        runStatus: "failed",
        runErrorCode: "issue_continuation_waiting_on_review",
      });
      await db.update(issues)
        .set({ monitorNextCheckAt: new Date(Date.now() + 60_000) })
        .where(eq(issues.id, issueId));

      const result = await heartbeat.reconcileStrandedAssignedIssues();
      expect(result.reviewWaitingParked).toBe(0);

      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(issue?.status).not.toBe("in_review");
    });
  });
});
