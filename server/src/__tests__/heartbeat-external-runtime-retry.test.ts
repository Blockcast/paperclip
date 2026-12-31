import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  executionWorkspaces,
  externalRuntimeReservations,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
  pluginEventOutbox,
  projects,
} from "@paperclipai/db";
import type {
  AdapterExecutionContext,
  AdapterExecutionResult,
} from "@paperclipai/adapter-utils";
import { coalescedContextSnapshotSql, heartbeatService, shouldScheduleAutomaticRunRetry } from "../services/heartbeat.js";
import { classifyContinuationFailure, recoveryService } from "../services/recovery/service.js";
import { logger } from "../middleware/logger.js";
import { resetPluginEventOutboxDbForTests, setPluginEventOutboxDb } from "../services/activity-log.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cleanupHeartbeatTestState } from "./helpers/cleanup-heartbeat-test-state.js";
import {
  bindExternalRuntimeReservationIsolation,
  claimRunWithExternalRuntimeSlot,
  ExternalRuntimeIsolationConflictError,
  ExternalRuntimeJobNameMismatchError,
  markExternalRuntimeReservationLaunching,
  recordExpectedExternalRuntimeJobName,
  recordExternalRuntimeJobIdentity,
  releaseExternalRuntimeReservation,
} from "../services/external-runtime-reservations.js";
import { acquireBranchRunClaim, computeBranchClaimKey } from "../services/branch-run-claims.js";
import { refreshExternalRuntimeReservationStrandMetrics } from "../services/external-runtime-reservation-strand-metrics.js";
import { renderMetrics } from "../services/metrics.js";
import { getRunLogStore } from "../services/run-log-store.js";

const mockAdapterExecute = vi.hoisted(() => vi.fn());
const mockListAgentJobRunStatuses = vi.hoisted(() => vi.fn(async () => null));
const mockListLiveAgentJobRunIds = vi.hoisted(() => vi.fn(async () => null));
const mockListManagedAgentJobs = vi.hoisted(() => vi.fn(async () => null));
const mockReadAgentJobRunStatusByName = vi.hoisted(() => vi.fn(async () => null));
const mockDeleteAgentJobExact = vi.hoisted(() => vi.fn(async () => "deleted" as const));
const mockHasActiveJobForAgent = vi.hoisted(() => vi.fn(async () => false));
// Passthrough by default -- only the reconciliation-loop race test below
// overrides this once to inject a release between the reservation read and
// the identity stamp, mirroring the production race this module documents.
const mockGetActiveExternalRuntimeReservation = vi.hoisted(() => vi.fn());
// Passthrough by default, exactly like the mock above. Only the
// `release_pending_act` throw-path test overrides it, to make the one
// unguarded await in the act block hang and then reject.
const mockReleaseExternalRuntimeReservation = vi.hoisted(() => vi.fn());

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => ({ track: vi.fn() }),
}));

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return { ...actual, trackAgentFirstHeartbeat: vi.fn() };
});

vi.mock("../services/k8s-job-liveness.ts", async () => {
  // Spread actual so pure helpers (indexUniqueAgentJobRunStatuses,
  // matchExactAgentJob) stay real -- the reconciliation-loop race test below
  // needs them to index/match a synthetic managedJobs list.
  const actual = await vi.importActual<typeof import("../services/k8s-job-liveness.ts")>(
    "../services/k8s-job-liveness.ts",
  );
  return {
    ...actual,
    listAgentJobRunStatuses: mockListAgentJobRunStatuses,
    listLiveAgentJobRunIds: mockListLiveAgentJobRunIds,
    listManagedAgentJobs: mockListManagedAgentJobs,
    readAgentJobRunStatusByName: mockReadAgentJobRunStatusByName,
    deleteAgentJobExact: mockDeleteAgentJobExact,
    hasActiveJobForAgent: mockHasActiveJobForAgent,
  };
});

const actualExternalRuntimeReservationsRef = vi.hoisted(() => ({
  current: null as unknown as typeof import("../services/external-runtime-reservations.ts"),
}));
vi.mock("../services/external-runtime-reservations.ts", async () => {
  actualExternalRuntimeReservationsRef.current = await vi.importActual<
    typeof import("../services/external-runtime-reservations.ts")
  >("../services/external-runtime-reservations.ts");
  return {
    ...actualExternalRuntimeReservationsRef.current,
    getActiveExternalRuntimeReservation: (...args: Parameters<
      typeof actualExternalRuntimeReservationsRef.current.getActiveExternalRuntimeReservation
    >) => mockGetActiveExternalRuntimeReservation(...args),
    releaseExternalRuntimeReservation: (...args: Parameters<
      typeof actualExternalRuntimeReservationsRef.current.releaseExternalRuntimeReservation
    >) => mockReleaseExternalRuntimeReservation(...args),
  };
});

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      type: "claude_k8s",
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres external-runtime retry tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat external-runtime retry ownership", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  // PEN-2400: installed by the dispatch-failure test only; see beforeAll.
  let queuedDispatchFailureForTest: ((agentId: string) => void) | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-external-runtime-retry-");
    db = createDb(tempDb.connectionString);
    // BLO-55110: run lifecycle plugin events are enqueued into the outbox only
    // when an outbox db is wired; the defer tests count agent.run.started rows.
    setPluginEventOutboxDb(db);
    heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: {
        checkAdapter: async () => ({ allow: true }),
        _resetForTesting() {},
      },
      // PEN-2400: seam for making a queued-run dispatch reject. Inert unless a
      // test installs `queuedDispatchFailureForTest`; every DB-shaped dispatch
      // failure is an early `return []` rather than a rejection, so this hook is
      // the only way to exercise the throwing branch.
      beforeQueuedDispatchPassForTest: async (input) => {
        queuedDispatchFailureForTest?.(input.agentId);
      },
    });
    // afterEach only re-arms the passthrough for the *next* test -- without
    // this, the very first test in the file runs with
    // mockGetActiveExternalRuntimeReservation unconfigured (resolves
    // undefined instead of delegating), which silently starves every
    // production call site of that function, not just the reconciliation
    // loop this mock exists for.
    mockGetActiveExternalRuntimeReservation.mockImplementation((...args: Parameters<
      typeof actualExternalRuntimeReservationsRef.current.getActiveExternalRuntimeReservation
    >) => actualExternalRuntimeReservationsRef.current.getActiveExternalRuntimeReservation(...args));
    mockReleaseExternalRuntimeReservation.mockImplementation((...args: Parameters<
      typeof actualExternalRuntimeReservationsRef.current.releaseExternalRuntimeReservation
    >) => actualExternalRuntimeReservationsRef.current.releaseExternalRuntimeReservation(...args));
  }, 120_000);

  afterEach(async () => {
    queuedDispatchFailureForTest = null;
    mockAdapterExecute.mockReset();
    mockListAgentJobRunStatuses.mockReset().mockResolvedValue(null);
    mockListLiveAgentJobRunIds.mockReset().mockResolvedValue(null);
    mockListManagedAgentJobs.mockReset().mockResolvedValue(null);
    mockReadAgentJobRunStatusByName.mockReset().mockResolvedValue(null);
    mockDeleteAgentJobExact.mockReset().mockResolvedValue("deleted");
    mockHasActiveJobForAgent.mockReset().mockResolvedValue(false);
    mockGetActiveExternalRuntimeReservation
      .mockReset()
      .mockImplementation((...args: Parameters<
        typeof actualExternalRuntimeReservationsRef.current.getActiveExternalRuntimeReservation
      >) => actualExternalRuntimeReservationsRef.current.getActiveExternalRuntimeReservation(...args));
    mockReleaseExternalRuntimeReservation
      .mockReset()
      .mockImplementation((...args: Parameters<
        typeof actualExternalRuntimeReservationsRef.current.releaseExternalRuntimeReservation
      >) => actualExternalRuntimeReservationsRef.current.releaseExternalRuntimeReservation(...args));
    await cleanupHeartbeatTestState(db, heartbeat);
  }, 120_000);

  afterAll(async () => {
    resetPluginEventOutboxDbForTests();
    await tempDb?.cleanup();
  });

  /** Outbox rows of one plugin event type for one heartbeat run. */
  async function lifecycleEventsForRun(runId: string, eventType: string) {
    const rows = await db
      .select()
      .from(pluginEventOutbox)
      .where(eq(pluginEventOutbox.eventType, eventType));
    return rows.filter((row) => row.payload.entityId === runId);
  }

  /**
   * Read a single sample out of the rendered exposition rather than reaching
   * into prom-client internals. This is deliberately the same surface
   * Prometheus scrapes, so a gauge that is registered but never exported --
   * the failure mode that would make the alert permanently silent -- fails
   * these tests instead of passing them.
   */
  async function readStrandedGaugeForAgent(agentId: string): Promise<number | null> {
    const { body } = await renderMetrics();
    const line = body
      .split("\n")
      .find((row) =>
        row.startsWith("paperclip_external_runtime_reservation_stranded_oldest_age_seconds{")
        && row.includes(`agent_id="${agentId}"`));
    if (!line) return null;
    const value = Number(line.trim().split(/\s+/).at(-1));
    return Number.isFinite(value) ? value : null;
  }

  async function readStrandRefreshSuccess(): Promise<number | null> {
    const { body } = await renderMetrics();
    const line = body
      .split("\n")
      .find((row) =>
        row.startsWith("paperclip_external_runtime_reservation_strand_metrics_refresh_success "));
    if (!line) return null;
    const value = Number(line.trim().split(/\s+/).at(-1));
    return Number.isFinite(value) ? value : null;
  }

  /**
   * PEN-4380 pass 2: the `_sum` of one orphan-reap sub-stage, read off the same
   * exposition Prometheus scrapes. `_sum` rather than `_count`, because the
   * sweep observes every sub-stage once per pass even when it totals 0 -- so
   * the count moves whether or not the time was attributed, and only the sum
   * can tell those apart.
   */
  async function readOrphanReapStageSum(stage: string): Promise<number> {
    const { body } = await renderMetrics();
    const line = body
      .split("\n")
      .find((row) =>
        row.startsWith("paperclip_orphan_reap_stage_seconds_sum{")
        && row.includes(`stage="${stage}"`));
    if (!line) return 0;
    const value = Number(line.trim().split(/\s+/).at(-1));
    return Number.isFinite(value) ? value : 0;
  }

  // PEN-2400: the sibling gauge for the reconciliation sweep itself (BLO-21460).
  // 1 = the sweep drained its backlog; 0 = at least one row failed, so the four
  // backlog gauges must not be read as a healthy 0.
  async function readOrphanedRuntimeResourceRefreshSuccess(): Promise<number | null> {
    const { body } = await renderMetrics();
    const line = body
      .split("\n")
      .find((row) => row.startsWith("paperclip_orphaned_runtime_resource_metrics_refresh_success "));
    if (!line) return null;
    const value = Number(line.trim().split(/\s+/).at(-1));
    return Number.isFinite(value) ? value : null;
  }

  it("re-arms ownership and persists metadata for a replacement Job after ccrotate throttle", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const jobName = "agent-claude-external-runtime-retry";

    await db.insert(companies).values({
      id: companyId,
      name: "External Runtime Retry Co",
      issuePrefix: "ERR",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claude K8s",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {},
    });

    let allowReplacementLaunch!: () => void;
    const replacementLaunchGate = new Promise<void>((resolve) => { allowReplacementLaunch = resolve; });
    let markReplacementLaunchStarted!: () => void;
    const replacementLaunchStarted = new Promise<void>((resolve) => {
      markReplacementLaunchStarted = resolve;
    });
    mockAdapterExecute.mockImplementation(async (ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> => {
      const attempt = mockAdapterExecute.mock.calls.length;
      if (attempt === 2) {
        markReplacementLaunchStarted();
        await replacementLaunchGate;
      }
      await ctx.onMeta?.({
        adapterType: "claude_k8s",
        command: `kubectl job/${jobName}`,
      });
      await ctx.onExternalRuntimeLaunched?.({
        jobName,
        jobUid: `job-uid-${attempt}`,
      });

      if (attempt === 1) {
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          errorMessage: null,
          summary: "provider throttled before progress",
          resultJson: { api_error_status: 429, retry_after_seconds: 2 },
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
          provider: "test",
          model: "test-model",
        };
      }

      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "replacement Job completed",
        resultJson: { ok: true },
        usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
        provider: "test",
        model: "test-model",
      };
    });

    const execution = heartbeat.__test_executeRunForTesting(runId);
    // Wait for attempt 2 to enter the explicit gate. This proves the retry
    // reservation has been re-armed and prevents scheduler/ARC timing from
    // deciding whether the reaper samples attempt 1 or the replacement.
    await replacementLaunchStarted;
    const retryReservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);
    expect(retryReservation).toMatchObject({
      state: "launching",
      expectedJobName: null,
      jobName: null,
      jobUid: null,
    });

    // Simulate the periodic watcher holding a stale snapshot of the failed
    // first Job while executeRun is intentionally waiting to launch attempt 2.
    mockListAgentJobRunStatuses.mockResolvedValue(new Map([
      [runId, {
        phase: "failed" as const,
        reason: "BackoffLimitExceeded",
        message: "Job has reached the specified backoff limit",
        name: jobName,
        uid: "job-uid-1",
      }],
    ]));
    const reaped = await heartbeat.reapOrphanedRuns();
    const runDuringRetry = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    const reservationDuringRetry = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);
    expect(reaped).not.toContain(runId);
    expect(runDuringRetry?.status).toBe("running");
    expect(reservationDuringRetry).toMatchObject({
      state: "launching",
      jobName: null,
      jobUid: null,
    });

    allowReplacementLaunch();
    await execution;

    const run = await db
      .select({ status: heartbeatRuns.status, error: heartbeatRuns.error })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    const reservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);

    expect(mockAdapterExecute).toHaveBeenCalledTimes(2);
    expect(run).toMatchObject({ status: "succeeded", error: null });
    expect(reservation).toMatchObject({
      expectedJobName: jobName,
      jobName,
      jobUid: "job-uid-2",
    });
    const reservationIds = mockAdapterExecute.mock.calls.map(
      ([ctx]) => (ctx as AdapterExecutionContext).externalRuntime?.reservationId,
    );
    expect(new Set(reservationIds)).toEqual(new Set([reservation.id]));
  }, 120_000);

  const refused = { exitCode: null, signal: null, timedOut: false };
  const createFailed = {
    ...refused,
    errorCode: "k8s_job_create_failed",
    errorMessage: "Failed to create Kubernetes Job: HTTP-Code: 504 Message: Gateway Timeout",
    resultJson: { retry_after_seconds: 1 },
  };
  const createRefused = (reason: string) => ({
    ...createFailed,
    errorMessage: `Failed to create Kubernetes Job: ${reason}`,
    errorFamily: "rate_limit_exhausted" as const, // makes the server relaunch in this run
  });
  const guardUnreachable = {
    ...refused,
    errorCode: "k8s_concurrency_guard_unreachable",
    errorMessage: "Concurrency guard unreachable: HTTP-Code: 503 Service Unavailable",
  };

  it.each([
    {
      name: "the relaunch after a 504 Job create is blocked by a concurrent run",
      attempts: [createFailed, {
        ...refused,
        errorCode: "k8s_concurrent_run_blocked",
        errorMessage: "Concurrent run blocked: Job agent-claude-landed is still running for this agent",
      }],
      retried: false,
    },
    {
      name: "the relaunch after a 504 Job create cannot list Jobs",
      attempts: [createFailed, guardUnreachable],
      retried: false,
    },
    {
      name: "the relaunch after a 504 Job create fails at prompt staging",
      attempts: [createFailed, {
        ...refused,
        errorCode: "k8s_job_create_failed",
        errorMessage: "Failed to prepare the runtime prompt download",
      }],
      retried: false,
    },
    {
      name: "the relaunch after a 504 Job create fails at agent DB PVC setup",
      attempts: [createFailed, {
        ...refused,
        errorCode: "k8s_job_create_failed",
        errorMessage: "HTTP-Code: 503 Message: Service Unavailable",
      }],
      retried: false,
    },
    {
      name: "the relaunch after a 504 Job create refuses with a code outside the pre-Job list",
      attempts: [createFailed, { ...refused, errorCode: "skill_materialization_pending", errorMessage: "skill tree is refreshing" }],
      retried: false,
    },
    {
      name: "the relaunch after a 504 Job create throws",
      attempts: [createFailed, { throws: "HTTP-Code: 503 Message: Service Unavailable" }],
      retried: false,
    },
    {
      name: "every relaunch after a 504 Job create is refused with a usage limit",
      attempts: [createFailed, ...Array(6).fill({
        ...refused,
        errorCode: "k8s_concurrency_guard_unreachable",
        errorMessage: "Concurrency guard unreachable: usage limit reached",
        resultJson: { retry_after_seconds: 1 },
      })],
      retried: false,
    },
    {
      name: "the relaunch after a 504 Job create times out before it makes a Job",
      attempts: [createFailed, { ...refused, timedOut: true, errorCode: "k8s_concurrency_guard_unreachable", errorMessage: "Timed out" }],
      retried: false,
    },
    {
      name: "the relaunch after a 504 Job create is refused with an allocation fault",
      attempts: [createFailed, { ...guardUnreachable, errorMessage: "Request rejected (400): allocation_missing" }],
      retried: false,
    },
    {
      name: "the relaunch after a 504 Job create is refused by the API at its own create",
      attempts: [createFailed, { ...createRefused("HTTP-Code: 403\nMessage: Forbidden"), errorFamily: undefined, resultJson: undefined }],
      retried: false,
    },
    {
      name: "a proxy cut the Job create off (408) and the relaunch cannot list Jobs",
      attempts: [createRefused("HTTP-Code: 408\nMessage: Request Timeout"), guardUnreachable],
      retried: false,
    },
    {
      name: "the connection was lost during the Job create and the relaunch cannot list Jobs",
      attempts: [createRefused("request to https://kube.example/apis failed, reason: read ECONNRESET"), guardUnreachable],
      retried: false,
    },
    ...[
      "HTTP-Code: 403\nMessage: Forbidden\nBody: exceeded quota",
      "HTTP-Code: 409\nMessage: Conflict",
      "HTTP-Code: 422\nMessage: Unprocessable Entity",
      "HTTP-Code: 429\nMessage: Too Many Requests",
      'HTTP-Code: 500\nMessage: Internal Server Error\nBody: "failed calling webhook \\"policy.example\\""',
      "request to https://kube.example/apis failed, reason: connect ECONNREFUSED 127.0.0.1:6443",
    ].map((reason) => ({
      name: `the Job create was refused (${reason.replace(/\n/g, " ")}) and the relaunch cannot list Jobs`,
      attempts: [createRefused(reason), guardUnreachable],
      retried: true,
    })),
    {
      name: "the Job create was refused and the relaunch throws",
      attempts: [
        createRefused("HTTP-Code: 403\nMessage: Forbidden"),
        { throws: "HTTP-Code: 503 Message: Service Unavailable" },
      ],
      retried: false,
      errorCode: "adapter_failed",
    },
    {
      name: "the failure was before the create call",
      attempts: [{ ...createFailed, errorMessage: "HTTP-Code: 504 Message: Gateway Timeout" }, guardUnreachable],
      retried: true,
    },
    {
      name: "a later relaunch created the Job",
      attempts: [createFailed, {
        exitCode: 0,
        signal: null,
        timedOut: false,
        launches: true,
        resultJson: { api_error_status: 429, retry_after_seconds: 1 },
      }, guardUnreachable],
      retried: true,
    },
  ])("retries as a new run=$retried when $name (BLO-68193)", async ({
    attempts,
    retried,
    errorCode = retried ? guardUnreachable.errorCode : "k8s_job_create_failed",
  }) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Relaunch Refusal Co",
      issuePrefix: "RRF",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claude K8s",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {},
    });

    mockAdapterExecute.mockImplementation(async (ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> => {
      const attempt = attempts[mockAdapterExecute.mock.calls.length - 1]!;
      if ("throws" in attempt) throw new Error(attempt.throws);
      if ("launches" in attempt) {
        await ctx.onMeta?.({ adapterType: "claude_k8s", command: "kubectl job/agent-claude-relaunched" });
        await ctx.onExternalRuntimeLaunched?.({ jobName: "agent-claude-relaunched", jobUid: "job-uid-relaunched" });
      }
      return attempt;
    });

    await heartbeat.__test_executeRunForTesting(runId);

    const run = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]!);
    expect(mockAdapterExecute).toHaveBeenCalledTimes(attempts.length);
    expect(run.status).toBe("failed");
    expect(run.errorCode).toBe(errorCode);
    // Judged as an issue run, the kind whose pre-Job refusals are otherwise retried.
    expect(shouldScheduleAutomaticRunRetry({ ...run, contextSnapshot: { issueId: randomUUID() } })).toBe(retried);
    // The stranded-issue sweep asks this before queueing a continuation run.
    expect(classifyContinuationFailure(run).kind === "non_retryable").toBe(errorCode === "k8s_job_create_failed");
  }, 120_000);

  it.each([
    { name: "leaves it running when the replacement Job is live", reattach: false, launches: true, jobRead: "active", status: "running" },
    { name: "fails it when the replacement Job is gone", reattach: false, launches: true, jobRead: "missing", status: "failed" },
    { name: "fails a reattach that never launched a replacement", reattach: true, launches: false, jobRead: "succeeded", status: "failed" },
  ])("after a replacement execute() throws, $name", async ({ reattach, launches, jobRead, status }) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const jobName = "agent-claude-replacement-throws";

    await db.insert(companies).values({
      id: companyId,
      name: "External Runtime Replacement Throws Co",
      issuePrefix: "ERT",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claude K8s",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {},
    });
    if (reattach) {
      const claim = await claimRunWithExternalRuntimeSlot(db, runId, new Date(), 0);
      await markExternalRuntimeReservationLaunching(db, runId);
      await recordExpectedExternalRuntimeJobName(db, { runId, jobName });
      await recordExternalRuntimeJobIdentity(db, {
        runId,
        reservationId: claim!.reservation.id,
        slotId: claim!.reservation.slotId,
        jobName,
        jobUid: "job-uid-1",
      });
    }
    mockReadAgentJobRunStatusByName.mockResolvedValue(
      { phase: jobRead, name: jobName, uid: launches ? "job-uid-2" : "job-uid-1" } as never,
    );
    mockAdapterExecute.mockImplementation(async (ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> => {
      const attempt = mockAdapterExecute.mock.calls.length;
      if (attempt === 2 && !launches) throw new Error("replacement blew up");
      await ctx.onMeta?.({ adapterType: "claude_k8s", command: `kubectl job/${jobName}` });
      await ctx.onExternalRuntimeLaunched?.({ jobName, jobUid: `job-uid-${attempt}` });
      if (attempt === 2) throw new Error("replacement blew up");
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "provider throttled before progress",
        resultJson: { api_error_status: 429, retry_after_seconds: 1 },
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
        provider: "test",
        model: "test-model",
      };
    });

    await heartbeat.__test_executeRunForTesting(runId);

    expect(mockAdapterExecute).toHaveBeenCalledTimes(2);
    const [run] = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    expect(run?.status).toBe(status);
  }, 120_000);

  it("does not finalize a run whose reservation is re-armed after the reaper's reservation snapshot", async () => {
    // The first test above re-arms BEFORE reapOrphanedRuns starts, so the
    // pass-start reservation snapshot already carries the cleared identity.
    // In production the re-arm routinely lands DURING the pass: the owner
    // classifies the 429 and clears the Job identity while the reaper is still
    // walking other running runs off a snapshot taken seconds earlier. On
    // 2026-09-09 that window turned 3387 in-run retries into terminal
    // `job_failed` runs in one day. The reaper must re-read the reservation
    // before it treats a terminal Job as authoritative.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const jobName = "agent-claude-external-runtime-retry-late-rearm";

    await db.insert(companies).values({
      id: companyId,
      name: "External Runtime Late Rearm Co",
      issuePrefix: "ERL",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claude K8s",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {},
    });

    // Gate A: attempt 1 has launched its Job but has not yet returned the 429.
    let releaseAttemptOne!: () => void;
    const attemptOneGate = new Promise<void>((resolve) => { releaseAttemptOne = resolve; });
    let markAttemptOneLaunched!: () => void;
    const attemptOneLaunched = new Promise<void>((resolve) => { markAttemptOneLaunched = resolve; });
    // Gate C: attempt 2 (the replacement) is held until the reaper has decided.
    let releaseAttemptTwo!: () => void;
    const attemptTwoGate = new Promise<void>((resolve) => { releaseAttemptTwo = resolve; });
    let markAttemptTwoStarted!: () => void;
    const attemptTwoStarted = new Promise<void>((resolve) => { markAttemptTwoStarted = resolve; });

    mockAdapterExecute.mockImplementation(async (ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> => {
      const attempt = mockAdapterExecute.mock.calls.length;
      if (attempt === 2) {
        markAttemptTwoStarted();
        await attemptTwoGate;
      }
      await ctx.onMeta?.({ adapterType: "claude_k8s", command: `kubectl job/${jobName}` });
      await ctx.onExternalRuntimeLaunched?.({ jobName, jobUid: `job-uid-${attempt}` });
      if (attempt === 1) {
        markAttemptOneLaunched();
        await attemptOneGate;
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          errorMessage: null,
          summary: "provider throttled before progress",
          resultJson: { api_error_status: 429, retry_after_seconds: 2 },
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
          provider: "test",
          model: "test-model",
        };
      }
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "replacement Job completed",
        resultJson: { ok: true },
        usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
        provider: "test",
        model: "test-model",
      };
    });

    const execution = heartbeat.__test_executeRunForTesting(runId);
    await attemptOneLaunched;
    const launchedReservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);
    expect(launchedReservation).toMatchObject({ state: "launched", jobName, jobUid: "job-uid-1" });

    // Gate B: the Job-status read happens AFTER the reaper's reservation
    // snapshot. Hold it there, let attempt 1 return its 429 so executeRun
    // re-arms the reservation, and only then hand the reaper the terminal Job.
    let releaseJobStatus!: () => void;
    const jobStatusGate = new Promise<void>((resolve) => { releaseJobStatus = resolve; });
    let markSnapshotTaken!: () => void;
    const snapshotTaken = new Promise<void>((resolve) => { markSnapshotTaken = resolve; });
    mockListAgentJobRunStatuses.mockImplementation(async () => {
      markSnapshotTaken();
      await jobStatusGate;
      return new Map([
        [runId, {
          phase: "failed" as const,
          reason: "BackoffLimitExceeded",
          message: "Job has reached the specified backoff limit",
          name: jobName,
          uid: "job-uid-1",
        }],
      ]);
    });

    const reapPass = heartbeat.reapOrphanedRuns();
    await snapshotTaken;
    releaseAttemptOne();
    await attemptTwoStarted;
    const rearmedReservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);
    expect(rearmedReservation).toMatchObject({ state: "launching", jobName: null, jobUid: null });
    releaseJobStatus();
    const reaped = await reapPass;

    const runDuringRetry = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    expect(reaped).not.toContain(runId);
    expect(runDuringRetry).toMatchObject({ status: "running", errorCode: null });

    releaseAttemptTwo();
    await execution;

    const run = await db
      .select({ status: heartbeatRuns.status, error: heartbeatRuns.error })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    expect(mockAdapterExecute).toHaveBeenCalledTimes(2);
    expect(run).toMatchObject({ status: "succeeded", error: null });
  }, 120_000);


  it("does not finalize a run whose reservation is re-armed between the reaper's fresh read and its terminal write (BLO-33019)", async () => {
    // Ally review on #1808: the fresh reservation read closed the snapshot
    // window but was still check-then-act. The owner can re-arm AFTER
    // isTerminalExternalJobConsumedByOwner returns false and BEFORE
    // finalizeExternalLifecycleTerminalRun's status CAS -- getAgent, evidence
    // evaluation and GitHub probes all sit in between. The decision has to be
    // atomic with the reservation state: re-read under the run-row lock right
    // before the write, and abort when the owner has moved on.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const jobName = "agent-claude-external-runtime-retry-rearm-before-cas";

    await db.insert(companies).values({
      id: companyId,
      name: "External Runtime Rearm Before CAS Co",
      issuePrefix: "ERC",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claude K8s",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {},
    });

    let releaseAttemptOne!: () => void;
    const attemptOneGate = new Promise<void>((resolve) => { releaseAttemptOne = resolve; });
    let markAttemptOneLaunched!: () => void;
    const attemptOneLaunched = new Promise<void>((resolve) => { markAttemptOneLaunched = resolve; });
    let releaseAttemptTwo!: () => void;
    const attemptTwoGate = new Promise<void>((resolve) => { releaseAttemptTwo = resolve; });
    let markAttemptTwoStarted!: () => void;
    const attemptTwoStarted = new Promise<void>((resolve) => { markAttemptTwoStarted = resolve; });

    mockAdapterExecute.mockImplementation(async (ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> => {
      const attempt = mockAdapterExecute.mock.calls.length;
      if (attempt === 2) {
        markAttemptTwoStarted();
        await attemptTwoGate;
      }
      await ctx.onMeta?.({ adapterType: "claude_k8s", command: `kubectl job/${jobName}` });
      await ctx.onExternalRuntimeLaunched?.({ jobName, jobUid: `job-uid-${attempt}` });
      if (attempt === 1) {
        markAttemptOneLaunched();
        await attemptOneGate;
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          errorMessage: null,
          summary: "provider throttled before progress",
          resultJson: { api_error_status: 429, retry_after_seconds: 2 },
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
          provider: "test",
          model: "test-model",
        };
      }
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "replacement Job completed",
        resultJson: { ok: true },
        usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
        provider: "test",
        model: "test-model",
      };
    });

    const execution = heartbeat.__test_executeRunForTesting(runId);
    await attemptOneLaunched;

    // The pass-start snapshot and the Job read both see attempt 1's terminal
    // Job while the reservation still names it, so neither deferral fires.
    mockListAgentJobRunStatuses.mockResolvedValue(new Map([
      [runId, {
        phase: "failed" as const,
        reason: "BackoffLimitExceeded",
        message: "Job has reached the specified backoff limit",
        name: jobName,
        uid: "job-uid-1",
      }],
    ]));

    // Inject the race at the reaper's fresh read: hand back the pre-re-arm row
    // (so the check says "not consumed"), then let attempt 1 return its 429 so
    // the owner re-arms, and only then return -- the reaper now proceeds into
    // finalization believing the terminal Job is authoritative.
    // Keyed on the caller, not on call order: the reaper reads this
    // reservation for other reasons earlier in the pass, and re-arming on one
    // of those would let the fresh read itself see the re-arm and defer --
    // which is the already-covered case above, not this one.
    const actual = actualExternalRuntimeReservationsRef.current.getActiveExternalRuntimeReservation;
    let injectArmed = false;
    mockGetActiveExternalRuntimeReservation.mockImplementation(async (...args: Parameters<typeof actual>) => {
      // Capture before the first await: the synchronous caller frames are what
      // identify the fresh read, and they are gone once this function yields.
      const fromFreshRead = (new Error().stack ?? "").includes("isTerminalExternalJobConsumedByOwner");
      const row = await actual(...args);
      if (injectArmed && fromFreshRead && args[1] === runId) {
        injectArmed = false;
        expect(row).toMatchObject({ state: "launched", jobUid: "job-uid-1" });
        releaseAttemptOne();
        await attemptTwoStarted;
      }
      return row;
    });

    injectArmed = true;
    const reaped = await heartbeat.reapOrphanedRuns();
    expect(injectArmed, "the reaper never took its fresh reservation read").toBe(false);

    // Run status first: a finalized run is the defect. (Its terminal write also
    // trips the release trigger, so the reservation assertion below would fail
    // second and less legibly.)
    const runDuringRetry = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    expect(runDuringRetry).toMatchObject({ status: "running", errorCode: null });
    expect(reaped).not.toContain(runId);
    const rearmedReservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);
    expect(rearmedReservation).toMatchObject({ state: "launching", jobName: null, jobUid: null });

    releaseAttemptTwo();
    await execution;
    const finalRun = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    expect(finalRun?.status).toBe("succeeded");
  }, 120_000);
  it("defers a workspace-scope contender without failing or invoking its adapter", async () => {
    // BLO-16842 repurposed this case. Pre-fix, a concurrency-enabled k8s agent's
    // plain coding runs all shared the single `agent-shared:<agentId>` writer key,
    // so a second admitted slot collided and deferred. Post-fix, each such run
    // resolves to its own `run:<runId>` key, so that shared-key collision is
    // unreachable by design. The isolation-conflict deferral + retry + resume flow
    // is STILL live, however, whenever two runs resolve to the same NON-run key --
    // realistically the same `workspace:<id>` (two runs reusing one persisted
    // execution workspace). This test drives that workspace-key collision: the
    // owner reservation is manually pinned to `workspace:<SHARED_WORKSPACE_ID>`,
    // and the contender -- a plain (non-PR) run whose issue reuses that same
    // persisted execution workspace -- resolves (via resolveK8sRunIsolationIdentity)
    // to the identical key, so it defers on the active-isolation-writer lock.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const sharedWorkspaceId = randomUUID();
    const contenderIssueId = randomUUID();
    const ownerRunId = randomUUID();
    const contenderRunId = randomUUID();
    const sharedWorkspaceCwd = await fs.mkdtemp(path.join(os.tmpdir(), "blo-16842-workspace-"));

    await db.insert(companies).values({
      id: companyId,
      name: "External Runtime Isolation Co",
      issuePrefix: "ERI",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Shared Claude K8s",
      role: "engineer",
      status: "running",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          wakeOnDemand: true,
          maxConcurrentRuns: 2,
          // BLO-16842: the workspace-key deferral path is only reachable once a
          // second run is admitted, so the agent must opt into concurrency (with
          // effective concurrency > 1 the fix keeps `workspace:<id>` for
          // workspace-isolated runs but hands plain runs a per-run key).
          concurrencyEnabled: true,
        },
      },
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Shared Workspace Project",
    });
    // One persisted execution workspace that both the owner reservation and the
    // contender run resolve to. `mode: "isolated_workspace"` makes the contender's
    // run workspace-isolated (so resolveK8sRunIsolationIdentity returns
    // `workspace:<sharedWorkspaceId>`); `strategyType: "project_primary"` keeps
    // reuse a pure metadata operation -- ensurePersistedExecutionWorkspaceAvailable
    // returns the realized workspace from this row without any git/worktree disk
    // I/O -- so the contender can run to completion on resume without a real repo.
    await db.insert(executionWorkspaces).values({
      id: sharedWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "project_primary",
      name: "Shared execution workspace",
      status: "active",
      cwd: sharedWorkspaceCwd,
    });
    // The contender's issue reuses the shared execution workspace
    // (executionWorkspacePreference: "reuse_existing"), which is what makes
    // executeRun's plannedExecutionWorkspaceId equal sharedWorkspaceId (rather than
    // a fresh random id) so the resolved writer key collides with the owner's.
    // assigneeAgentId must be this agent (else the queued run is cancelled as
    // "issue_assignee_changed" before it can reach the isolation bind); projectId
    // stays null so workspace resolution uses the agent-home fallback rather than
    // realizing a managed project workspace.
    await db.insert(issues).values({
      id: contenderIssueId,
      companyId,
      title: "Reuse the shared execution workspace",
      identifier: "ERI-1",
      status: "in_progress",
      assigneeAgentId: agentId,
      executionWorkspaceId: sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    await db.insert(heartbeatRuns).values([
      {
        id: ownerRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        contextSnapshot: {},
      },
      {
        id: contenderRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        contextSnapshot: { issueId: contenderIssueId },
      },
    ]);

    const ownerClaim = await claimRunWithExternalRuntimeSlot(db, ownerRunId, new Date(), 0);
    expect(ownerClaim).not.toBeNull();
    await bindExternalRuntimeReservationIsolation(db, {
      runId: ownerRunId,
      reservationId: ownerClaim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: `workspace:${sharedWorkspaceId}`,
    });

    await heartbeat.__test_executeRunForTesting(contenderRunId);

    const contender = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, contenderRunId))
      .then((rows) => rows[0]);
    const reservations = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.agentId, agentId));
    const contenderReservation = reservations.find((reservation) => reservation.runId === contenderRunId);

    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(contender.status).toBe("queued");
    expect(contender.error).toBeNull();
    expect(contender.errorCode).toBeNull();
    // BLO-21116 (Ally review, onprem-k8s#2013): deferring a running contender
    // back to queued must reset its queued-age clock to the defer instant, not
    // leave the age gauge reading this row's original (pre-run) createdAt.
    expect(contender.queuedAt).not.toBeNull();
    expect(contender.queuedAt!.getTime()).toBeGreaterThanOrEqual(contender.createdAt.getTime());
    expect(contender.contextSnapshot).toMatchObject({
      paperclipK8sIsolationRetryAttempt: 1,
      // BLO-55110: the claim announced agent.run.started; the defer records it.
      paperclipRunStartedAnnouncedRunId: contenderRunId,
    });
    expect(new Date(String(contender.contextSnapshot?.paperclipK8sIsolationRetryAt)).getTime()).toBeGreaterThan(
      Date.now(),
    );
    await vi.waitFor(async () => {
      expect(await lifecycleEventsForRun(contenderRunId, "agent.run.started")).toHaveLength(1);
    }, { timeout: 10_000 });
    expect(contenderReservation).toMatchObject({
      state: "released",
      releaseReason: "external_runtime_isolation_conflict",
    });
    expect(reservations.find((reservation) => reservation.runId === ownerRunId)?.releasedAt).toBeNull();

    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(heartbeatRuns.id, ownerRunId));
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          ...contender.contextSnapshot,
          paperclipK8sIsolationRetryAt: new Date(Date.now() - 1_000).toISOString(),
        },
        updatedAt: new Date(),
      })
      .where(eq(heartbeatRuns.id, contenderRunId));
    mockAdapterExecute.mockResolvedValue({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "serialized contender completed",
      resultJson: { ok: true },
      usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
      provider: "test",
      model: "test-model",
    });

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainInFlightExecutions(10_000);

    const completedContender = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, contenderRunId))
      .then((rows) => rows[0]);
    const reusedReservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, contenderRunId))
      .then((rows) => rows[0]);
    // The contender resumed and ran to completion once the owner freed the
    // workspace writer key. Unlike the old issue-less setup, this run is linked to
    // an issue, so its successful completion promotes the issue and dispatches a
    // follow-up continuation run (a DISTINCT runId) -- expected issue behaviour,
    // not a deferral property -- so we assert the adapter fired rather than pin an
    // exact global count. The load-bearing proof is that the contender's OWN run
    // succeeded on a fresh reservation bound to the same workspace key it had
    // deferred on.
    expect(mockAdapterExecute).toHaveBeenCalled();
    expect(completedContender.status).toBe("succeeded");
    // BLO-55110: the re-claim after the defer must not announce started again.
    // Outbox inserts are enqueued in order, so once the finished row is there
    // every earlier started row for this run has landed too.
    await vi.waitFor(async () => {
      expect(await lifecycleEventsForRun(contenderRunId, "agent.run.finished")).toHaveLength(1);
    }, { timeout: 10_000 });
    expect(await lifecycleEventsForRun(contenderRunId, "agent.run.started")).toHaveLength(1);
    expect(reusedReservation.id).not.toBe(contenderReservation?.id);
    expect(reusedReservation.isolationMode).toBe("workspace");
    expect(reusedReservation.isolationKey).toBe(`workspace:${sharedWorkspaceId}`);
  }, 120_000);

  it("stamps queuedAt when a branch-claim contender is deferred back to queued", async () => {
    // BLO-25024 (Ally review, paperclip#2232): deferRunForBranchClaimConflict is
    // the third transition that sends an already-running row back to queued,
    // next to the K8s isolation defer above and promoteScheduledRetryRun. It
    // once omitted queuedAt, so the dispatch-wait histogram measured this run
    // from createdAt and counted its first execution as queue wait. Same shape
    // as the BLO-21602 incident: one agent, two issues sharing one execution
    // workspace and branch. The holder's claim makes the contender's
    // pre-realization claim conflict, and the contender is deferred.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const sharedWorkspaceId = randomUUID();
    const holderIssueId = randomUUID();
    const contenderIssueId = randomUUID();
    const holderRunId = randomUUID();
    const contenderRunId = randomUUID();
    const repoUrl = "https://github.com/Blockcast/paperclip.git";
    const branchName = "blo-25024-shared-branch";
    const sharedWorkspaceCwd = await fs.mkdtemp(path.join(os.tmpdir(), "blo-25024-workspace-"));

    await db.insert(companies).values({
      id: companyId,
      name: "Branch Claim Defer Co",
      issuePrefix: "BCD",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Shared Branch Claude K8s",
      role: "engineer",
      status: "running",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          wakeOnDemand: true,
          maxConcurrentRuns: 2,
          concurrencyEnabled: true,
        },
      },
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Shared Branch Project",
    });
    // Same reuse-without-disk-I/O workspace as the isolation test above, plus
    // the durable (repoUrl, branchName) identity the pre-realization claim keys on.
    await db.insert(executionWorkspaces).values({
      id: sharedWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "project_primary",
      name: "Shared branch workspace",
      status: "active",
      cwd: sharedWorkspaceCwd,
      repoUrl,
      branchName,
    });
    await db.insert(issues).values([
      {
        id: holderIssueId,
        companyId,
        title: "Parent issue holding the branch",
        identifier: "BCD-1",
        status: "in_progress",
        assigneeAgentId: agentId,
      },
      {
        id: contenderIssueId,
        companyId,
        title: "Child issue on the same branch",
        identifier: "BCD-2",
        status: "in_progress",
        assigneeAgentId: agentId,
        executionWorkspaceId: sharedWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
      },
    ]);
    await db.insert(heartbeatRuns).values([
      {
        id: holderRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "running",
        startedAt: new Date(),
        contextSnapshot: { issueId: holderIssueId },
      },
      {
        id: contenderRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        // BLO-55110: a marker inherited from a different run must not suppress
        // this run's own first agent.run.started.
        contextSnapshot: { issueId: contenderIssueId, paperclipRunStartedAnnouncedRunId: randomUUID() },
      },
    ]);
    await acquireBranchRunClaim(db, {
      companyId,
      branchKey: computeBranchClaimKey({ repoUrl, branchName }),
      executionWorkspaceId: sharedWorkspaceId,
      issueId: holderIssueId,
      runId: holderRunId,
      agentId,
    });

    await heartbeat.__test_executeRunForTesting(contenderRunId);

    const contender = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, contenderRunId))
      .then((rows) => rows[0]);

    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(contender.status).toBe("queued");
    expect(contender.contextSnapshot).toMatchObject({
      paperclipBranchClaimRetryAttempt: 1,
      paperclipRunStartedAnnouncedRunId: contenderRunId,
    });
    await vi.waitFor(async () => {
      expect(await lifecycleEventsForRun(contenderRunId, "agent.run.started")).toHaveLength(1);
    }, { timeout: 10_000 });
    // The inserted row has queuedAt null, so this fails if the defer stops
    // stamping it.
    expect(contender.queuedAt).not.toBeNull();
    expect(contender.queuedAt!.getTime()).toBeGreaterThanOrEqual(contender.createdAt.getTime());
  }, 120_000);

  it("keeps a run's own started marker when a coalesce writes a snapshot read before a defer (BLO-55110)", async () => {
    // A coalesce rebuilds the snapshot from a copy it read earlier. If a defer
    // stamped the marker in between, that copy lacks it; the write must keep
    // the live row's marker or the re-claim announces agent.run.started again.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const markedRunId = randomUUID();
    const unmarkedRunId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Coalesce Marker Co",
      issuePrefix: "CMK",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Coalesce Marker Agent",
      role: "engineer",
      status: "idle",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: markedRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        contextSnapshot: { issueId, paperclipRunStartedAnnouncedRunId: markedRunId },
      },
      {
        id: unmarkedRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        contextSnapshot: { issueId },
      },
    ]);

    for (const runId of [markedRunId, unmarkedRunId]) {
      await db
        .update(heartbeatRuns)
        .set({ contextSnapshot: coalescedContextSnapshotSql({ issueId, wakeReason: "issue_commented" }) })
        .where(eq(heartbeatRuns.id, runId));
    }

    const snapshotOf = async (runId: string) =>
      (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0]))
        .contextSnapshot;
    expect(await snapshotOf(markedRunId)).toEqual({
      issueId,
      wakeReason: "issue_commented",
      paperclipRunStartedAnnouncedRunId: markedRunId,
    });
    expect(await snapshotOf(unmarkedRunId)).toEqual({ issueId, wakeReason: "issue_commented" });
  });

  it("writes every coalesced snapshot through coalescedContextSnapshotSql (BLO-55110)", async () => {
    // The race the helper closes cannot be interleaved deterministically here,
    // so guard the call sites: a coalesce that writes its JS merge directly
    // can erase a defer's started marker again.
    const source = await fs.readFile(new URL("../services/heartbeat.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/contextSnapshot:\s*mergedContextSnapshot\b/);
    expect(source).toContain("contextSnapshot: coalescedContextSnapshotSql(mergedContextSnapshot)");
  });

  // BLO-16269: `createNamespacedJob` happens inside the bundled k8s adapter
  // (outside this repo) and can land in-cluster even after the reservation
  // gating it has been reaped/released -- observed live as two same-agent
  // runs finalized `process_lost` (`pre_adapter_job_unstamped`) right before
  // Kubernetes created their Jobs, leaving one Job leaked because the later
  // cleanup pass could not reconcile it against an already-released
  // reservation ("refusing terminal Job cleanup ... reservationId:null").
  it("compensates by deleting the exact Job when its reservation is reaped before the launched identity arrives", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const jobName = "agent-claude-race-lost";

    await db.insert(companies).values({
      id: companyId,
      name: "External Runtime Race Co",
      issuePrefix: "ERX",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claude K8s Race",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {},
    });

    let allowStampToProceed!: () => void;
    const stampGate = new Promise<void>((resolve) => { allowStampToProceed = resolve; });
    let markMetaRecorded!: () => void;
    const metaRecorded = new Promise<void>((resolve) => { markMetaRecorded = resolve; });
    mockAdapterExecute.mockImplementation(async (ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> => {
      await ctx.onMeta?.({ adapterType: "claude_k8s", command: `kubectl job/${jobName}` });
      markMetaRecorded();
      // createNamespacedJob has already succeeded in-cluster at this point;
      // hold before reporting it back so the test can reap/release the
      // reservation out from under the in-flight launch.
      await stampGate;
      await ctx.onExternalRuntimeLaunched?.({ jobName, jobUid: "race-lost-uid" });
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "job launched after its reservation was reaped",
        resultJson: { ok: true },
        usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
        provider: "test",
        model: "test-model",
      };
    });

    const execution = heartbeat.__test_executeRunForTesting(runId);
    await metaRecorded;
    const reservationBeforeReap = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);
    expect(reservationBeforeReap).toMatchObject({
      state: "launching",
      expectedJobName: jobName,
      jobName: null,
      jobUid: null,
    });

    // Simulate the reap tick: mint process_lost on the run and release its
    // reservation -- the exact "pre_adapter_job_unstamped" path from
    // BLO-16269 -- while createNamespacedJob is still in flight for it.
    await db
      .update(heartbeatRuns)
      .set({ status: "failed", errorCode: "process_lost", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId));
    await releaseExternalRuntimeReservation(db, { runId, reason: "process_lost" });

    allowStampToProceed();
    await execution;

    expect(mockDeleteAgentJobExact).toHaveBeenCalledWith({
      runId,
      agentId,
      name: jobName,
      uid: "race-lost-uid",
    });

    const reservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);
    expect(reservation.state).toBe("released");
    expect(reservation.jobName).toBeNull();
    expect(reservation.jobUid).toBeNull();

    const run = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    expect(run).toMatchObject({ status: "failed", errorCode: "process_lost" });
  }, 120_000);

  it("does not touch a sibling run's live Job when only one run's create/stamp race is lost", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const losingRunId = randomUUID();
    const siblingRunId = randomUUID();
    const losingJobName = "agent-claude-race-lost-sibling";
    const siblingJobName = "agent-claude-race-survivor-sibling";

    await db.insert(companies).values({
      id: companyId,
      name: "External Runtime Sibling Co",
      issuePrefix: "ERS",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claude K8s Sibling",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          wakeOnDemand: true,
          maxConcurrentRuns: 2,
          // This case requires two independent run-isolated reservations.
          concurrencyEnabled: true,
        },
      },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: losingRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        // Stateless PR-review runs get "run" isolation (independent per run
        // id) instead of the default single-writer-per-agent "shared" mode --
        // matching the production BLO-16269 repro of two run-isolated
        // heartbeats for the same agent. prRole: "author" keeps this out of
        // the reviewer-evidence gate (BLO-8215), which is irrelevant here.
        contextSnapshot: {
          wakeReason: "github_pr_review_requested",
          reviewKind: "pr_review",
          githubPrNumber: 501,
          prRole: "author",
        },
      },
      {
        id: siblingRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        contextSnapshot: {
          wakeReason: "github_pr_review_requested",
          reviewKind: "pr_review",
          githubPrNumber: 502,
          prRole: "author",
        },
      },
    ]);

    let allowLosingStampToProceed!: () => void;
    const losingStampGate = new Promise<void>((resolve) => { allowLosingStampToProceed = resolve; });
    let allowSiblingStampToProceed!: () => void;
    const siblingStampGate = new Promise<void>((resolve) => { allowSiblingStampToProceed = resolve; });

    mockAdapterExecute.mockImplementation(async (ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> => {
      const isLosingRun = ctx.runId === losingRunId;
      const jobName = isLosingRun ? losingJobName : siblingJobName;
      await ctx.onMeta?.({ adapterType: "claude_k8s", command: `kubectl job/${jobName}` });
      await (isLosingRun ? losingStampGate : siblingStampGate);
      await ctx.onExternalRuntimeLaunched?.({
        jobName,
        jobUid: isLosingRun ? "race-lost-uid-sibling" : "survivor-uid-sibling",
      });
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: isLosingRun ? "reaped run's job launched after the race" : "sibling job launched normally",
        resultJson: { ok: true },
        usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
        provider: "test",
        model: "test-model",
      };
    });

    const losingExecution = heartbeat.__test_executeRunForTesting(losingRunId);
    const siblingExecution = heartbeat.__test_executeRunForTesting(siblingRunId);

    let losingReservation: typeof externalRuntimeReservations.$inferSelect | undefined;
    let siblingReservation: typeof externalRuntimeReservations.$inferSelect | undefined;
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      [losingReservation, siblingReservation] = await Promise.all([
        db.select().from(externalRuntimeReservations).where(eq(externalRuntimeReservations.runId, losingRunId)).then((rows) => rows[0]),
        db.select().from(externalRuntimeReservations).where(eq(externalRuntimeReservations.runId, siblingRunId)).then((rows) => rows[0]),
      ]);
      if (
        losingReservation?.state === "launching" && losingReservation.expectedJobName === losingJobName &&
        siblingReservation?.state === "launching" && siblingReservation.expectedJobName === siblingJobName
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(losingReservation).toMatchObject({ state: "launching", expectedJobName: losingJobName });
    expect(siblingReservation).toMatchObject({ state: "launching", expectedJobName: siblingJobName });
    expect(losingReservation?.id).not.toBe(siblingReservation?.id);

    // Only the losing run gets reaped and its reservation released; the
    // sibling's reservation is left completely alone.
    await db
      .update(heartbeatRuns)
      .set({ status: "failed", errorCode: "process_lost", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, losingRunId));
    await releaseExternalRuntimeReservation(db, { runId: losingRunId, reason: "process_lost" });

    allowLosingStampToProceed();
    await losingExecution;

    // The sibling's Job identity hasn't landed yet -- its reservation must
    // still be intact and unreleased while the losing run's compensation runs.
    const siblingReservationMidRace = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, siblingRunId))
      .then((rows) => rows[0]);
    expect(siblingReservationMidRace.releasedAt).toBeNull();
    expect(siblingReservationMidRace.state).toBe("launching");

    allowSiblingStampToProceed();
    await siblingExecution;

    expect(mockDeleteAgentJobExact).toHaveBeenCalledWith({
      runId: losingRunId,
      agentId,
      name: losingJobName,
      uid: "race-lost-uid-sibling",
    });
    expect(mockDeleteAgentJobExact).not.toHaveBeenCalledWith(expect.objectContaining({ runId: siblingRunId }));
    expect(mockDeleteAgentJobExact).not.toHaveBeenCalledWith(expect.objectContaining({ name: siblingJobName }));
    expect(mockDeleteAgentJobExact).not.toHaveBeenCalledWith(expect.objectContaining({ uid: "survivor-uid-sibling" }));

    const losingReservationFinal = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, losingRunId))
      .then((rows) => rows[0]);
    expect(losingReservationFinal.state).toBe("released");
    expect(losingReservationFinal.jobName).toBeNull();
    expect(losingReservationFinal.jobUid).toBeNull();

    const siblingReservationFinal = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, siblingRunId))
      .then((rows) => rows[0]);
    // The sibling completed on its own (unrelated to the losing run's race) and
    // is progressing through its own normal launched -> release_pending -> released
    // lifecycle; what matters here is that its Job identity was never disturbed
    // and it was never released/deleted by the losing run's compensation.
    expect(siblingReservationFinal).toMatchObject({
      state: "release_pending",
      jobName: siblingJobName,
      jobUid: "survivor-uid-sibling",
    });
    expect(siblingReservationFinal.releasedAt).toBeNull();

    const siblingRun = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, siblingRunId))
      .then((rows) => rows[0]);
    expect(siblingRun?.status).toBe("succeeded");
  }, 120_000);

  it("gives two concurrent non-PR coding runs independent run-isolated reservations", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runIdA = randomUUID();
    const runIdB = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "External Runtime Concurrency Co",
      issuePrefix: "ERC",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Opencode K8s Concurrent",
      role: "engineer",
      status: "active",
      adapterType: "opencode_k8s",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          wakeOnDemand: true,
          maxConcurrentRuns: 2,
          concurrencyEnabled: true,
        },
      },
      permissions: {},
    });
    // Plain assignment runs -- NO pr_review context -- so isolation must come
    // from the concurrency branch, not the stateless-PR-review branch.
    await db.insert(heartbeatRuns).values([
      {
        id: runIdA,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        contextSnapshot: { wakeReason: "assignment" },
      },
      {
        id: runIdB,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        contextSnapshot: { wakeReason: "assignment" },
      },
    ]);

    mockAdapterExecute.mockImplementation(
      async (ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> => {
        const jobName = `agent-opencode-${ctx.runId.slice(0, 8)}`;
        await ctx.onMeta?.({ adapterType: "opencode_k8s", command: `kubectl job/${jobName}` });
        await ctx.onExternalRuntimeLaunched?.({
          jobName,
          jobUid: `uid-${ctx.runId.slice(0, 8)}`,
        });
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          errorMessage: null,
          summary: "coding run launched",
          resultJson: { ok: true },
          usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
          provider: "test",
          model: "test-model",
        };
      },
    );

    await Promise.all([
      heartbeat.__test_executeRunForTesting(runIdA),
      heartbeat.__test_executeRunForTesting(runIdB),
    ]);

    const [reservationA, reservationB] = await Promise.all([
      db.select().from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.runId, runIdA)).then((rows) => rows[0]),
      db.select().from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.runId, runIdB)).then((rows) => rows[0]),
    ]);

    expect(reservationA?.isolationMode).toBe("run");
    expect(reservationB?.isolationMode).toBe("run");
    expect(reservationA?.isolationKey).toBe(`run:${runIdA}`);
    expect(reservationB?.isolationKey).toBe(`run:${runIdB}`);
    expect(reservationA?.isolationKey).not.toBe(reservationB?.isolationKey);
    // The whole point of BLO-16842: neither sibling serialized on the shared
    // writer lock, i.e. neither reservation was deferred for an isolation
    // conflict. Distinct run:<id> keys make that impossible; assert it directly.
    expect(reservationA?.releaseReason).not.toBe("external_runtime_isolation_conflict");
    expect(reservationB?.releaseReason).not.toBe("external_runtime_isolation_conflict");
  }, 120_000);

  it("compensates by deleting the exact Job when the periodic reconciliation loop loses the create/stamp race", async () => {
    // Ally review on PR #690 (BLO-16269) flagged that both new race tests above
    // drive ctx.onExternalRuntimeLaunched directly, covering only the primary
    // stamp path -- the periodic external-runtime reconciliation loop (the
    // "secondary stamp path" over already-observed live Jobs, heartbeat.ts
    // ~line 11448) had the identical compensating-delete branch but no direct
    // coverage. This exercises that loop by calling reapOrphanedRuns directly
    // with a synthetic managedJobs snapshot (the Job the adapter already
    // created in-cluster) while getActiveExternalRuntimeReservation is
    // intercepted once to release the reservation between the loop's read and
    // its stamp attempt -- reproducing the exact race window without needing
    // real concurrency.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const jobName = "agent-claude-race-lost-reconcile";
    const jobUid = "reconcile-race-uid";

    await db.insert(companies).values({
      id: companyId,
      name: "External Runtime Reconcile Co",
      issuePrefix: "ERC",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claude K8s Reconcile",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "running",
      startedAt: new Date(),
      contextSnapshot: {},
    });
    // Mirrors the state left behind once onMeta has parsed the expected Job
    // name but before the adapter has reported the launched identity back
    // in-process -- exactly the window createNamespacedJob's success can race
    // against a reap/release from elsewhere.
    await db.insert(externalRuntimeReservations).values({
      companyId,
      agentId,
      runId,
      slotId: 0,
      state: "launching",
      expectedJobName: jobName,
      isolationMode: "run",
      isolationKey: `run:${runId}`,
      isolationBoundAt: new Date(),
      reservedAt: new Date(),
      launchingAt: new Date(),
    });

    mockListManagedAgentJobs.mockResolvedValue([
      {
        phase: "active",
        reason: null,
        message: null,
        runId,
        agentId,
        name: jobName,
        uid: jobUid,
        createdAt: new Date(),
      },
    ]);
    mockGetActiveExternalRuntimeReservation.mockImplementationOnce(async (dbArg, runIdArg) => {
      const reservation = await actualExternalRuntimeReservationsRef.current.getActiveExternalRuntimeReservation(
        dbArg,
        runIdArg,
      );
      // Simulate a concurrent reap tick releasing the reservation in the
      // window between this read and the loop's subsequent stamp attempt.
      await releaseExternalRuntimeReservation(db, { runId: runIdArg, reason: "process_lost" });
      return reservation;
    });

    await heartbeat.reapOrphanedRuns();

    expect(mockDeleteAgentJobExact).toHaveBeenCalledWith({ runId, agentId, name: jobName, uid: jobUid });

    const reservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);
    expect(reservation.state).toBe("released");
    expect(reservation.jobName).toBeNull();
    expect(reservation.jobUid).toBeNull();
  }, 120_000);

  // BLO-29133: the secondary stamp path above runs over a snapshot of runs that
  // were `running` when the sweep began. The reservation reconciler releases a
  // reservation as soon as its backing Job stops being active, and that lands
  // seconds to minutes before the run row itself leaves `running` (postRun
  // hook, workspace finalize, terminal write). Every reap tick inside that
  // window re-read a reservation that was already gone, threw `No active
  // external-runtime reservation`, and the catch reported it as an identity
  // mismatch at ERROR -- 295 lines / 3h measured 2026-10-10, 44% of the API's
  // entire ERROR budget, on runs that then finished normally. Nothing was
  // mismatched and nothing was left to stamp.
  const MISMATCH_MESSAGE = "external-runtime reservation Job identity mismatch";
  const FINALIZING_SKIP_MESSAGE = "external-runtime reservation already finalizing for a terminal Job";
  const FINALIZE_OVERDUE_MESSAGE = "external-runtime run still running past the stale window after its reservation finalized";

  async function seedRunningRunWithObservedJob(input: {
    name: string;
    slotId: number;
    reservation:
      | { kind: "released" }
      | { kind: "release_pending" }
      | { kind: "launched"; expectedJobName: string; jobName: string; jobUid: string };
    // Last run activity. Defaults to now, i.e. inside the stale window.
    lastActivityAt?: Date;
    // When the trigger moved the row to release_pending (its updated_at).
    releaseStartedAt?: Date;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issuePrefix = `M${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: input.name,
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `${input.name} Agent`,
      role: "engineer",
      status: "running",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 5, concurrencyEnabled: true } },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "running",
      startedAt: input.lastActivityAt ?? new Date(),
      createdAt: input.lastActivityAt ?? new Date(),
      contextSnapshot: {},
    });

    const reservationId = randomUUID();
    const common = {
      id: reservationId,
      companyId,
      agentId,
      runId,
      slotId: input.slotId,
      isolationMode: "run" as const,
      isolationKey: `run:${runId}`,
      isolationBoundAt: new Date(),
      reservedAt: new Date(),
      launchingAt: new Date(),
      launchedAt: new Date(),
    };
    if (input.reservation.kind === "released") {
      // Exactly what the reservation reconciler leaves behind once it observes
      // a non-active Job: released_at set, so getActiveExternalRuntimeReservation
      // returns null while the run row is still `running`.
      await db.insert(externalRuntimeReservations).values({
        ...common,
        state: "released",
        expectedJobName: `ac-${runId.slice(0, 8)}`,
        jobName: `ac-${runId.slice(0, 8)}`,
        jobUid: `uid-${runId.slice(0, 8)}`,
        releasedAt: new Date(),
        releaseReason: "job_terminal_or_missing",
      });
    } else if (input.reservation.kind === "release_pending") {
      // The reconciler has started the release but not finished it: the row is
      // still active (released_at NULL), so getActiveExternalRuntimeReservation
      // returns it, and the stamp would throw `is not launchable from
      // release_pending` rather than `No active external-runtime reservation`.
      await db.insert(externalRuntimeReservations).values({
        ...common,
        state: "release_pending",
        expectedJobName: `ac-${runId.slice(0, 8)}`,
        jobName: `ac-${runId.slice(0, 8)}`,
        jobUid: `uid-${runId.slice(0, 8)}`,
        releasedAt: null,
        updatedAt: input.releaseStartedAt ?? new Date(),
      });
    } else {
      await db.insert(externalRuntimeReservations).values({
        ...common,
        state: "launched",
        expectedJobName: input.reservation.expectedJobName,
        jobName: input.reservation.jobName,
        jobUid: input.reservation.jobUid,
        releasedAt: null,
      });
    }
    return { companyId, agentId, runId, reservationId };
  }

  /**
   * PEN-4380 pass 2, Ally follow-up on PR #2906 (suggestion 1).
   *
   * The act block ended with a bare `actMs += Date.now() - actStartedAt` placed
   * AFTER the work, on the reasoning that a throw is already reported through
   * `failedRowCount`. That is true of the row but not of its TIME: on the throw
   * path the `+=` is never reached, so a reservation that hangs in
   * `releaseExternalRuntimeReservation` and then rejects contributes 0 s to
   * `release_pending_act`.
   *
   * That is the one shape this instrument exists to catch. A lock wait cut off
   * by `statement_timeout`/`lock_timeout` -- or a pool-acquire timeout -- ends
   * in a rejection, and `pg_stat_statements` does not record statements that
   * end in an error either. So the "slow SQL refuted" evidence on PEN-4380
   * cannot see this case, and before the `finally` neither could the metric
   * built to replace it: both instruments shared a blind spot over the only SQL
   * hypothesis still standing.
   *
   * The assertion is on the SUM, not the count: the sweep observes each
   * sub-stage once per pass regardless, so the count moves either way and would
   * pass against the very bug this pins.
   */
  it("records act time in release_pending_act even when the per-row release throws (PEN-4380)", async () => {
    await seedRunningRunWithObservedJob({
      name: "ActTimingThrowPathCo",
      slotId: 0,
      reservation: { kind: "release_pending" },
    });

    // Carry the row past every `continue` and into the act block. `missing`
    // short-circuits the jobUid comparison, so this needs no identity setup.
    mockReadAgentJobRunStatusByName.mockImplementation(async (name: string) => ({
      phase: "missing" as const,
      reason: "NotFound",
      message: `Kubernetes Job ${name} was not found`,
      name,
    }));

    // The only unguarded await in the act block -- the three follow-ons all
    // `.catch`. Hang first, THEN reject: an instantaneous rejection would leave
    // the delta at ~0 ms, and the assertion could not tell the fix from the bug.
    const HANG_MS = 120;
    mockReleaseExternalRuntimeReservation.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, HANG_MS));
      throw new Error("simulated lock wait cut off by statement_timeout");
    });

    const before = await readOrphanReapStageSum("release_pending_act");
    await heartbeat.reapOrphanedRuns();
    const after = await readOrphanReapStageSum("release_pending_act");

    expect(mockReleaseExternalRuntimeReservation).toHaveBeenCalled();
    // Half the hang is generous slop for a loaded CI box, while still sitting
    // far above the ~0 s a missing `finally` would record.
    expect(after - before).toBeGreaterThanOrEqual((HANG_MS / 1000) * 0.5);
  }, 120_000);

  it("does not log an identity mismatch when a terminal Job's reservation is already released (BLO-29133)", async () => {
    const { agentId, runId } = await seedRunningRunWithObservedJob({
      name: "TerminalJobReleasedReservationCo",
      slotId: 0,
      reservation: { kind: "released" },
    });
    const jobName = `ac-${runId.slice(0, 8)}`;
    const jobUid = `uid-${runId.slice(0, 8)}`;

    mockListManagedAgentJobs.mockResolvedValue([
      {
        // The run's own Job, already finished -- which is precisely why the
        // reconciler released the reservation.
        phase: "succeeded",
        reason: null,
        message: null,
        runId,
        agentId,
        name: jobName,
        uid: jobUid,
        createdAt: new Date(),
      },
    ]);

    const { mismatches, skips, overdue } = await reapCapturingFinalizeLogs();

    // The load-bearing assertion: this benign window contributes nothing to the
    // error rate. Fails on the parent commit, where it logs once per reap tick.
    expect(mismatches).toEqual([]);

    // ...but it stays observable at debug, naming the condition that identified
    // it in production. `null` is the no-active-row sentinel: a literal
    // "released" fallback could not be told apart from a real row state.
    expect(skips).toHaveLength(1);
    expect(skips[0][0]).toMatchObject({
      runId,
      jobName,
      jobUid,
      jobPhase: "succeeded",
      reservationState: null,
    });
    // Inside the stale window the skip is quiet: nothing above debug.
    expect(overdue).toEqual([]);
  }, 120_000);

  async function reapCapturingFinalizeLogs() {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    try {
      await heartbeat.reapOrphanedRuns();
      // Snapshot BEFORE restoring: mockRestore() also clears mock.calls, so a
      // post-restore read makes every "was not logged" assertion vacuous.
      return {
        mismatches: callsMatching(errorSpy, MISMATCH_MESSAGE),
        skips: callsMatching(debugSpy, FINALIZING_SKIP_MESSAGE),
        overdue: callsMatching(warnSpy, FINALIZE_OVERDUE_MESSAGE),
      };
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      debugSpy.mockRestore();
    }
  }

  function terminalJobFor(input: { runId: string; agentId: string }) {
    return {
      phase: "succeeded" as const,
      reason: null,
      message: null,
      runId: input.runId,
      agentId: input.agentId,
      name: `ac-${input.runId.slice(0, 8)}`,
      uid: `uid-${input.runId.slice(0, 8)}`,
      createdAt: new Date(),
    };
  }

  it("does not log an identity mismatch while the reservation is still release_pending (BLO-29133)", async () => {
    const { agentId, runId } = await seedRunningRunWithObservedJob({
      name: "TerminalJobReleasePendingCo",
      slotId: 0,
      reservation: { kind: "release_pending" },
    });
    mockListManagedAgentJobs.mockResolvedValue([terminalJobFor({ runId, agentId })]);

    const { mismatches, skips, overdue } = await reapCapturingFinalizeLogs();

    // The reconciler has started but not finished the release. Without the
    // release_pending arm of the guard this lands in the catch via
    // recordExternalRuntimeJobIdentity's `is not launchable from` throw.
    expect(mismatches).toEqual([]);
    expect(skips).toHaveLength(1);
    expect(skips[0][0]).toMatchObject({
      runId,
      jobPhase: "succeeded",
      reservationState: "release_pending",
    });
    expect(overdue).toEqual([]);
  }, 120_000);

  it("does not log an identity mismatch when the reservation starts releasing between the read and the stamp (BLO-29133)", async () => {
    const { agentId, runId } = await seedRunningRunWithObservedJob({
      name: "TerminalJobReleaseRaceCo",
      slotId: 0,
      reservation: { kind: "release_pending" },
    });
    mockListManagedAgentJobs.mockResolvedValue([terminalJobFor({ runId, agentId })]);
    // The reaper's unlocked read still sees `launched`; the stamp's locked
    // re-read sees the `release_pending` row. Production after #2664: every
    // remaining mismatch line had reservationState "launched" and an
    // errorMessage of `is not launchable from release_pending`.
    mockGetActiveExternalRuntimeReservation.mockImplementationOnce(async (dbArg, runIdArg) => {
      const row = await actualExternalRuntimeReservationsRef.current.getActiveExternalRuntimeReservation(dbArg, runIdArg);
      return row ? { ...row, state: "launched" as const } : row;
    });

    const { mismatches, skips, overdue } = await reapCapturingFinalizeLogs();

    // Fails on the parent commit: the stamp's throw lands in the catch at ERROR.
    expect(mismatches).toEqual([]);
    expect(skips).toHaveLength(1);
    expect(skips[0][0]).toMatchObject({ runId, jobPhase: "succeeded", reservationState: "release_pending" });
    expect(overdue).toEqual([]);
  }, 120_000);

  it("escalates the finalizing skip to warn once the run is silent past the stale window (BLO-29133)", async () => {
    // The same condition holds forever for a run whose row never leaves
    // `running` (postRun or workspace finalize died after the release). The
    // reap loop skips it as ambiguous, so this line is its only trace.
    const { agentId, runId } = await seedRunningRunWithObservedJob({
      name: "TerminalJobFinalizeOverdueCo",
      slotId: 0,
      reservation: { kind: "released" },
      // RUN_STALE_SILENCE_MS (EXTERNAL_LIFECYCLE_STALE_MS) is 15 min.
      lastActivityAt: new Date(Date.now() - 20 * 60 * 1000),
    });
    mockListManagedAgentJobs.mockResolvedValue([terminalJobFor({ runId, agentId })]);

    const { mismatches, skips, overdue } = await reapCapturingFinalizeLogs();

    expect(mismatches).toEqual([]);
    expect(skips).toEqual([]);
    expect(overdue).toHaveLength(1);
    expect(overdue[0][0]).toMatchObject({
      runId,
      jobPhase: "succeeded",
      reservationState: null,
    });
    expect((overdue[0][0] as { silentForMs: number }).silentForMs).toBeGreaterThanOrEqual(20 * 60 * 1000);
    // No row, no release clock.
    expect(overdue[0][0]).toMatchObject({ releasePendingForMs: null });
  }, 120_000);

  // BLO-49987: the reaper runs only on the scheduler-lease leader, while the
  // run's owner (the only writer of usage/session/cost) may be on the other
  // worker. A succeeded Job seen while the reservation still reads `launched`
  // used to be claimed as `job_complete` at once, so the owner's write was
  // refused and ~46% of succeeded runs kept no usage and no cost_events row.
  async function seedSucceededJobWithLaunchedReservation(
    name: string,
    lastActivityAt?: Date,
    phase: "succeeded" | "failed" = "succeeded",
  ) {
    const placeholder = randomUUID();
    const seeded = await seedRunningRunWithObservedJob({
      name,
      slotId: 0,
      reservation: {
        kind: "launched",
        expectedJobName: `ac-${placeholder}`,
        jobName: `ac-${placeholder}`,
        jobUid: `uid-${placeholder}`,
      },
      lastActivityAt,
    });
    const job = phase === "failed"
      ? {
          ...terminalJobFor(seeded),
          phase: "failed" as const,
          reason: "BackoffLimitExceeded",
          message: "Job has reached the specified backoff limit",
        }
      : terminalJobFor(seeded);
    await db
      .update(externalRuntimeReservations)
      .set({ expectedJobName: job.name, jobName: job.name, jobUid: job.uid })
      .where(eq(externalRuntimeReservations.id, seeded.reservationId));
    await db.insert(heartbeatRunEvents).values({
      companyId: seeded.companyId,
      runId: seeded.runId,
      agentId: seeded.agentId,
      seq: 1,
      eventType: "adapter.invoke",
      // Launch is a liveness signal: date it with the rest of the run.
      createdAt: lastActivityAt ?? new Date(),
    });
    mockListManagedAgentJobs.mockResolvedValue([job]);
    return seeded;
  }

  it("leaves a succeeded Job to its owner inside the stale window (BLO-49987)", async () => {
    const { runId } = await seedSucceededJobWithLaunchedReservation("SucceededJobOwnerGraceCo");

    await heartbeat.reapOrphanedRuns();

    const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((r) => r[0]);
    expect(run?.status).toBe("running");
  }, 120_000);

  // The two tests below are the control for the one above: they differ only in
  // lastActivityAt, and the grace guard is the only time-gated `continue`
  // between the identity stamp and finalize. Change the seeds together.
  // 8 min: past the 5-min grace but inside the 15-min stale window, so the
  // deferral cannot outlive the Job's 900s TTL and turn job_complete into
  // job_missing.
  it.each([
    { label: "past the grace, inside the stale window", silentMin: 8 },
    { label: "silent", silentMin: 20 },
  ])("finalizes a succeeded Job as job_complete once the owner is $label (BLO-49987)", async ({ silentMin }) => {
    const { runId } = await seedSucceededJobWithLaunchedReservation(
      `SucceededJobOwnerSilent${silentMin}Co`,
      new Date(Date.now() - silentMin * 60 * 1000),
    );

    await heartbeat.reapOrphanedRuns();

    const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((r) => r[0]);
    expect(run?.status).toBe("succeeded");
    expect((run?.resultJson as Record<string, any> | null)?.externalLifecycleRecovery?.reason).toBe("job_complete");
  }, 120_000);

  // BLO-58923: a failed Job gets the same owner grace. Only the owner reads the
  // provider's terminal result in time; the reaper's run-log read raced the
  // 429 line by seconds and booked a bare `job_failed`.
  it("leaves a failed Job to its owner inside the stale window (BLO-58923)", async () => {
    const { runId } = await seedSucceededJobWithLaunchedReservation("FailedJobOwnerGraceCo", undefined, "failed");

    await heartbeat.reapOrphanedRuns();

    const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((r) => r[0]);
    expect(run?.status).toBe("running");
  }, 120_000);

  // BLO-58923: once the owner is gone the reaper books the failed Job itself.
  // When the run log ends on a provider 429, the issue's continuation must
  // wait for the recorded reset instead of failing again and stranding it.
  // 8 min: past the 5-min owner grace above, inside the 15-min stale window.
  async function seedFailedContinuationWithLog(name: string, terminalEvent: Record<string, unknown> | null) {
    const seeded = await seedSucceededJobWithLaunchedReservation(
      name,
      new Date(Date.now() - 8 * 60 * 1000),
      "failed",
    );
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      title: "Continue after a provider refusal",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: seeded.agentId,
      checkoutRunId: seeded.runId,
      executionRunId: seeded.runId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `M${seeded.companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}-1`,
    });
    const store = getRunLogStore();
    const handle = await store.begin(seeded);
    await store.append(handle, { stream: "system", chunk: "starting\n", ts: new Date().toISOString() });
    if (terminalEvent) {
      await store.append(handle, {
        stream: "stdout",
        chunk: `${JSON.stringify(terminalEvent)}\n`,
        ts: new Date().toISOString(),
      });
    }
    await db
      .update(heartbeatRuns)
      .set({
        logStore: handle.store,
        logRef: handle.logRef,
        contextSnapshot: {
          issueId,
          wakeReason: "issue_continuation_needed",
          retryReason: "issue_continuation_needed",
          source: "issue.continuation_recovery",
        },
      })
      .where(eq(heartbeatRuns.id, seeded.runId));
    return { ...seeded, issueId };
  }

  function refusalEvent(input: { status: number; isError?: boolean; resetAt: Date }) {
    return {
      type: "result",
      subtype: "success",
      is_error: input.isError ?? true,
      api_error_status: input.status,
      terminal_reason: "api_error",
      num_turns: 1,
      result:
        `API Error: Request rejected (${input.status}) · All Claude subscription capacity for this tenant is ` +
        `rate-limited; capacity may reset at ${input.resetAt.toISOString()}; retry in 1800s`,
      usage: { input_tokens: 0, output_tokens: 0 },
    };
  }

  it("parks a failed continuation at the recorded 429 reset instead of stranding its issue (BLO-58923)", async () => {
    const resetAt = new Date(Date.now() + 30 * 60 * 1000);
    const { companyId, runId, issueId } = await seedFailedContinuationWithLog(
      "FailedContinuation429Co",
      refusalEvent({ status: 429, resetAt }),
    );

    await heartbeat.reapOrphanedRuns();

    const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((r) => r[0]);
    const resultJson = run?.resultJson as Record<string, any> | null;
    // The 429 stays a job_failed explanation, never a recoverable family.
    expect(run?.status).toBe("failed");
    expect(run?.errorCode).toBe("job_failed");
    expect(resultJson?.errorFamily).toBeUndefined();
    expect(resultJson?.externalLifecycleRecovery?.providerRefusalStatusCode).toBe(429);
    expect(resultJson?.providerCapacityResetProvenance?.source).toBe("server_parse_provider_capacity_horizon");

    const park = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, runId))
      .then((rows) => rows);
    expect(park).toHaveLength(1);
    expect(park[0]).toMatchObject({
      status: "scheduled_retry",
      scheduledRetryReason: "issue_continuation_needed",
      scheduledRetryAttempt: 1,
    });
    expect(park[0].scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(new Date(resultJson!.providerCapacityResetAt).getTime());

    // The park is the issue's execution path, so the stranded sweep leaves it.
    await heartbeat.reconcileStrandedAssignedIssues();
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((r) => r[0]);
    expect(issue?.status).toBe("in_progress");
    const comments = await db.select().from(issueComments).where(eq(issueComments.companyId, companyId));
    expect(comments.map((c) => c.body).join("\n")).not.toContain("no live execution path");
  }, 120_000);

  it.each([
    { label: "the log has no result event", event: () => null, priorAttempt: null },
    { label: "the result is not an error", event: () => refusalEvent({ status: 429, isError: false, resetAt: new Date(Date.now() + 1_800_000) }), priorAttempt: null },
    { label: "the refusal is a 529", event: () => refusalEvent({ status: 529, resetAt: new Date(Date.now() + 1_800_000) }), priorAttempt: null },
    { label: "the park cap is spent", event: () => refusalEvent({ status: 429, resetAt: new Date(Date.now() + 1_800_000) }), priorAttempt: 12 },
  ])("still strands a failed continuation when $label (BLO-58923)", async ({ label, event, priorAttempt }) => {
    const { companyId, runId, issueId } = await seedFailedContinuationWithLog(
      `FailedContinuationStrand${label.replace(/\W/g, "")}Co`,
      event(),
    );
    if (priorAttempt !== null) {
      await db
        .update(heartbeatRuns)
        .set({ scheduledRetryReason: "issue_continuation_needed", scheduledRetryAttempt: priorAttempt })
        .where(eq(heartbeatRuns.id, runId));
    }

    await heartbeat.reapOrphanedRuns();

    const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((r) => r[0]);
    expect(run?.errorCode).toBe("job_failed");
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((r) => r[0]);
    expect(issue?.status).toBe("blocked");
    const parks = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(parks.filter((row) => row.status === "scheduled_retry")).toEqual([]);
    const comments = await db.select().from(issueComments).where(eq(issueComments.companyId, companyId));
    expect(comments.map((c) => c.body).join("\n")).toContain("during terminal run recovery");
  }, 120_000);

  it.each([
    { kind: "release_pending" as const, reservationState: "release_pending" },
    { kind: "released" as const, reservationState: null },
  ])("does not log an identity mismatch while the Job is still active in the finalize window: $kind (BLO-29133)", async ({ kind, reservationState }) => {
    // Production after the first fix: the pod is often still `active` for a
    // few seconds after the release starts, and that fell through to the catch.
    const { agentId, runId } = await seedRunningRunWithObservedJob({
      name: `ActiveJobFinalizing${kind}Co`,
      slotId: 0,
      reservation: { kind },
    });
    mockListManagedAgentJobs.mockResolvedValue([{ ...terminalJobFor({ runId, agentId }), phase: "active" as const }]);

    const { mismatches, skips, overdue } = await reapCapturingFinalizeLogs();

    expect(mismatches).toEqual([]);
    expect(skips).toHaveLength(1);
    expect(skips[0][0]).toMatchObject({ runId, jobPhase: "active", reservationState });
    expect(overdue).toEqual([]);
  }, 120_000);

  it("does not log an identity mismatch when a still-active Job's reservation starts releasing between the read and the stamp (BLO-29133)", async () => {
    // Production 2026-10-15 (runs 47ba317e, 2544af7c): the run was cancelled or
    // killed, the reaper's read still saw `launched`, and the Job pod was still
    // `active` while it drained. The release is seconds old, not an orphan.
    const { agentId, runId } = await seedRunningRunWithObservedJob({
      name: "ActiveJobReleaseRaceCo",
      slotId: 0,
      reservation: { kind: "release_pending" },
      lastActivityAt: new Date(Date.now() - 20 * 60 * 1000),
    });
    mockListManagedAgentJobs.mockResolvedValue([{ ...terminalJobFor({ runId, agentId }), phase: "active" as const }]);
    mockGetActiveExternalRuntimeReservation.mockImplementationOnce(async (dbArg, runIdArg) => {
      const row = await actualExternalRuntimeReservationsRef.current.getActiveExternalRuntimeReservation(dbArg, runIdArg);
      return row ? { ...row, state: "launched" as const } : row;
    });

    const { mismatches, skips } = await reapCapturingFinalizeLogs();

    // Fails on the parent commit: the catch only downgraded non-active Jobs.
    expect(mismatches).toEqual([]);
    expect(skips).toHaveLength(1);
    expect(skips[0][0]).toMatchObject({ runId, jobPhase: "active", reservationState: "release_pending" });
  }, 120_000);

  it("judges a draining Job by release age, not run silence, so a fresh stale-kill is not an orphan (BLO-29133)", async () => {
    // Production 2026-10-15 (run d51468be, external_lifecycle_stale_killed):
    // a stale-killed run is silent past the window by definition, so the run
    // clock flagged its still-draining Job 20s after the kill.
    const { agentId, runId } = await seedRunningRunWithObservedJob({
      name: "ActiveJobFreshReleaseCo",
      slotId: 0,
      reservation: { kind: "release_pending" },
      lastActivityAt: new Date(Date.now() - 20 * 60 * 1000),
      releaseStartedAt: new Date(),
    });
    mockListManagedAgentJobs.mockResolvedValue([{ ...terminalJobFor({ runId, agentId }), phase: "active" as const }]);

    const { mismatches, skips, overdue } = await reapCapturingFinalizeLogs();

    // Fails on the parent commit: run silence alone sent it to the catch.
    expect(mismatches).toEqual([]);
    // And at debug, not warn: the warn was keyed on run silence too.
    expect(overdue).toEqual([]);
    expect(skips).toHaveLength(1);
    const releasePendingForMs = (skips[0][0] as { releasePendingForMs: number }).releasePendingForMs;
    expect(releasePendingForMs).toBeGreaterThanOrEqual(0);
    expect(releasePendingForMs).toBeLessThan(15 * 60 * 1000);
  }, 120_000);

  it("still logs an active Job at error once its release has been pending past the stale window (BLO-29133)", async () => {
    // The orphan guard is kept: a Job still active 20 min into its release
    // outlived it, whatever the run clock says.
    const { agentId, runId } = await seedRunningRunWithObservedJob({
      name: "ActiveJobStaleReleaseCo",
      slotId: 0,
      reservation: { kind: "release_pending" },
      releaseStartedAt: new Date(Date.now() - 20 * 60 * 1000),
    });
    mockListManagedAgentJobs.mockResolvedValue([{ ...terminalJobFor({ runId, agentId }), phase: "active" as const }]);

    const { mismatches, skips, overdue } = await reapCapturingFinalizeLogs();

    expect(skips).toEqual([]);
    expect(overdue).toEqual([]);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0][0]).toMatchObject({ runId, jobPhase: "active", reservationState: "release_pending" });
    expect((mismatches[0][0] as { errorMessage: string }).errorMessage).toContain("not launchable from release_pending");
  }, 120_000);

  it("still logs an active Job with no reservation at error once past the stale window (BLO-29133)", async () => {
    // A Job still running long after its reservation was released is a real
    // orphan, not a finalize race: the guard must not swallow it.
    const { agentId, runId } = await seedRunningRunWithObservedJob({
      name: "ActiveJobOrphanCo",
      slotId: 0,
      reservation: { kind: "released" },
      lastActivityAt: new Date(Date.now() - 20 * 60 * 1000),
    });
    mockListManagedAgentJobs.mockResolvedValue([{ ...terminalJobFor({ runId, agentId }), phase: "active" as const }]);

    const { mismatches, skips, overdue } = await reapCapturingFinalizeLogs();

    expect(skips).toEqual([]);
    expect(overdue).toEqual([]);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0][0]).toMatchObject({ runId, jobPhase: "active", reservationState: null });
    expect((mismatches[0][0] as { errorMessage: string }).errorMessage).toContain("No active external-runtime reservation");
  }, 120_000);

  it("still logs a real Job-name divergence at error, naming the reservation and slot (BLO-29133)", async () => {
    const observedJobName = "ac-observed-divergent";
    const observedJobUid = "uid-observed-divergent";
    const { agentId, runId, reservationId } = await seedRunningRunWithObservedJob({
      name: "DivergentJobIdentityCo",
      slotId: 3,
      reservation: {
        kind: "launched",
        expectedJobName: "ac-persisted-divergent",
        jobName: "ac-persisted-divergent",
        jobUid: "uid-persisted-divergent",
      },
    });

    mockListManagedAgentJobs.mockResolvedValue([
      {
        // Still active, and carrying an identity the persisted reservation
        // disagrees with: a genuine mismatch, not a finalize-window artefact.
        phase: "active",
        reason: null,
        message: null,
        runId,
        agentId,
        name: observedJobName,
        uid: observedJobUid,
        createdAt: new Date(),
      },
    ]);

    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    let mismatches: unknown[][] = [];
    try {
      await heartbeat.reapOrphanedRuns();
      mismatches = callsMatching(errorSpy, MISMATCH_MESSAGE);
    } finally {
      errorSpy.mockRestore();
    }

    expect(mismatches).toHaveLength(1);
    const payload = mismatches[0][0] as Record<string, unknown>;
    // The guard that tripped is now readable without the Error message: before
    // this change the payload carried only runId/jobName/jobUid, and `error`
    // serialized to `{}` because pino only applies its Error serializer to `err`.
    expect(payload).toMatchObject({
      runId,
      jobName: observedJobName,
      jobUid: observedJobUid,
      jobPhase: "active",
      reservationId,
      slotId: 3,
      reservationState: "launched",
      expectedJobName: "ac-persisted-divergent",
      persistedJobName: "ac-persisted-divergent",
      persistedJobUid: "uid-persisted-divergent",
    });
    expect(payload.error).toBeInstanceOf(Error);
    expect((payload.error as Error).message).toContain("Job identity mismatch");
    expect(payload.errorMessage).toContain("Job identity mismatch");
  }, 120_000);

  // BLO-18995: `drainRunningRunsForShutdown` marks in-flight runs `interrupted`
  // on SIGTERM but never releases their runtime slot reservation. The row keeps
  // `released_at IS NULL`, and the partial unique index
  // `external_runtime_reservations_active_slot_idx (agent_id, slot_id) WHERE
  // released_at IS NULL` then blocks that slot permanently — so every worker
  // restart with a run in flight ratchets the agent's effective concurrency
  // down by one, silently and cumulatively. Found in production with four
  // agents each holding a dead slot for 1-5 days (Ally 4/5 slots, Release
  // Engineer 1/2).
  //
  // The reconcile sweeper could not see these rows: its WHERE matched only
  // `release_pending`, or `reserved`/`launching` with a NULL job name. A
  // shutdown-interrupted reservation is `launched` WITH a job name.
  async function seedLaunchedReservationForTerminalRun(input: {
    runStatus: "interrupted" | "failed" | "cancelled";
    slotId?: number;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const jobName = `agent-claude-shutdown-leak-${runId.slice(0, 8)}`;
    const jobUid = `uid-${runId.slice(0, 8)}`;
    const issuePrefix = `L${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "ShutdownSlotLeakCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ShutdownSlotLeakAgent",
      role: "engineer",
      status: "idle",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 5, concurrencyEnabled: true } },
      permissions: {},
    });

    const finishedAt = new Date(Date.now() - 60 * 60 * 1000);
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: input.runStatus,
      startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      finishedAt,
      error: "Interrupted by graceful server shutdown (SIGTERM); retry queued for restart recovery",
      errorCode: "server_shutdown_interrupted",
      contextSnapshot: {},
      createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      updatedAt: finishedAt,
    });

    // Exactly the shape SIGTERM leaves behind: launched, identified, unreleased.
    await db.insert(externalRuntimeReservations).values({
      id: randomUUID(),
      companyId,
      agentId,
      runId,
      slotId: input.slotId ?? 1,
      state: "launched",
      expectedJobName: jobName,
      jobName,
      jobUid,
      reservedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      launchedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      releasedAt: null,
      // external_runtime_reservations_isolation_binding_check requires all three
      // isolation columns to be set together, or all three NULL.
      isolationMode: "run",
      isolationKey: `run:${runId}`,
      isolationBoundAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });

    return { companyId, agentId, runId, jobName, jobUid };
  }

  it("releases a launched reservation left behind by a shutdown-interrupted run once its Job is gone (BLO-18995)", async () => {
    const { runId, jobName, jobUid } = await seedLaunchedReservationForTerminalRun({
      runStatus: "interrupted",
    });

    // The Job is genuinely gone (the k8s NotFound path returns phase "missing").
    mockReadAgentJobRunStatusByName.mockImplementation(async (name: string) => ({
      phase: "missing" as const,
      reason: "NotFound",
      message: `Kubernetes Job ${name} was not found`,
      name,
    }));

    await heartbeat.reapOrphanedRuns();

    const reservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);

    // REGRESSION GUARD: the slot must be reclaimed, not held forever.
    expect(reservation.releasedAt).not.toBeNull();
    expect(reservation.state).toBe("released");
    expect(reservation.releaseReason).toBe("job_terminal_or_missing");
    expect(mockReadAgentJobRunStatusByName).toHaveBeenCalledWith(jobName);
    expect(jobUid).toBeTruthy();
  }, 120_000);

  it("keeps the slot reserved while a shutdown-interrupted run's Job is still active (BLO-18995)", async () => {
    // The other half of the fix: widening the sweeper's WHERE must not release
    // a slot whose Job outlived the worker, or the agent would over-allocate
    // and two Jobs could share one slot. Selection is not release — the
    // per-row Job-phase check still has to gate it.
    const { runId } = await seedLaunchedReservationForTerminalRun({
      runStatus: "interrupted",
      slotId: 2,
    });

    mockReadAgentJobRunStatusByName.mockImplementation(async (name: string) => ({
      phase: "active" as const,
      reason: null,
      message: null,
      name,
    }));

    await heartbeat.reapOrphanedRuns();

    const reservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);

    expect(reservation.releasedAt).toBeNull();
    expect(reservation.state).toBe("launched");
  }, 120_000);

  /**
   * PEN-2400 (Ally non-blocking 1 on PR #1195).
   *
   * `startNextQueuedRunForAgent` is called unguarded at every other site in
   * heartbeat.ts, and correctly so — those are single-subject paths whose caller
   * owns the failure. The reservation reconciler is the exception: it runs inside
   * a per-reservation batch loop whose `catch` means "this reservation may still
   * be held", incrementing `failedRowCount` and driving the
   * `paperclip_orphaned_runtime_resource_metrics_refresh_success` gauge to 0.
   *
   * By the dispatch line the release has already COMMITTED — the slot is free.
   * So a dispatch failure landing in that catch reports a reservation-backlog
   * failure that did not happen, on a sweep that in fact drained the row. The
   * gauge assertion below is the discriminator: with the unguarded `await` it
   * reads 0, with the `.catch()` it reads 1.
   */
  it("reports a released slot as drained even when the follow-on queued dispatch throws (PEN-2400)", async () => {
    const { runId, agentId } = await seedLaunchedReservationForTerminalRun({
      runStatus: "interrupted",
      slotId: 3,
    });

    mockReadAgentJobRunStatusByName.mockImplementation(async (name: string) => ({
      phase: "missing" as const,
      reason: "NotFound",
      message: `Kubernetes Job ${name} was not found`,
      name,
    }));

    const dispatchAttempts: string[] = [];
    queuedDispatchFailureForTest = (dispatchAgentId) => {
      dispatchAttempts.push(dispatchAgentId);
      throw new Error("simulated queued-dispatch failure (PEN-2400)");
    };

    await heartbeat.reapOrphanedRuns();

    // POSITIVE CONTROL. Everything below is vacuous if the reconciler never
    // reached the dispatch line — `startNextQueuedRunForAgent` has four early
    // returns ahead of this hook, any of which would make the throw unreachable
    // and the gauge read 1 for reasons that have nothing to do with the fix.
    expect(dispatchAttempts).toContain(agentId);

    const reservation = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);

    // The release committed before the dispatch was attempted.
    expect(reservation.releasedAt).not.toBeNull();
    expect(reservation.state).toBe("released");

    // ...so the sweep must not report itself as having failed to drain.
    expect(await readOrphanedRuntimeResourceRefreshSuccess()).toBe(1);
  }, 120_000);

  it.each([
    { holder: "a finished run", refused: 1 },
    { holder: "the last queued run", refused: 2 },
  ])("offers a full slot pool only the runs that can claim: slot held by $holder (BLO-68109)", async ({ holder, refused }) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const finishedRunId = randomUUID();
    const lastQueuedRunId = randomUUID();
    const holderRunId = holder === "a finished run" ? finishedRunId : lastQueuedRunId;

    await db.insert(companies).values({
      id: companyId,
      name: "Full Slot Pool Co",
      issuePrefix: "FSP",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claude K8s",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    const run = { companyId, agentId, invocationSource: "assignment", triggerDetail: "system", contextSnapshot: {} };
    await db.insert(heartbeatRuns).values([
      { ...run, id: finishedRunId, status: "succeeded" },
      { ...run, id: randomUUID(), status: "queued", createdAt: new Date(Date.now() - 3_000) },
      { ...run, id: randomUUID(), status: "queued", createdAt: new Date(Date.now() - 2_000) },
      { ...run, id: lastQueuedRunId, status: "queued", createdAt: new Date(Date.now() - 1_000) },
    ]);
    // The only slot is held by a run that is not `running`, so availableSlots reads 1.
    await db.insert(externalRuntimeReservations).values({
      companyId,
      agentId,
      runId: holderRunId,
      slotId: 0,
      state: "reserved",
      isolationMode: "pending",
      isolationKey: `pending:${holderRunId}`,
      isolationBoundAt: new Date(),
      // Its Job is still finishing, so neither finalize nor the reaper may release the slot yet.
      expectedJobName: "agent-claude-still-finishing",
    });
    mockReadAgentJobRunStatusByName.mockImplementation(async (name: string) => ({
      phase: "active" as const,
      reason: "Running",
      message: `Kubernetes Job ${name} is active`,
      name,
    }));

    const refusals = async () => (await renderMetrics()).body
      .split("\n")
      .filter((row) => row.startsWith("paperclip_queued_run_claim_refused_total{")
        && row.includes('arm="external_lifecycle_slots_exhausted"'))
      .reduce((sum, row) => sum + Number(row.trim().split(/\s+/).at(-1)), 0);

    const before = await refusals();
    await heartbeat.resumeQueuedRuns();

    expect(await refusals() - before).toBe(refused);
    const lastQueued = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, lastQueuedRunId));
    expect(lastQueued[0]!.startedAt !== null).toBe(holderRunId === lastQueuedRunId);
  }, 120_000);

  // BLO-21256: audit of whether ExternalRuntimeIsolationConflictError -- the
  // sole trigger for deferRunForK8sIsolationConflict() (heartbeat.ts's outer
  // catch reacts only to that type) -- can be raised for a run after its own
  // Job has already been created. It cannot, by construction:
  // bindExternalRuntimeReservationIsolation only reaches the
  // legacyWriter-check/UPDATE code that can throw the conflict error while the
  // reservation's isolationMode is still the "pending"/"legacy" placeholder
  // (the `replaceableBinding` gate). Once a real isolationMode/isolationKey is
  // bound -- which happens strictly before Job identity is ever stamped, since
  // markExternalRuntimeReservationLaunching/recordExpectedExternalRuntimeJobName/
  // recordExternalRuntimeJobIdentity all require state to have already left
  // "reserved" via a successful (non-throwing) bind -- any further bind
  // attempt on that same reservation either no-ops (exact key match) or throws
  // a plain drift Error, never ExternalRuntimeIsolationConflictError. This
  // test pins both halves: the conflict mechanism is real (a still-pending
  // contender loses to an active writer), and it is categorically unreachable
  // once the run's own Job has been created. If a future refactor weakens the
  // `replaceableBinding` gate (e.g. moves isolation binding to after Job
  // creation, or lets an already-bound reservation re-enter the throw path),
  // this test fails.
  it("cannot raise ExternalRuntimeIsolationConflictError for a run whose Job has already been created (BLO-21256)", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const jobHolderRunId = randomUUID();
    const contenderRunId = randomUUID();
    const sharedIsolationKey = `workspace:${randomUUID()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "External Runtime Post-Launch Conflict Co",
      issuePrefix: "EPL",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claude K8s Post-Launch",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 2, concurrencyEnabled: true },
      },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: jobHolderRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        contextSnapshot: {},
      },
      {
        id: contenderRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        contextSnapshot: {},
      },
    ]);

    // Take the job-holder run all the way through the real production
    // sequence: claim -> bind -> launching -> expected name -> Job identity
    // stamped. This is "createNamespacedJob has already been issued" for it.
    const jobHolderClaim = await claimRunWithExternalRuntimeSlot(db, jobHolderRunId, new Date(), 0);
    expect(jobHolderClaim).not.toBeNull();
    await bindExternalRuntimeReservationIsolation(db, {
      runId: jobHolderRunId,
      reservationId: jobHolderClaim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: sharedIsolationKey,
    });
    const launching = await markExternalRuntimeReservationLaunching(db, jobHolderRunId);
    expect(launching).not.toBeNull();
    await recordExpectedExternalRuntimeJobName(db, {
      runId: jobHolderRunId,
      jobName: "already-created-job",
      reservationId: launching!.id,
      slotId: launching!.slotId,
    });
    const launched = await recordExternalRuntimeJobIdentity(db, {
      runId: jobHolderRunId,
      reservationId: launching!.id,
      slotId: launching!.slotId,
      jobName: "already-created-job",
      jobUid: "already-created-job-uid",
    });
    expect(launched).toMatchObject({ state: "launched", jobName: "already-created-job" });

    // Control case: the conflict mechanism is real. A second, still-pending
    // reservation contending for the SAME key against the now-active writer
    // above throws ExternalRuntimeIsolationConflictError, as designed.
    const contenderClaim = await claimRunWithExternalRuntimeSlot(db, contenderRunId, new Date(), 1);
    expect(contenderClaim).not.toBeNull();
    let contenderError: unknown;
    try {
      await bindExternalRuntimeReservationIsolation(db, {
        runId: contenderRunId,
        reservationId: contenderClaim!.reservation.id,
        isolationMode: "workspace",
        isolationKey: sharedIsolationKey,
      });
    } catch (err) {
      contenderError = err;
    }
    expect(contenderError).toBeInstanceOf(ExternalRuntimeIsolationConflictError);
    expect((contenderError as InstanceType<typeof ExternalRuntimeIsolationConflictError>).conflictingRunId).toBe(
      jobHolderRunId,
    );

    // The load-bearing assertion: re-binding the JOB-HOLDER's own reservation
    // to a different key (e.g. a resumed/duplicate dispatch pass recomputing
    // isolation identity) must NEVER raise ExternalRuntimeIsolationConflictError.
    // If it did, deferRunForK8sIsolationConflict() would push this run back to
    // queued/started_at:null with external_run_id nulled while the Job stamped
    // above keeps running -- exactly the stranding this issue audited for.
    let rebindError: unknown;
    try {
      await bindExternalRuntimeReservationIsolation(db, {
        runId: jobHolderRunId,
        reservationId: launching!.id,
        isolationMode: "run",
        isolationKey: `run:${jobHolderRunId}`,
      });
    } catch (err) {
      rebindError = err;
    }
    expect(rebindError).not.toBeInstanceOf(ExternalRuntimeIsolationConflictError);
    expect(rebindError).toBeInstanceOf(Error);
    expect((rebindError as Error).message).toMatch(/isolation binding drift/);

    // And the reservation/run backing the live Job were left untouched by the
    // rejected re-bind attempt -- no stranding.
    const jobHolderReservationAfter = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, jobHolderRunId))
      .then((rows) => rows[0]);
    expect(jobHolderReservationAfter).toMatchObject({
      state: "launched",
      isolationMode: "workspace",
      isolationKey: sharedIsolationKey,
      jobName: "already-created-job",
      jobUid: "already-created-job-uid",
      releasedAt: null,
    });
    const jobHolderRunAfter = await db
      .select({
        status: heartbeatRuns.status,
        startedAt: heartbeatRuns.startedAt,
        externalRunId: heartbeatRuns.externalRunId,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, jobHolderRunId))
      .then((rows) => rows[0]);
    expect(jobHolderRunAfter?.status).toBe("running");
    expect(jobHolderRunAfter?.startedAt).not.toBeNull();
  }, 120_000);

  /**
   * BLO-20482: the cancel cascade calls deleteExactExternalRuntimeJob for every
   * external-lifecycle run, and reaches it with NO active reservation by design
   * (the dispatcher may already have released a terminal run's reservation).
   * That benign path used to log at error ~13x/26min, all with
   * reservationId: null, poisoning the API error rate. Downgrading it must not
   * also silence the genuinely anomalous case, so both directions are pinned.
   */
  async function seedCancellableExternalRun(input: {
    reservation: "none" | "identity_missing";
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const reservationId = randomUUID();
    const issuePrefix = `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "DeletionRefusalCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "DeletionRefusalAgent",
      role: "engineer",
      status: "running",
      // hasExternalLifecycle(...) is what arms the cancel cascade.
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 5, concurrencyEnabled: true } },
      permissions: {},
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      // Must be in CANCELLABLE_HEARTBEAT_RUN_STATUSES for cancelRun to proceed.
      status: "running",
      startedAt: new Date(Date.now() - 60 * 1000),
      contextSnapshot: {},
    });

    if (input.reservation === "identity_missing") {
      // Reservation persisted and unreleased, but the Job identity stamp never
      // landed -- a Job may be live that we cannot safely target.
      await db.insert(externalRuntimeReservations).values({
        id: reservationId,
        companyId,
        agentId,
        runId,
        slotId: 1,
        state: "launching",
        expectedJobName: `agent-claude-${runId.slice(0, 8)}`,
        jobName: null,
        jobUid: null,
        reservedAt: new Date(Date.now() - 60 * 1000),
        releasedAt: null,
        isolationMode: "run",
        isolationKey: `run:${runId}`,
        isolationBoundAt: new Date(Date.now() - 60 * 1000),
      });
    }

    return { companyId, agentId, runId, reservationId };
  }

  const REFUSAL_MESSAGE = "refusing external-runtime Job deletion without persisted name and UID";
  const SKIP_MESSAGE = "skipping external-runtime Job deletion: no active reservation to target";

  function callsMatching(spy: ReturnType<typeof vi.spyOn>, needle: string) {
    return spy.mock.calls.filter(
      ([, message]) => typeof message === "string" && message.includes(needle),
    );
  }

  it("cancels a run with no active reservation without logging at error (BLO-20482)", async () => {
    const { runId } = await seedCancellableExternalRun({ reservation: "none" });

    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    let refusals: unknown[][] = [];
    let skipped: unknown[][] = [];
    try {
      await heartbeat.cancelRun(runId, "cancelled by test");
      // Snapshot BEFORE restoring: mockRestore() also resets mock.calls, so
      // reading the spy afterwards silently sees an empty array and every
      // "was not logged" assertion passes vacuously.
      refusals = callsMatching(errorSpy, REFUSAL_MESSAGE);
      skipped = callsMatching(debugSpy, SKIP_MESSAGE);
    } finally {
      errorSpy.mockRestore();
      debugSpy.mockRestore();
    }

    // The load-bearing assertion: this benign path contributes nothing to the
    // error rate.
    expect(refusals).toEqual([]);

    // ...but it is still observable at debug, carrying the null reservationId
    // that identified the condition in production.
    expect(skipped).toHaveLength(1);
    expect(skipped[0][0]).toMatchObject({ runId, reservationId: null });

    // Refusal semantics are unchanged: no delete is attempted, so the caller
    // still treats the result as fail-closed.
    expect(mockDeleteAgentJobExact).not.toHaveBeenCalled();

    const runAfter = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    expect(runAfter?.status).toBe("cancelled");
  }, 120_000);

  it("still logs at error when a persisted reservation has no Job identity (BLO-20482)", async () => {
    const { runId, reservationId } = await seedCancellableExternalRun({
      reservation: "identity_missing",
    });

    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    let refusals: unknown[][] = [];
    try {
      await heartbeat.cancelRun(runId, "cancelled by test");
      // Snapshot before restoring -- see the sibling test.
      refusals = callsMatching(errorSpy, REFUSAL_MESSAGE);
    } finally {
      errorSpy.mockRestore();
    }

    // Guards the downgrade from being over-broad: a reservation we persisted
    // but never stamped is a real anomaly and must stay loud.
    expect(refusals).toHaveLength(1);
    expect(refusals[0][0]).toMatchObject({ runId, reservationId });

    expect(mockDeleteAgentJobExact).not.toHaveBeenCalled();
  }, 120_000);

  /**
   * BLO-28865 (parent BLO-27700). An agent whose adapterType changes while it
   * holds an in-flight external-lifecycle run used to strand its reservation
   * forever: `recordExpectedExternalRuntimeJobName` matches a `launched` row by
   * exact `expectedJobName` equality, the new adapter presents a
   * differently-prefixed Job name (`agent-opencode-*` -> `ac-*`), zero rows
   * match, and the throw repeats on EVERY launch. The unreleased row keeps
   * holding the agent's slot via
   * `external_runtime_reservations_active_slot_idx`, so all launches stall.
   * Recovery was incidental, arriving only at the 45-minute hard-stale kill.
   *
   * The fix cancels the in-flight run (routes/agents.ts, on adapter-type
   * change) instead of touching the reservation, which is what makes the
   * old-named Job teardown possible at all -- see the AC#2 assertion below.
   */
  async function seedMigratingAgentWithLaunchedReservation() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const reservationId = randomUUID();
    // Deliberately the PRE-migration prefix: this is the identity the
    // reservation holds and the only handle anything has on the live Job.
    const oldJobName = `agent-opencode-${runId.slice(0, 8)}`;
    const oldJobUid = `uid-opencode-${runId.slice(0, 8)}`;
    const issuePrefix = `M${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "AdapterMigrationCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "AdapterMigrationAgent",
      role: "engineer",
      status: "running",
      adapterType: "opencode_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 5, concurrencyEnabled: true } },
      permissions: {},
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      // In flight, and in CANCELLABLE_HEARTBEAT_RUN_STATUSES.
      status: "running",
      startedAt: new Date(Date.now() - 5 * 60 * 1000),
      contextSnapshot: {},
    });

    await db.insert(externalRuntimeReservations).values({
      id: reservationId,
      companyId,
      agentId,
      runId,
      slotId: 0,
      state: "launched",
      expectedJobName: oldJobName,
      jobName: oldJobName,
      jobUid: oldJobUid,
      reservedAt: new Date(Date.now() - 5 * 60 * 1000),
      launchedAt: new Date(Date.now() - 5 * 60 * 1000),
      releasedAt: null,
      isolationMode: "run",
      isolationKey: `run:${runId}`,
      isolationBoundAt: new Date(Date.now() - 5 * 60 * 1000),
    });

    return { companyId, agentId, runId, reservationId, oldJobName, oldJobUid };
  }

  it("tears down the old-named Job and frees the slot when an agent's adapter type changes mid-run (BLO-28865)", async () => {
    const { agentId, runId, oldJobName, oldJobUid } =
      await seedMigratingAgentWithLaunchedReservation();

    // The committed half of the PATCH: the agent is now codex_local while its
    // reservation still describes the opencode_k8s Job. This is exactly the
    // divergence that wedged production.
    await db
      .update(agents)
      .set({ adapterType: "codex_local", updatedAt: new Date() })
      .where(eq(agents.id, agentId));

    // What routes/agents.ts now invokes from its adapter-type-change block.
    const cancelled = await heartbeat.cancelExternalRuntimeReservationHoldersForAgent(
      agentId,
      "Cancelled because the agent's adapter type changed from opencode_k8s to codex_local",
    );
    expect(cancelled).toBe(1);

    // AC#2 -- the load-bearing one. The orphaned pre-change Job must be torn
    // down, and it can only be targeted by the OLD name/UID. A fix that
    // re-armed the reservation (nulling jobName/jobUid) would have nothing to
    // pass here, which is precisely why re-arming leaks a live pod that can
    // still burn node CPU and make model calls.
    expect(mockDeleteAgentJobExact).toHaveBeenCalledWith(
      expect.objectContaining({ runId, agentId, name: oldJobName, uid: oldJobUid }),
    );
    // Pinned as a negative too: deleting under the post-migration prefix would
    // silently miss the real Job while looking like a successful teardown.
    expect(mockDeleteAgentJobExact).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: expect.stringMatching(/^ac-/) }),
    );

    const runAfter = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    expect(runAfter?.status).toBe("cancelled");

    // AC#1 -- one reaper cycle, not the 45-minute hard-stale boundary. The Job
    // is gone because the cascade above deleted it.
    mockReadAgentJobRunStatusByName.mockImplementation(async (name: string) => ({
      phase: "missing" as const,
      reason: "NotFound",
      message: `Kubernetes Job ${name} was not found`,
      name,
    }));
    await heartbeat.reapOrphanedRuns();

    const reservationAfter = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);
    expect(reservationAfter.releasedAt).not.toBeNull();
    expect(reservationAfter.state).toBe("released");

    // AC#3 -- the agent can launch again. This is the assertion that actually
    // proves the wedge is gone: slot 0 is the one the stranded row held via
    // external_runtime_reservations_active_slot_idx, so a successful claim on
    // that exact slot is only possible once the strand is released.
    const nextRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: nextRunId,
      companyId: reservationAfter.companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {},
    });
    const nextClaim = await claimRunWithExternalRuntimeSlot(db, nextRunId, new Date(), 0);
    expect(nextClaim).not.toBeNull();
    expect(nextClaim!.reservation.agentId).toBe(agentId);
  }, 120_000);

  it("leaves a queued run alone -- only reservation holders are cancelled (BLO-28865)", async () => {
    const { companyId, agentId, runId } = await seedMigratingAgentWithLaunchedReservation();

    // A second run that was never dispatched: no reservation, no Job. It would
    // launch perfectly well under the new adapter, so the migration must not
    // kill it. This is the difference between this narrow helper and the
    // pause path's cancelActiveForAgent, which cancels every queued/running/
    // scheduled_retry run for the agent.
    const queuedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {},
    });

    await db
      .update(agents)
      .set({ adapterType: "claude_k8s", updatedAt: new Date() })
      .where(eq(agents.id, agentId));

    const cancelled = await heartbeat.cancelExternalRuntimeReservationHoldersForAgent(
      agentId,
      "Cancelled because the agent's adapter type changed from opencode_k8s to claude_k8s",
    );

    // Exactly one: the reservation holder. Not the queued run.
    expect(cancelled).toBe(1);

    const statuses = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    const byId = new Map(statuses.map((row) => [row.id, row.status]));
    expect(byId.get(runId)).toBe("cancelled");
    expect(byId.get(queuedRunId)).not.toBe("cancelled");
  }, 120_000);

  it("names a Job-name mismatch distinctly instead of folding it into the generic non-launchable error (BLO-28865)", async () => {
    const { runId, reservationId, oldJobName } =
      await seedMigratingAgentWithLaunchedReservation();

    // Exactly what the post-migration adapter presents on its next launch.
    const newJobName = `ac-${runId.slice(0, 8)}`;

    let caught: unknown;
    try {
      await recordExpectedExternalRuntimeJobName(db, { runId, jobName: newJobName });
    } catch (error) {
      caught = error;
    }

    // AC#4: the mismatch is *named*, not swallowed into one error string. The
    // distinction matters operationally -- a generic non-launchable
    // reservation means the run lost a race and retrying is the answer, while
    // this means the caller's identity changed underneath an intact
    // reservation and retrying can never clear it.
    expect(caught).toBeInstanceOf(ExternalRuntimeJobNameMismatchError);
    const mismatch = caught as ExternalRuntimeJobNameMismatchError;
    expect(mismatch.code).toBe("external_runtime_job_name_mismatch");
    // Structured fields, not just interpolation: this is what lets the
    // condition be counted and correlated rather than grepped out of prose.
    expect(mismatch.runId).toBe(runId);
    expect(mismatch.reservationId).toBe(reservationId);
    expect(mismatch.expectedJobName).toBe(oldJobName);
    expect(mismatch.receivedJobName).toBe(newJobName);

    // The reservation is untouched by the failed launch -- still holding the
    // old identity, so the teardown path above remains available.
    const reservationAfter = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, runId))
      .then((rows) => rows[0]);
    expect(reservationAfter.jobName).toBe(oldJobName);
    expect(reservationAfter.releasedAt).toBeNull();
  }, 120_000);

  it("leaves an unchanged-adapter launch path alone (BLO-28865 AC#6)", async () => {
    const { runId, oldJobName } = await seedMigratingAgentWithLaunchedReservation();

    // No adapter-type change: the same Job name arrives that the reservation
    // was launched with. The normal reserved -> launching -> launched ->
    // released lifecycle must be completely unaffected by the mismatch branch
    // added above.
    const reservation = await recordExpectedExternalRuntimeJobName(db, {
      runId,
      jobName: oldJobName,
    });
    expect(reservation).not.toBeNull();
    expect(reservation!.state).toBe("launched");
    expect(reservation!.expectedJobName).toBe(oldJobName);

    const released = await releaseExternalRuntimeReservation(db, {
      runId,
      reason: "test_normal_lifecycle",
    });
    expect(released).not.toBeNull();
    expect(released!.releasedAt).not.toBeNull();
  }, 120_000);
  /**
   * BLO-28865 Defect 2. The alert rule is only as good as this predicate: the
   * whole reason the rule is not a threshold over
   * `paperclip_external_runtime_reservation_oldest_age_seconds` is that the
   * strand-versus-long-run distinction is made HERE, in SQL. Both directions
   * are pinned, because a predicate that only ever counts is exactly as
   * useless as one that never does.
   */
  async function seedReservationForStrandMetrics(input: {
    runStatus: string;
    lastUsefulActionAt: Date | null;
    reservedAt: Date;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const jobName = `agent-claude-strand-${runId.slice(0, 8)}`;
    const issuePrefix = `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "StrandMetricsCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "StrandMetricsAgent",
      role: "engineer",
      status: "running",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 5, concurrencyEnabled: true } },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: input.runStatus,
      startedAt: input.reservedAt,
      lastUsefulActionAt: input.lastUsefulActionAt,
      contextSnapshot: {},
      createdAt: input.reservedAt,
    });
    await db.insert(externalRuntimeReservations).values({
      id: randomUUID(),
      companyId,
      agentId,
      runId,
      slotId: 0,
      state: "launched",
      expectedJobName: jobName,
      jobName,
      jobUid: `uid-${runId.slice(0, 8)}`,
      reservedAt: input.reservedAt,
      launchedAt: input.reservedAt,
      releasedAt: null,
      isolationMode: "run",
      isolationKey: `run:${runId}`,
      isolationBoundAt: input.reservedAt,
    });
    return { agentId, runId };
  }

  it("counts a terminal run's unreleased reservation as stranded (BLO-28865 AC#5)", async () => {
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const { agentId } = await seedReservationForStrandMetrics({
      runStatus: "cancelled",
      lastUsefulActionAt: threeHoursAgo,
      reservedAt: threeHoursAgo,
    });

    await refreshExternalRuntimeReservationStrandMetrics(db);

    const value = await readStrandedGaugeForAgent(agentId);
    // The run is over; the reservation outliving it is the definition of a
    // strand, regardless of how recently the run was noisy.
    expect(value).toBeGreaterThan(0);
    expect(await readStrandRefreshSuccess()).toBe(1);
  }, 120_000);

  it("counts a silent non-terminal run's reservation as stranded (BLO-28865 AC#5)", async () => {
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const { agentId } = await seedReservationForStrandMetrics({
      runStatus: "running",
      // Silent well past EXTERNAL_LIFECYCLE_HARD_STALE_MS -- the pre-fix wedge
      // shape: the run still looks alive, but nothing is coming out of it and
      // the row is holding the agent's only slot.
      lastUsefulActionAt: threeHoursAgo,
      reservedAt: threeHoursAgo,
    });

    await refreshExternalRuntimeReservationStrandMetrics(db);

    expect(await readStrandedGaugeForAgent(agentId)).toBeGreaterThan(0);
  }, 120_000);

  it("counts an interrupted run's recently active reservation as stranded (BLO-28865 AC#5)", async () => {
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const { agentId } = await seedReservationForStrandMetrics({
      runStatus: "interrupted",
      // Recent liveness is intentional: the terminal-status branch must win
      // without waiting for the silence cutoff.
      lastUsefulActionAt: new Date(Date.now() - 30 * 1000),
      reservedAt: threeHoursAgo,
    });

    await refreshExternalRuntimeReservationStrandMetrics(db);

    expect(await readStrandedGaugeForAgent(agentId)).toBeGreaterThan(0);
  }, 120_000);

  it("does NOT count a legitimately long-running, still-active run (BLO-28865 AC#5)", async () => {
    const { agentId } = await seedReservationForStrandMetrics({
      runStatus: "running",
      // Nine hours old -- longer than any threshold a naive rule over the raw
      // age gauge could pick, and the actual measured 7d maximum on healthy
      // replicas. But it emitted a useful action seconds ago, so it is
      // working, not wedged.
      reservedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
      lastUsefulActionAt: new Date(Date.now() - 30 * 1000),
    });

    await refreshExternalRuntimeReservationStrandMetrics(db);

    // This is AC#5's load-bearing half. A rule over
    // paperclip_external_runtime_reservation_oldest_age_seconds would read
    // 9 hours here and page. This gauge reads 0 -- the agent appears because
    // every known agent is published (an absent series and "nothing stuck"
    // render identically), but with no age.
    expect(await readStrandedGaugeForAgent(agentId)).toBe(0);
  }, 120_000);

  it("does NOT count a reservation that has already been released (BLO-28865 AC#5)", async () => {
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const { agentId, runId } = await seedReservationForStrandMetrics({
      runStatus: "cancelled",
      lastUsefulActionAt: threeHoursAgo,
      reservedAt: threeHoursAgo,
    });
    await releaseExternalRuntimeReservation(db, { runId, reason: "test_released" });

    await refreshExternalRuntimeReservationStrandMetrics(db);

    // The reset-then-set contract: once the slot is reclaimed the agent must
    // read an explicit 0, or the alert would stay open forever after a
    // successful recovery.
    expect(await readStrandedGaugeForAgent(agentId)).toBe(0);
  }, 120_000);

  it.each([
    ["may have landed", "this run may already have a Job (see the run log) (gateway timeout)", "k8s_job_create_failed", false],
    ["is shown absent", "Failed to create Kubernetes Job: HTTP-Code: 504 Message: Gateway Timeout", "provider_throttled_no_progress", true],
  ])("decides the new-run retry when every relaunch ends in a 504 create whose Job %s", async (_, errorMessage, finalErrorCode, retried) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Timed Out Create Co",
      issuePrefix: "TOC",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claude K8s",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {},
    });

    mockAdapterExecute.mockResolvedValue({
      exitCode: null,
      signal: null,
      timedOut: false,
      errorCode: "k8s_job_create_failed",
      errorMessage,
      resultJson: { retry_after_seconds: 1 },
    });

    await heartbeat.__test_executeRunForTesting(runId);

    const run = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]!);
    // The in-run relaunch under the same run id is unchanged.
    expect(mockAdapterExecute).toHaveBeenCalledTimes(7);
    expect(run).toMatchObject({ status: "failed", errorCode: finalErrorCode });
    expect(shouldScheduleAutomaticRunRetry(run)).toBe(retried);
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(retried ? 2 : 1);
    // The sweep reads the persisted `error` column.
    if (!retried) expect(classifyContinuationFailure(run).kind).toBe("non_retryable");
  }, 120_000);

  const jobMayExistMessage = "this run may already have a Job (see the run log)";

  it.each(
    [
      ["an assignment run", "issue_assigned", "in_progress"],
      ["a comment run", "issue_commented", "in_progress"],
      ["a review run", "execution_review_requested", "in_review"],
    ].flatMap(([kind, wakeReason, status]) => [
      { kind, wakeReason, status, job: "may exist", errorMessage: jobMayExistMessage, hasManager: true },
      { kind, wakeReason, status, job: "may exist", errorMessage: jobMayExistMessage, hasManager: false },
      { kind, wakeReason, status, job: "is shown absent", errorMessage: "Failed to create Kubernetes Job: boom", hasManager: true },
    ]),
  )("queues a follow-up run for $kind only if its Job is absent: Job $job, manager $hasManager", async ({ wakeReason, status, job, errorMessage, hasManager }) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const stageId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Failed Create Co",
      issuePrefix: "FCC",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    // Stranded-issue escalation wakes the manager, not the agent that owns the Job.
    const managerId = randomUUID();
    if (hasManager) await db.insert(agents).values({
      id: managerId,
      companyId,
      name: "Manager",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(agents).values({
      id: agentId,
      reportsTo: hasManager ? managerId : null,
      companyId,
      name: "Claude K8s",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: { issueId, wakeReason, currentStageId: stageId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Failed create",
      status,
      priority: "medium",
      assigneeAgentId: agentId,
      executionRunId: runId,
      executionState: status === "in_review"
        ? {
            status: "pending",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId },
            returnAssignee: { type: "agent", agentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          }
        : null,
    });

    mockAdapterExecute.mockResolvedValue({
      exitCode: null,
      signal: null,
      timedOut: false,
      errorCode: "k8s_job_create_failed",
      errorMessage,
    });

    await heartbeat.__test_executeRunForTesting(runId);

    const followUps = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)))
      .filter((run) => run.id !== runId);
    if (job !== "may exist") {
      expect(followUps.length).toBeGreaterThan(0);
      return;
    }
    expect(followUps).toEqual([]);
    // A comment wake needs no follow-up, so only the other two reach escalation.
    if (wakeReason === "issue_commented") return;
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.status).toBe("blocked");
    expect(issue.assigneeAgentId).toBe(hasManager ? managerId : agentId);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments.map((comment) => comment.body).join("\n")).toContain("Check the Job before resuming");
  }, 120_000);

  it("delivers a wake that waited behind a run whose Job may exist (BLO-68311)", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const wakeId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Waiting Wake Co",
      issuePrefix: "WWC",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claude K8s",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Failed create",
      status: "in_review",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: { issueId },
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "automation",
      reason: "issue_execution_deferred",
      status: "deferred_issue_execution",
      payload: { issueId },
    });
    mockAdapterExecute
      .mockResolvedValueOnce({ ...refused, errorCode: "k8s_job_create_failed", errorMessage: jobMayExistMessage })
      .mockResolvedValue({ exitCode: 0, signal: null, timedOut: false, resultJson: { subtype: "success" }, summary: "ok" });

    await heartbeat.__test_executeRunForTesting(runId);

    // No automatic retry, but a waiting wake is new input: posted a second later it would start a run too.
    const wake = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId)).then((rows) => rows[0]!);
    expect(wake.status).not.toBe("deferred_issue_execution");
    const others = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)))
      .filter((run) => run.id !== runId);
    expect(others.map((run) => run.wakeupRequestId)).toEqual([wakeId]);
  }, 120_000);

  it.each([
    ["an action that already posted its comment", "idle"],
    ["an unchanged ownerless action", "paused"],
    ["an action that already announced this owner", "idle", { handBack: true }],
    ["an exhausted successful-run handoff", "idle", { handoff: true }],
    ["an action whose run also failed workspace validation", "idle", {
      resultJson: { workspaceValidation: { reason: "cwd_not_git_checkout" } },
      repair: "repair the workspace link",
    }],
    ["an action whose run also missed a binding", "idle", {
      resultJson: { configurationIncomplete: { reason: "secret_binding_missing" } },
      repair: "bind them",
    }],
  ] as {
    0: string;
    1: string;
    2?: { handBack?: boolean; handoff?: boolean; resultJson?: Record<string, unknown>; repair?: string };
  }[])("warns about the Job when a failed create re-escalates %s", async (_, ownerStatus, opts = {}) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const managerId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Re-escalated Create Co",
      issuePrefix: "REC",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    // A paused agent cannot own recovery, so the first escalation is ownerless.
    await db.insert(agents).values(
      [[managerId, "cto", null], [agentId, "engineer", managerId]].map(([id, role, reportsTo]) => ({
        id: id!,
        reportsTo,
        companyId,
        name: role!,
        role: role!,
        status: ownerStatus,
        adapterType: "claude_k8s",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })),
    );
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Failed create",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    // A delivered wake keeps its attempt, so the second escalation is attempt 2.
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn().mockResolvedValue({ id: randomUUID() }) });
    const escalate = async (errorCode: string, error: string) => {
      const [latestRun] = await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        errorCode,
        error,
        resultJson: opts.resultJson,
        contextSnapshot: { issueId },
      }).returning();
      const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
      const previousStatus = issue.status === "todo" ? "todo" : "in_progress";
      await recovery.escalateStrandedAssignedIssue({
        issue,
        previousStatus,
        latestRun: latestRun!,
        ...(opts.handoff
          ? {
              recoveryCause: "successful_run_missing_state" as const,
              successfulRunHandoffEvidence: {
                sourceRunId: randomUUID(),
                correctiveRunId: latestRun!.id,
                missingDisposition: "clear_next_step",
                handoffAttempt: 1,
                maxHandoffAttempts: 1,
              },
            }
          : {}),
      });
      return latestRun!.id;
    };

    // The manager owns recovery from the first escalation, so the second one reassigns nothing.
    await escalate("claude_auth_required", "boom");
    // Handing the issue back makes the next escalation announce the same owner again.
    if (opts.handBack) {
      await db.update(issues).set({ status: "in_progress", assigneeAgentId: agentId }).where(eq(issues.id, issueId));
    }
    const runId = await escalate("k8s_job_create_failed", jobMayExistMessage);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.status).toBe("blocked");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    const warnings = comments.filter((comment) => comment.body.includes(runId));
    expect(warnings).toHaveLength(1);
    if (opts.repair) expect(warnings[0]!.body).toContain(opts.repair);
  }, 120_000);

  it.each(["active", "paused", "only the holder active"])("keeps later escalations off the agent holding the Job until it is handed the issue back: agents %s", async (agentStatus) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const managerId = randomUUID();
    const ceoId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Held Job Co",
      issuePrefix: "HJC",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values(
      [[managerId, "cto", null], [agentId, "engineer", managerId], [ceoId, "ceo", null]].map(([id, role, reportsTo]) => ({
        id: id!,
        reportsTo,
        companyId,
        name: role!,
        role: role!,
        status: agentStatus === "only the holder active" ? (id === agentId ? "active" : "paused") : agentStatus,
        adapterType: "claude_k8s",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })),
    );
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Held Job",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn().mockResolvedValue({ id: randomUUID() }) });
    const readIssue = () => db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    const escalate = async (runAgentId: string, errorCode: string, error: string) => {
      const [latestRun] = await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: runAgentId,
        invocationSource: "assignment",
        status: "failed",
        errorCode,
        error,
        contextSnapshot: { issueId },
      }).returning();
      await recovery.escalateStrandedAssignedIssue({
        issue: await readIssue(),
        previousStatus: "in_progress",
        latestRun: latestRun!,
      });
    };

    // A create that may have landed is remembered even when a later run, not it, is what escalates.
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "failed",
      errorCode: "k8s_job_create_failed",
      error: jobMayExistMessage,
      contextSnapshot: { issueId },
    });
    await escalate(agentId, "process_lost", "boom");
    if (agentStatus === "only the holder active") {
      // No one else can own it, and a quota retry of the holder would delete its Job: a person decides.
      await escalate(agentId, "provider_quota", "quota");
      expect(await readIssue()).toMatchObject({ status: "blocked", assigneeAgentId: agentId });
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.status, "scheduled_retry"))).toEqual([]);
      const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
      expect(action).toMatchObject({ ownerType: "board", returnOwnerAgentId: null, wakePolicy: { type: "board_escalation" }, monitorPolicy: null });
      expect(action!.nextAction).not.toContain("Wait for provider quota");
      return;
    }
    if (agentStatus === "paused") {
      // No one can own recovery, so the row stays on the holder and must not become dispatchable.
      await escalate(managerId, "process_lost", "boom");
      expect(await readIssue()).toMatchObject({ status: "blocked", assigneeAgentId: agentId });
      return;
    }
    expect((await readIssue()).assigneeAgentId).toBe(managerId);
    // A quota failure by the holder itself must not retry the holder either.
    await escalate(agentId, "provider_quota", "quota");
    expect((await readIssue()).assigneeAgentId).not.toBe(agentId);
    // An action from before this list existed has none: the runs are read again instead of forgetting the holder.
    await db.update(issueRecoveryActions).set({ evidence: {} }).where(eq(issueRecoveryActions.sourceIssueId, issueId));
    // The takeover owner's own run is then lost, which would normally route back to the return owner.
    await escalate(managerId, "process_lost", "boom");
    await escalate(managerId, "process_lost", "boom again");
    expect((await readIssue()).assigneeAgentId).toBe(managerId);

    // Someone who checked the Job hands the issue back, so recovery may wake that agent again.
    await db.update(issues).set({ assigneeAgentId: agentId }).where(eq(issues.id, issueId));
    await escalate(agentId, "process_lost", "boom");
    expect((await readIssue()).assigneeAgentId).toBe(agentId);
    // The emptied list is remembered too: the old create does not come back.
    await escalate(agentId, "process_lost", "boom again");
    expect((await readIssue()).assigneeAgentId).toBe(agentId);

    // A second ambiguous create, by the takeover owner, must not erase the first agent's marker.
    await escalate(agentId, "k8s_job_create_failed", jobMayExistMessage);
    await escalate(managerId, "k8s_job_create_failed", jobMayExistMessage);
    await escalate(ceoId, "process_lost", "boom");
    expect((await readIssue()).assigneeAgentId).toBe(ceoId);
    // No caller here passes a comment, so each posted text starts with the default sentence.
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments.map((comment) => comment.body).join("\n")).not.toContain("undefined");
  }, 120_000);
});
