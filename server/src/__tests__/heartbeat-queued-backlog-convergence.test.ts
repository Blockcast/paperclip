/**
 * BLO-20396: a large queued backlog must converge deterministically.
 *
 * Before this fix, invalid queued rows (target issue already terminal,
 * duplicates of an issue already in flight) were pruned only *lazily* — a row
 * was cleaned up when the priority walk happened to reach it. Under backlog the
 * walk stopped as soon as the available slots were filled, so invalid rows
 * accumulated indefinitely: production showed 21 rows targeting `done`/
 * `cancelled` issues sitting queued for a single agent, the oldest for 20h.
 *
 * This fixture builds a backlog of 100+ mixed rows and asserts one dispatch
 * pass removes every invalid row, starts the valid work, and bounds the scan.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, ne } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cleanupHeartbeatTestState } from "./helpers/cleanup-heartbeat-test-state.js";
import {
  heartbeatService,
  STARVATION_ABSOLUTE_ESCALATION_MS,
  STARVATION_FULL_ESCALATION_MS,
} from "../services/heartbeat.js";
import { recoveryService } from "../services/recovery/service.js";
import { runningProcesses } from "../adapters/index.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null as string | null,
    timedOut: false,
    errorMessage: null as string | null,
    resultJson: { exitCode: 0 },
    provider: "test",
    model: "test-model",
  })),
);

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

vi.mock("../services/k8s-job-liveness.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/k8s-job-liveness.ts")>();
  return {
    ...actual,
    listLiveAgentJobRunIds: vi.fn(async () => null),
    listAgentJobRunStatuses: vi.fn(async () => null),
    listManagedAgentJobs: vi.fn(async () => null),
    readAgentJobRunStatusByName: vi.fn(async () => null),
    deleteAgentJobsForRun: vi.fn(async () => 1),
    deleteAgentJobExact: vi.fn(async () => "deleted" as const),
    hasActiveJobForAgent: vi.fn(async () => false),
  };
});

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => ({ track: vi.fn() }),
}));

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return { ...actual, trackAgentFirstHeartbeat: vi.fn() };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping queued-backlog convergence tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("queued backlog convergence (BLO-20396)", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  const allowPenstockGate = {
    checkAdapter: async () => ({ allow: true as const }),
    _resetForTesting: () => {},
  };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-queued-backlog-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db, { penstockAvailabilityGate: allowPenstockGate });
  });

  afterEach(async () => {
    vi.clearAllMocks();
    runningProcesses.clear();
    await cleanupHeartbeatTestState(db, heartbeat);
  }, 300_000);

  afterAll(async () => {
    runningProcesses.clear();
    await tempDb?.cleanup();
  });

  it("prunes every invalid queued row and starts valid work in one pass", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "TestCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "BacklogAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 2 } },
      permissions: {},
    });

    // Aged past the 2h STARVATION_FULL_ESCALATION_MS floor (so non-critical
    // rows rank 2, the regime these tests are about) but comfortably UNDER the
    // 6h STARVATION_ABSOLUTE_ESCALATION_MS floor added by BLO-21792, past which
    // a row of any priority outranks fresh critical work by design.
    //
    // This was `- 6 * 60 * 60 * 1000`, which placed the head of the prefix
    // exactly ON the new floor, so whether a row crossed it depended on how long
    // the multi-thousand-row insert below took.
    const baseTime = Date.now() - 3 * 60 * 60 * 1000;
    let issueNumber = 0;
    const issueRows: Array<typeof issues.$inferInsert> = [];
    const wakeRows: Array<typeof agentWakeupRequests.$inferInsert> = [];
    const runRows: Array<typeof heartbeatRuns.$inferInsert> = [];

    const addIssue = (status: string, priority = "medium") => {
      issueNumber += 1;
      const id = randomUUID();
      issueRows.push({
        id,
        companyId,
        title: `Issue ${issueNumber} (${status})`,
        status,
        priority,
        assigneeAgentId: agentId,
        issueNumber,
        identifier: `${issuePrefix}-${issueNumber}`,
        ...(status === "in_progress" ? { startedAt: new Date() } : {}),
      });
      return id;
    };

    const addQueuedRun = (issueId: string | null, ageMs: number) => {
      const runId = randomUUID();
      const wakeId = randomUUID();
      const at = new Date(baseTime + ageMs);
      wakeRows.push({
        id: wakeId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: issueId ? { issueId } : {},
        status: "queued",
        runId,
        requestedAt: at,
        updatedAt: at,
      });
      runRows.push({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: wakeId,
        contextSnapshot: issueId
          ? { issueId, wakeReason: "issue_assigned" }
          : { wakeReason: "issue_assigned" },
        createdAt: at,
        updatedAt: at,
      });
      return runId;
    };

    // --- Invalid: 60 rows whose target issue is already terminal. These are
    // the OLDEST rows, i.e. exactly the ones that would be walked first, and
    // under the old lazy prune they would eat the whole pass.
    const terminalRunIds: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      const issueId = addIssue(i % 2 === 0 ? "done" : "cancelled");
      terminalRunIds.push(addQueuedRun(issueId, i * 1000));
    }

    // --- Invalid: 30 duplicate rows for a single issue. At most one may be
    // claimed; the rest must be cancelled as duplicate dispatches.
    const duplicateIssueId = addIssue("in_progress", "high");
    const duplicateRunIds: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      duplicateRunIds.push(addQueuedRun(duplicateIssueId, 100_000 + i * 1000));
    }

    // --- Exempt: a terminal-issue row carrying a wake comment id. The
    // claim-time gate deliberately does NOT treat these as stale, so the eager
    // prune must not cancel them either.
    const exemptIssueId = addIssue("done");
    const exemptRunId = randomUUID();
    const exemptWakeId = randomUUID();
    const exemptAt = new Date(baseTime + 150_000);
    wakeRows.push({
      id: exemptWakeId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_comment_mentioned",
      payload: { issueId: exemptIssueId },
      status: "queued",
      runId: exemptRunId,
      requestedAt: exemptAt,
      updatedAt: exemptAt,
    });
    runRows.push({
      id: exemptRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: exemptWakeId,
      contextSnapshot: {
        issueId: exemptIssueId,
        wakeReason: "issue_comment_mentioned",
        commentId: randomUUID(),
      },
      createdAt: exemptAt,
      updatedAt: exemptAt,
    });

    // --- Valid: 12 distinct live issues that should be eligible to run.
    const validRunIds: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const issueId = addIssue("todo", "high");
      validRunIds.push(addQueuedRun(issueId, 200_000 + i * 1000));
    }

    const totalQueued = terminalRunIds.length + duplicateRunIds.length + validRunIds.length;
    expect(totalQueued).toBeGreaterThanOrEqual(100);

    await db.insert(issues).values(issueRows);
    await db.insert(agentWakeupRequests).values(wakeRows);
    await db.insert(heartbeatRuns).values(runRows);

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainInFlightExecutions(30_000);

    // Every terminal-issue row is cancelled with the dedicated code, in ONE pass.
    const terminalAfter = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(inArray(heartbeatRuns.id, terminalRunIds));
    expect(terminalAfter).toHaveLength(60);
    for (const row of terminalAfter) {
      expect(row.status).toBe("cancelled");
      // Reuses the established claim-time gate rather than a parallel rule, so
      // both `done` and `cancelled` report issue_terminal_status — and the
      // gate's exemptions (resumeIntent / wakeCommentId) still apply.
      expect(row.errorCode).toBe("issue_terminal_status");
    }

    // No row targeting a terminal issue is left queued.
    const stillQueuedTerminal = terminalAfter.filter((row) => row.status === "queued");
    expect(stillQueuedTerminal).toHaveLength(0);

    // The duplicate fan-out collapses: at most one of the 30 ever ran.
    const duplicatesAfter = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(inArray(heartbeatRuns.id, duplicateRunIds));
    const duplicatesStillQueued = duplicatesAfter.filter((row) => row.status === "queued");
    expect(duplicatesStillQueued.length).toBeLessThanOrEqual(1);

    // Valid work actually started rather than starving behind the invalid rows.
    const validAfter = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(inArray(heartbeatRuns.id, validRunIds));
    const validStarted = validAfter.filter((row) => row.status !== "queued");
    expect(validStarted.length).toBeGreaterThan(0);

    // The exempt row was NOT cancelled by the eager prune: the claim-time gate
    // spares terminal-issue wakes that carry a comment id, and making the gate
    // eager must not change that.
    const [exemptAfter] = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, exemptRunId));
    expect(exemptAfter.errorCode).not.toBe("issue_terminal_status");
  }, 120_000);

  it("reaches runnable work sitting behind a full batch of unclaimable rows", async () => {
    // BLO-20396 (review follow-up). Bounding the scan to a fixed prefix traded
    // one liveness bug for another: if the oldest QUEUED_RUN_DISPATCH_SCAN_LIMIT
    // rows are all unclaimable, every pass ranks the same dead prefix and claims
    // nothing — and because nothing started, nothing will complete to trigger
    // another pass. Runnable work behind the prefix starves forever.
    //
    // Dependency-blocked rows are the sharpest form: unlike terminal-issue rows
    // they are perfectly valid and must NOT be cancelled, so they cannot be
    // pruned out of the way. The dispatcher has to page past them.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "PagingCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "PagingAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 2 } },
      permissions: {},
    });

    // Aged past the 2h STARVATION_FULL_ESCALATION_MS floor (so non-critical
    // rows rank 2, the regime these tests are about) but comfortably UNDER the
    // 6h STARVATION_ABSOLUTE_ESCALATION_MS floor added by BLO-21792, past which
    // a row of any priority outranks fresh critical work by design.
    //
    // This was `- 6 * 60 * 60 * 1000`, which placed the head of the prefix
    // exactly ON the new floor, so whether a row crossed it depended on how long
    // the multi-thousand-row insert below took.
    const baseTime = Date.now() - 3 * 60 * 60 * 1000;
    let issueNumber = 0;
    const issueRows: Array<typeof issues.$inferInsert> = [];
    const wakeRows: Array<typeof agentWakeupRequests.$inferInsert> = [];
    const runRows: Array<typeof heartbeatRuns.$inferInsert> = [];

    const addIssue = (status: string, priority = "medium") => {
      issueNumber += 1;
      const id = randomUUID();
      issueRows.push({
        id,
        companyId,
        title: `Issue ${issueNumber} (${status})`,
        status,
        priority,
        assigneeAgentId: agentId,
        issueNumber,
        identifier: `${issuePrefix}-${issueNumber}`,
      });
      return id;
    };

    const addQueuedRun = (issueId: string, ageMs: number) => {
      const runId = randomUUID();
      const wakeId = randomUUID();
      const at = new Date(baseTime + ageMs);
      wakeRows.push({
        id: wakeId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId },
        status: "queued",
        runId,
        requestedAt: at,
        updatedAt: at,
      });
      runRows.push({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: wakeId,
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
        createdAt: at,
        updatedAt: at,
      });
      return runId;
    };

    // One never-done blocker holds every dependent issue below unresolved.
    const blockerIssueId = addIssue("in_progress", "high");

    // --- 210 dependency-blocked rows, older than everything else and more than
    // one full scan batch. These are the sharpest form of an unclaimable
    // prefix: they are perfectly valid work that simply cannot run yet
    // (claimQueuedRun re-checks readiness and refuses them), so — unlike
    // terminal-issue rows — there is nothing to prune and no cleanup pass will
    // ever clear them out of the way. Under a single fixed-size prefix the
    // dispatcher ranks these same 200 rows every pass, claims nothing, and so
    // never completes a run that would trigger another pass. Only paging gets
    // past them.
    const relationRows: Array<typeof issueRelations.$inferInsert> = [];
    const blockedRunIds: string[] = [];
    for (let i = 0; i < 210; i += 1) {
      const dependentIssueId = addIssue("todo", "critical");
      relationRows.push({
        companyId,
        issueId: blockerIssueId,
        relatedIssueId: dependentIssueId,
        type: "blocks",
      });
      blockedRunIds.push(addQueuedRun(dependentIssueId, i * 1000));
    }
    expect(blockedRunIds.length).toBeGreaterThan(200);

    // --- The one runnable row, newest of all: unreachable under a single
    // fixed-size prefix, and the whole point of paging.
    const runnableIssueId = addIssue("todo", "high");
    const runnableRunId = addQueuedRun(runnableIssueId, 500_000);

    await db.insert(issues).values(issueRows);
    await db.insert(issueRelations).values(relationRows);
    await db.insert(agentWakeupRequests).values(wakeRows);
    await db.insert(heartbeatRuns).values(runRows);

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainInFlightExecutions(30_000);

    // The runnable row was reached and started.
    const [runnableAfter] = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runnableRunId));
    expect(runnableAfter.status).not.toBe("queued");

    // Blocked rows are resolved rather than left to rot: the claim gate
    // cancels them with `issue_dependencies_blocked`, which is what releases
    // each issue's execution lock and marks its wakeup skipped. Paperclip
    // re-wakes the assignee when the blockers resolve (see #419).
    const blockedAfter = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(inArray(heartbeatRuns.id, blockedRunIds));
    expect(blockedAfter).toHaveLength(210);
    expect(blockedAfter.every((row) => row.status === "cancelled")).toBe(true);
    expect(
      blockedAfter.every((row) => row.errorCode === "issue_dependencies_blocked"),
    ).toBe(true);
  }, 180_000);

  it("resumes past the hard scan ceiling to reach runnable work behind it", async () => {
    // BLO-20396 (second review follow-up). Paging fixed the fixed-prefix
    // starvation at 200 rows but reintroduced it at the hard ceiling: a pass
    // stops after QUEUED_RUN_DISPATCH_MAX_SCAN_BATCHES batches, and if every
    // one of those rows is dependency-blocked it prunes nothing, claims
    // nothing, and schedules nothing — so the next pass rescans the identical
    // prefix forever. The previous test's 210 blocked rows sit *below* the
    // production-sized ceiling and so could not catch this; this fixture puts
    // the runnable row past it.
    //
    // BLO-22418: exceeding the *production* ceiling (200 * 10 = 2,000) took
    // 2,010+ seeded rows, and draining them made this test's pass/fail track
    // wall-clock drain time (86s unloaded, up to ~468s on a loaded runner)
    // instead of the resume-past-ceiling property it asserts — a slow runner
    // failed with no code defect present. A test-local bounded instance
    // narrows scanLimit/maxScanBatches so the same ceiling-crossing property —
    // a resumed pass, not one pass scanning forever, reaches work beyond the
    // cap — is exercised with 13 rows, in milliseconds, with no change to
    // production bounds.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "CeilingCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CeilingAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 2 } },
      permissions: {},
    });

    const baseTime = Date.now() - 12 * 60 * 60 * 1000;
    let issueNumber = 0;
    const issueRows: Array<typeof issues.$inferInsert> = [];
    const wakeRows: Array<typeof agentWakeupRequests.$inferInsert> = [];
    const runRows: Array<typeof heartbeatRuns.$inferInsert> = [];

    const addIssue = (status: string, priority = "medium") => {
      issueNumber += 1;
      const id = randomUUID();
      issueRows.push({
        id,
        companyId,
        title: `Issue ${issueNumber} (${status})`,
        status,
        priority,
        assigneeAgentId: agentId,
        issueNumber,
        identifier: `${issuePrefix}-${issueNumber}`,
      });
      return id;
    };

    const addQueuedRun = (issueId: string, ageMs: number) => {
      const runId = randomUUID();
      const wakeId = randomUUID();
      const at = new Date(baseTime + ageMs);
      wakeRows.push({
        id: wakeId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId },
        status: "queued",
        runId,
        requestedAt: at,
        updatedAt: at,
      });
      runRows.push({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: wakeId,
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
        createdAt: at,
        updatedAt: at,
      });
      return runId;
    };

    const blockerIssueId = addIssue("in_progress", "high");

    // A test-local bounded instance: scanLimit(5) * maxScanBatches(2) = a
    // 10-row ceiling per pass, instead of production's 200 * 10 = 2,000. Same
    // cap arithmetic and the same startNextQueuedRunForAgent resume path
    // (queuedRunDispatchBounds is test-only injection — see heartbeat.ts),
    // exercised at a scale that runs in milliseconds instead of minutes.
    const boundedHeartbeat = heartbeatService(db, {
      penstockAvailabilityGate: allowPenstockGate,
      queuedRunDispatchBounds: { scanLimit: 5, maxScanBatches: 2 },
    });

    // 12 dependency-blocked rows: more than the 10-row ceiling, so the first
    // pass cannot reach all of them and must resume to make progress.
    const blockedRunIds: string[] = [];
    const relationRows: Array<typeof issueRelations.$inferInsert> = [];
    for (let i = 0; i < 12; i += 1) {
      const dependentIssueId = addIssue("todo", "critical");
      relationRows.push({
        companyId,
        issueId: blockerIssueId,
        relatedIssueId: dependentIssueId,
        type: "blocks",
      });
      blockedRunIds.push(addQueuedRun(dependentIssueId, i * 1000));
    }
    expect(blockedRunIds.length).toBeGreaterThan(10);

    // The one runnable row, newest of all and beyond the ceiling.
    const runnableIssueId = addIssue("todo", "high");
    const runnableRunId = addQueuedRun(runnableIssueId, 5_000_000);

    await db.insert(issues).values(issueRows);
    await db.insert(issueRelations).values(relationRows);
    await db.insert(agentWakeupRequests).values(wakeRows);
    await db.insert(heartbeatRuns).values(runRows);

    await boundedHeartbeat.resumeQueuedRuns();
    await boundedHeartbeat.drainInFlightExecutions(10_000);

    // Reached via the resumed continuation, not by one pass scanning forever.
    const [runnableAfter] = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runnableRunId));
    expect(runnableAfter.status).not.toBe("queued");

    // Blocked rows past the ceiling are resolved too, once a resumed pass
    // reaches them — not silently abandoned beyond the scan bound.
    const blockedAfter = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(inArray(heartbeatRuns.id, blockedRunIds));
    expect(blockedAfter).toHaveLength(12);
    expect(blockedAfter.every((row) => row.status === "cancelled")).toBe(true);
  }, 20_000);

  it("dispatches a newer critical run ahead of an older low-priority prefix", async () => {
    // BLO-20396 (second review follow-up). Collection walks the queue
    // oldest-first, so capping the candidate pool at the first N runnable rows
    // silently scoped priority to that prefix: a fresh `critical` row sitting
    // behind N older `low` rows was never even ranked. That contradicts the
    // dispatch formula, which deliberately ranks fresh critical (0-1) ahead of
    // aged non-critical (2). Ranking now covers the whole scanned window.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "RankCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "RankAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      // One slot: exactly one row is claimed, so the assertion is about which
      // row the ranking picked rather than about how many started.
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    // Aged past the 2h STARVATION_FULL_ESCALATION_MS floor (so non-critical
    // rows rank 2, the regime these tests are about) but comfortably UNDER the
    // 6h STARVATION_ABSOLUTE_ESCALATION_MS floor added by BLO-21792, past which
    // a row of any priority outranks fresh critical work by design.
    //
    // This was `- 6 * 60 * 60 * 1000`, which placed the head of the prefix
    // exactly ON the new floor, so whether a row crossed it depended on how long
    // the multi-thousand-row insert below took.
    const baseTime = Date.now() - 3 * 60 * 60 * 1000;
    let issueNumber = 0;
    const issueRows: Array<typeof issues.$inferInsert> = [];
    const wakeRows: Array<typeof agentWakeupRequests.$inferInsert> = [];
    const runRows: Array<typeof heartbeatRuns.$inferInsert> = [];

    const addIssue = (status: string, priority: string) => {
      issueNumber += 1;
      const id = randomUUID();
      issueRows.push({
        id,
        companyId,
        title: `Issue ${issueNumber} (${priority})`,
        status,
        priority,
        assigneeAgentId: agentId,
        issueNumber,
        identifier: `${issuePrefix}-${issueNumber}`,
      });
      return id;
    };

    const addQueuedRun = (issueId: string, ageMs: number) => {
      const runId = randomUUID();
      const wakeId = randomUUID();
      const at = new Date(baseTime + ageMs);
      wakeRows.push({
        id: wakeId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId },
        status: "queued",
        runId,
        requestedAt: at,
        updatedAt: at,
      });
      runRows.push({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: wakeId,
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
        createdAt: at,
        updatedAt: at,
      });
      return runId;
    };

    // 2,010 older, runnable, low-priority rows — past the 200-candidate cap
    // the collection loop used to stop at, and past the 2,000-row bounded scan
    // window. Priority must not be scoped to whichever old rows the bounded
    // scan happened to see first.
    const lowPriorityRunIds: string[] = [];
    for (let i = 0; i < 2_010; i += 1) {
      lowPriorityRunIds.push(addQueuedRun(addIssue("todo", "low"), i * 1000));
    }
    expect(lowPriorityRunIds.length).toBeGreaterThan(2_000);

    // The newest row, and the only critical one.
    const criticalRunId = addQueuedRun(addIssue("todo", "critical"), 500_000);

    await db.insert(issues).values(issueRows);
    await db.insert(agentWakeupRequests).values(wakeRows);
    await db.insert(heartbeatRuns).values(runRows);

    // Hold the first claimed run open so the agent's single slot stays busy.
    // Without this the assertion is toothless: every run completes instantly,
    // each completion re-dispatches, and after ~11 of them the queue is short
    // enough that the critical row falls inside the prefix and starts anyway.
    // "Eventually dispatched" was true even with the bug — the regression is
    // *when*, so the test has to pin the very first claim.
    let releaseFirstRun!: () => void;
    const firstRunGate = new Promise<void>((resolve) => {
      releaseFirstRun = resolve;
    });
    mockAdapterExecute.mockImplementationOnce(async () => {
      await firstRunGate;
      return {
        exitCode: 0,
        signal: null as string | null,
        timedOut: false,
        errorMessage: null as string | null,
        resultJson: { exitCode: 0 },
        provider: "test",
        model: "test-model",
      };
    });

    try {
      await heartbeat.resumeQueuedRuns();

      // Exactly one slot, so exactly one row may have left `queued` — and it
      // must be the critical one, not the oldest `low` row.
      const started = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.agentId, agentId), ne(heartbeatRuns.status, "queued")));
      expect(started.map((row) => row.id)).toEqual([criticalRunId]);
    } finally {
      // No drain here: it would work through the other 2,010 rows until its deadline. The cleanup
      // in afterEach cancels them first.
      releaseFirstRun();
    }
    expect(mockAdapterExecute.mock.calls.length).toBeLessThanOrEqual(1);
  }, 300_000);

  it("cancels a queued run for a terminal issue exactly once under concurrent cleanup", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "TestCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CasAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Already done",
      status: "done",
      priority: "high",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });

    const runId = randomUUID();
    const wakeId = randomUUID();
    const at = new Date(Date.now() - 60 * 60 * 1000);
    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      status: "queued",
      runId,
      requestedAt: at,
      updatedAt: at,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: wakeId,
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      createdAt: at,
      updatedAt: at,
    });

    // Fire many overlapping dispatch passes at the same agent. The start lock
    // must serialize them, and the CAS cancel must yield exactly one
    // transition — not one per pass.
    await Promise.all(Array.from({ length: 8 }, () => heartbeat.resumeQueuedRuns()));
    await heartbeat.drainInFlightExecutions(30_000);

    const [row] = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    expect(row.status).toBe("cancelled");
    expect(row.errorCode).toBe("issue_terminal_status");

    // Exactly one lifecycle cancellation event was recorded for this run —
    // concurrent cleanup attempts must not each emit their own.
    const events = await db
      .select({ eventType: heartbeatRunEvents.eventType, message: heartbeatRunEvents.message })
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId));
    const cancellationEvents = events.filter(
      (event) => event.eventType === "lifecycle" && (event.message ?? "").includes("terminal status"),
    );
    expect(cancellationEvents).toHaveLength(1);

    // BLO-25411: the cancellation above is an expected dispatch race, not
    // stranded work. Recovery previously read the cancelled run as a lost
    // execution path and moved the issue to `blocked` + reassigned it, undoing
    // an intentional terminal disposition. `d7c28c3a0` made the sweep treat the
    // marker as stale lifecycle evidence; this pins the terminal half of that
    // contract so the issue is never reopened, reassigned, or commented on.
    // The reopened-after-terminal-cancellation half is covered by
    // "re-dispatches an issue reopened after terminal dispatch cancellation"
    // in issue-recovery-actions.test.ts.
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const recoveryResult = await recovery.reconcileStrandedAssignedIssues();
    expect(recoveryResult.escalated).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId)))
      .toHaveLength(0);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toHaveLength(0);
    const [finalIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(finalIssue).toMatchObject({ status: "done", assigneeAgentId: agentId });
  }, 60_000);

  /**
   * Shared fixture for the two traversal regressions below.
   *
   * Both need a queue deeper than one pass may read (SCAN_LIMIT *
   * MAX_SCAN_BATCHES = 2,000 rows) whose rows are all *claimable*. The earlier
   * ceiling fixture made its deep prefix dependency-blocked, which is exactly
   * why it could not catch either bug: nothing was ever claimed, so the
   * claim-time cursor handling was never exercised.
   *
   * The head window is issue-less runs — the shape every GitHub PR-review wake
   * has, and the shape of the production backlog this ticket came from. It also
   * keeps the fixture cheap: no issue rows to seed and no dependency-readiness
   * resolution per batch.
   */
  async function seedDeepClaimableBacklog(options: {
    maxConcurrentRuns: number;
    issuelessRows: number;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "DeepCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "DeepAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: { wakeOnDemand: true, maxConcurrentRuns: options.maxConcurrentRuns },
      },
      permissions: {},
    });

    // Every row is old enough to have passed the starvation escalation floor,
    // so ranking is decided by issue priority rather than by age. That only
    // holds while every row stays BELOW the BLO-21792 absolute ceiling too:
    // past it a ready run of any class, issue-less included since BLO-44443,
    // ranks ABSOLUTE_STARVATION_DISPATCH_RANK and the queue is plain FIFO, so
    // the oldest filler row would beat the critical row these tests seed. This
    // was 12h, written before that ceiling existed. Seeding halfway between the
    // two floors keeps the whole span (issuelessRows seconds plus the
    // past-window rows) inside the priority-ranked band with hours of margin on
    // each side.
    const baseTime =
      Date.now() - (STARVATION_FULL_ESCALATION_MS + STARVATION_ABSOLUTE_ESCALATION_MS) / 2;
    let issueNumber = 0;

    const addIssueBackedRun = async (priority: string, ageMs: number) => {
      issueNumber += 1;
      const issueId = randomUUID();
      const runId = randomUUID();
      const wakeId = randomUUID();
      const at = new Date(baseTime + ageMs);
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: `Issue ${issueNumber} (${priority})`,
        status: "todo",
        priority,
        assigneeAgentId: agentId,
        issueNumber,
        identifier: `${issuePrefix}-${issueNumber}`,
      });
      await db.insert(agentWakeupRequests).values({
        id: wakeId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId },
        status: "queued",
        runId,
        requestedAt: at,
        updatedAt: at,
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: wakeId,
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
        createdAt: at,
        updatedAt: at,
      });
      return runId;
    };

    const wakeRows: Array<typeof agentWakeupRequests.$inferInsert> = [];
    const runRows: Array<typeof heartbeatRuns.$inferInsert> = [];
    for (let i = 0; i < options.issuelessRows; i += 1) {
      const runId = randomUUID();
      const wakeId = randomUUID();
      const at = new Date(baseTime + i * 1000);
      wakeRows.push({
        id: wakeId,
        companyId,
        agentId,
        source: "timer",
        triggerDetail: "system",
        reason: "heartbeat_timer",
        payload: {},
        status: "queued",
        runId,
        requestedAt: at,
        updatedAt: at,
      });
      runRows.push({
        id: runId,
        companyId,
        agentId,
        invocationSource: "timer",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: wakeId,
        contextSnapshot: { wakeReason: "heartbeat_timer" },
        createdAt: at,
        updatedAt: at,
      });
    }
    // Chunked: one statement for thousands of rows would blow past Postgres'
    // 65,535 bind-parameter limit.
    for (let i = 0; i < wakeRows.length; i += 500) {
      await db.insert(agentWakeupRequests).values(wakeRows.slice(i, i + 500));
    }
    for (let i = 0; i < runRows.length; i += 500) {
      await db.insert(heartbeatRuns).values(runRows.slice(i, i + 500));
    }

    return {
      companyId,
      agentId,
      /** Issue-less run ids, oldest first. Index is queue position. */
      issuelessRunIds: runRows.map((row) => row.id as string),
      addIssueBackedRun,
      /** Ages that sort after every issue-less row. */
      pastWindowAgeMs: (n: number) => options.issuelessRows * 1000 + n * 1000,
      /** An age that lands inside the head window, behind a boundary cursor. */
      insideWindowAgeMs: (n: number) => n * 1000 + 500,
    };
  }

  /** Hold every adapter execution open until the test releases it. */
  function gateAdapterExecutions() {
    const result = {
      exitCode: 0,
      signal: null as string | null,
      timedOut: false,
      errorMessage: null as string | null,
      resultJson: { exitCode: 0 },
      provider: "test",
      model: "test-model",
    };
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const releaseAll = () => {
      while (releases.length > 0) releases.shift()!();
    };
    mockAdapterExecute.mockImplementation(async (args: { runId: string }) => {
      started.push(args.runId);
      await new Promise<void>((resolve) => releases.push(resolve));
      return result;
    });
    return {
      started,
      releaseAll,
      /** Stop holding executions, so any straggler can finish and the suite can drain. */
      disarm: () => {
        mockAdapterExecute.mockImplementation(async () => result);
        releaseAll();
      },
      waitForStarted: async (count: number, timeoutMs = 60_000) => {
        const deadline = Date.now() + timeoutMs;
        while (started.length < count && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return started.length;
      },
    };
  }

  /** Cancel whatever is still queued so the backlog cannot keep draining. */
  async function stopBacklog(agentId: string) {
    await db
      .update(heartbeatRuns)
      .set({ status: "cancelled" })
      .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "queued")));
  }

  /**
   * Await a test barrier under a deadline. A barrier that never resolves would
   * otherwise park the test until vitest's own timeout, which reports as a bare
   * "test timed out" with no indication of which handshake never happened.
   * Naming the barrier turns that into a diagnosable failure.
   */
  // Takes `Promise<unknown>` rather than `Promise<void>` so it can also bound a
  // `Promise.all` over dispatch passes (Ally round 11). The resolved value is
  // deliberately ignored; only settlement-or-timeout matters. Rejection still
  // propagates, so bounding a settlement does not soften it into a pass.
  async function waitForBarrier(promise: Promise<unknown>, label: string, timeoutMs = 30_000) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`barrier "${label}" did not resolve within ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Bounded, non-throwing settlement for use inside `finally` (Ally round 11).
   *
   * `Promise.allSettled` over dispatch passes is unbounded: if a pass hangs, the
   * await never returns, vitest fires the outer timeout, and because JS cannot
   * unwind a pending await the drain below it never runs — which is precisely
   * the leak the teardown exists to prevent. Bounding it makes the outer budget
   * an upper bound instead of a hope.
   *
   * It must not throw: this runs on the failure path, and a throw here would
   * replace the real assertion error with a teardown error.
   */
  async function settleWithinMs(promises: Array<Promise<unknown> | undefined>, timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const live = promises.filter((p): p is Promise<unknown> => p !== undefined);
    try {
      await Promise.race([
        Promise.allSettled(live),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Best-effort teardown await bounded by wall clock. This intentionally swallows
   * both rejections and timeouts because it runs after the test has already
   * determined pass/fail and must not mask the primary assertion.
   */
  async function teardownWithinMs(promise: Promise<unknown>, timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  it("ranks a critical row globally, not just within the bounded scan window", async () => {
    // BLO-20396 (fourth review follow-up). Priority must not be scoped to the
    // SCAN_LIMIT * MAX_SCAN_BATCHES rows one pass may read. Collection walks the
    // queue oldest-first, so a `critical` row sitting behind more than that many
    // CLAIMABLE rows was never even ranked against them, and under a replenished
    // backlog it could wait indefinitely.
    const { agentId, addIssueBackedRun, pastWindowAgeMs } = await seedDeepClaimableBacklog({
      maxConcurrentRuns: 1,
      issuelessRows: 2_000,
    });
    const adapter = gateAdapterExecutions();

    for (let i = 0; i < 5; i += 1) await addIssueBackedRun("low", pastWindowAgeMs(i));
    const criticalRunId = await addIssueBackedRun("critical", pastWindowAgeMs(5));

    await heartbeat.resumeQueuedRuns();
    expect(await adapter.waitForStarted(1)).toBe(1);
    expect(adapter.started[0]).toBe(criticalRunId);

    await stopBacklog(agentId);
    adapter.disarm();
    await heartbeat.drainInFlightExecutions(60_000);
  }, 600_000);

  it("resumes forward after a claim instead of restarting the scan at the head", async () => {
    // BLO-20396 (fourth review follow-up). A claim used to clear the resume
    // cursor, so the next pass restarted at the head and re-ranked the same
    // window. The queue then drained one slot at a time from the front and
    // never advanced, which is what kept work behind a deep backlog unreachable
    // even when priority was equal.
    //
    // Every row here is issue-less and equal-ranked: no priority lane, no
    // completion-triggered issue continuation. Position is the only variable,
    // so what the second pass claims says exactly where it started scanning.
    //
    // BLO-22418: this used the production-sized window (scanLimit(200) *
    // maxScanBatches(10) = 2,000), which took 4,100+ seeded rows to get one row
    // past it. Seeding that many rows (chunked inserts) and scanning them made
    // this test's pass/fail track how fast the runner could seed+scan rather
    // than the resume-past-the-window property it asserts — on a loaded runner
    // it exhausted `waitForStarted`'s timeout before the first adapter
    // execution even started. A test-local bounded instance narrows the window
    // to scanLimit(5) * maxScanBatches(2) = 10 rows, exercising the identical
    // "cursor advances to the scan boundary, not to right after the claim"
    // property with 12 rows instead of 4,100.
    const boundedHeartbeat = heartbeatService(db, {
      penstockAvailabilityGate: allowPenstockGate,
      queuedRunDispatchBounds: { scanLimit: 5, maxScanBatches: 2 },
    });
    const windowRows = 10;
    const { agentId, issuelessRunIds } = await seedDeepClaimableBacklog({
      maxConcurrentRuns: 1,
      issuelessRows: windowRows + 2,
    });
    const adapter = gateAdapterExecutions();

    // Cleanup must run even if an assertion below throws — otherwise a gated
    // adapter execution is left holding an open promise and an undrained
    // queued run leaks into later tests in this file.
    try {
      // BLO-20885: these two waits carried a 3s bound, the only hard-coded
      // `waitForStarted` timeouts in the file — everything else takes the 60s
      // default or the `diagnosticRemainingMs` budget. That reintroduced the
      // load sensitivity BLO-22418 set out to remove: shrinking the fixture cut
      // the seed+scan cost, but a 3s deadline still asserts how fast the runner
      // is, not what the dispatcher does. Measured 1 failure in a 20-run soak
      // (`expected 1 to be 2`) on a runner where iterations had slowed from
      // ~131s to ~270s under load.
      //
      // A generous bound costs nothing: `waitForStarted` polls every 25ms and
      // returns the moment the count is reached, so the happy path is unchanged.
      // It removes only the false deadline — the properties under test are the
      // two assertions below (claim the head first, then resume PAST the scan
      // window), and a genuinely broken cursor still fails on those.
      //
      // The first pass reads the first `windowRows` rows and claims the oldest.
      await boundedHeartbeat.resumeQueuedRuns();
      expect(await adapter.waitForStarted(1)).toBe(1);
      expect(adapter.started[0]).toBe(issuelessRunIds[0]);

      // Free the slot. The next pass must continue from the scan boundary, so
      // it claims the oldest row PAST the window — not the head's second row.
      adapter.releaseAll();
      expect(await adapter.waitForStarted(2)).toBe(2);
      const claimedPosition = issuelessRunIds.indexOf(adapter.started[1]);
      expect(claimedPosition).toBeGreaterThanOrEqual(windowRows);
    } finally {
      await stopBacklog(agentId);
      adapter.disarm();
      await boundedHeartbeat.drainInFlightExecutions(10_000);
    }
  }, 20_000);

  it("reaches a critical row behind the cursor while earlier claims are still executing", async () => {
    // BLO-20396 (fourth review follow-up). The dangerous shape is a row that
    // becomes eligible BEHIND the scan cursor — a deferral or promotion
    // re-queues with its ORIGINAL createdAt — while the runs already claimed
    // are long-running, so no completion is coming to re-enter dispatch at the
    // head. It must still be reached, off the back of a slot freeing up rather
    // than off the back of a completion.
    const { agentId, addIssueBackedRun, pastWindowAgeMs, insideWindowAgeMs } =
      await seedDeepClaimableBacklog({ maxConcurrentRuns: 2, issuelessRows: 2_000 });
    const adapter = gateAdapterExecutions();

    // Fill both slots and install a resume cursor at the window boundary. The
    // claim loop stops at the slot limit, so the rest of the window is left
    // queued and untouched.
    await heartbeat.resumeQueuedRuns();
    expect(await adapter.waitForStarted(2)).toBe(2);

    // A row that becomes eligible behind the cursor, plus one ahead of it for
    // the resumed pass to claim.
    const strandedRunId = await addIssueBackedRun("critical", insideWindowAgeMs(500));
    await addIssueBackedRun("low", pastWindowAgeMs(0));

    // A top-level wake now records head-rescan demand: dispatch is mid-queue,
    // so the pass this wake folds into will not look at the head. Both slots
    // are full, so it claims nothing.
    await heartbeat.resumeQueuedRuns();
    expect(adapter.started).toHaveLength(2);

    // Free both slots WITHOUT completing the runs — they are still executing,
    // which is exactly the "claimed run is long-running" case. Silence past the
    // staleness floor drops them out of the slot gate.
    const longSilence = new Date(Date.now() - 60 * 60 * 1000);
    await db
      .update(heartbeatRuns)
      .set({ startedAt: longSilence, lastOutputAt: longSilence, lastUsefulActionAt: longSilence })
      .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "running")));

    await heartbeat.resumeQueuedRuns();

    // That pass resumed past the cursor and claimed the row it found there, and
    // the stranded row is still picked up in the same round — neither of the
    // two long-running claims will ever complete to trigger a pass for it.
    expect(await adapter.waitForStarted(4)).toBe(4);
    expect(adapter.started).toContain(strandedRunId);

    await stopBacklog(agentId);
    adapter.disarm();
    await heartbeat.drainInFlightExecutions(60_000);
  }, 600_000);

  it("honours dispatch demand that arrived before the first pass installed its cursor", async () => {
    // BLO-20396 (fifth review follow-up). `onCoalescedDemand` recorded
    // head-rescan demand only when a resume cursor ALREADY existed. The cursor
    // is installed at the very END of a pass, so every wake that folded into
    // the FIRST bounded pass was dropped on the floor. That pass then installed
    // a cursor and scheduled a resume chain which started PAST the head and ran
    // to exhaustion, so a row at the head was never revisited and sat waiting
    // for an unrelated wake — the starvation class this ticket exists to remove.
    //
    // BLO-20885 made this deterministic. The scenario needs a claimable row to
    // appear at the head AFTER the first pass installed its cursor but BEFORE
    // the chain exhausts the scan. The original fixture bought that ordering
    // with wall-clock slack — 2,400 rows whose slow cancellation was expected to
    // outlast the insert — and lost the race often enough to give two false
    // failures in one day. It is now ordered explicitly: the insert happens
    // inside `beforeQueuedDispatchPassForTest`, which is awaited INSIDE the
    // agent lock at the start of the first `resume_bounded_scan` pass. The
    // cursor provably exists by then (it is installed before that pass is
    // scheduled) and the chain provably cannot exhaust until the barrier
    // resolves, so no timing assumption is left.
    //
    // Every backlog row is dependency-blocked, which matters twice:
    //   - the claim gate cancels them, so the first pass claims nothing,
    //     installs a cursor and schedules the resume chain, and
    //   - cancelling is NOT a terminal prune, so `prunedTerminalIssueRuns`
    //     stays 0 and `scheduleFollowUpDispatchAfterPrune` never runs. That is
    //     load-bearing: a prune schedules a head-START pass, which would rescue
    //     the stranded row for an unrelated reason and mask the bug. An earlier
    //     version of this test passed against the bug for exactly that reason,
    //     so the assertions below also prove no such pass occurred.
    //
    // The head row is inserted WITHOUT a dispatch call of its own and at
    // `medium`, so neither a fresh pass nor the priority lane can reach it —
    // only a head rescan can. Nothing here may call `resumeQueuedRuns` after
    // the coalesced pair: a top-level call re-arms the marker via the entry
    // guard (a cursor exists by then) and would mask the bug entirely.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const baseTime = Date.now() - 12 * 60 * 60 * 1000;
    const blockedRowCount = 6;

    await db.insert(companies).values({
      id: companyId,
      name: "CursorDemandCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CursorDemandAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    // One never-resolving blocker holds every backlog row unclaimable.
    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Never-done blocker",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 91_000,
      identifier: `${issuePrefix}-91000`,
      startedAt: new Date(),
    });

    const backlogIssues: Array<typeof issues.$inferInsert> = [];
    const backlogRelations: Array<typeof issueRelations.$inferInsert> = [];
    const backlogWakes: Array<typeof agentWakeupRequests.$inferInsert> = [];
    const backlogRuns: Array<typeof heartbeatRuns.$inferInsert> = [];
    for (let i = 0; i < blockedRowCount; i += 1) {
      const issueId = randomUUID();
      const runId = randomUUID();
      const wakeId = randomUUID();
      // Row i sits at baseTime + i*1000, so the head row inserted at +500 lands
      // strictly between rows 0 and 1 — i.e. behind any cursor the chain holds.
      const at = new Date(baseTime + i * 1000);
      backlogIssues.push({
        id: issueId,
        companyId,
        title: `Blocked ${i}`,
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 92_000 + i,
        identifier: `${issuePrefix}-${92_000 + i}`,
      });
      backlogRelations.push({
        companyId,
        issueId: blockerIssueId,
        relatedIssueId: issueId,
        type: "blocks",
      });
      backlogWakes.push({
        id: wakeId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId },
        status: "queued",
        runId,
        requestedAt: at,
        updatedAt: at,
      });
      backlogRuns.push({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: wakeId,
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
        createdAt: at,
        updatedAt: at,
      });
    }
    await db.insert(issues).values(backlogIssues);
    await db.insert(issueRelations).values(backlogRelations);
    await db.insert(agentWakeupRequests).values(backlogWakes);
    await db.insert(heartbeatRuns).values(backlogRuns);

    // The claimable head row, inserted by the barrier below rather than by the
    // test body, so its position in the pass sequence is fixed.
    const headIssueId = randomUUID();
    const headRunId = randomUUID();
    const headWakeId = randomUUID();
    const insertHeadRow = async () => {
      const at = new Date(baseTime + 500);
      await db.insert(issues).values({
        id: headIssueId,
        companyId,
        title: "Claimable head row",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 90_000,
        identifier: `${issuePrefix}-90000`,
      });
      await db.insert(agentWakeupRequests).values({
        id: headWakeId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: headIssueId },
        status: "queued",
        runId: headRunId,
        requestedAt: at,
        updatedAt: at,
      });
      await db.insert(heartbeatRuns).values({
        id: headRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: headWakeId,
        contextSnapshot: { issueId: headIssueId, wakeReason: "issue_assigned" },
        createdAt: at,
        updatedAt: at,
      });
    };

    const adapter = gateAdapterExecutions();
    let releaseFirstPass!: () => void;
    let firstPassEntered!: () => void;
    let directCoalesced!: () => void;
    const releaseFirstPassPromise = new Promise<void>((resolve) => {
      releaseFirstPass = resolve;
    });
    const firstPassEnteredPromise = new Promise<void>((resolve) => {
      firstPassEntered = resolve;
    });
    const directCoalescedPromise = new Promise<void>((resolve) => {
      directCoalesced = resolve;
    });
    let heldFirstDirectPass = false;
    let headRowInserted = false;
    const passReasons: string[] = [];
    // scanLimit 2 / maxScanBatches 1 means one pass reads two rows, so the six
    // blocked rows guarantee at least one `resume_bounded_scan` pass between the
    // cursor being installed and the scan exhausting — the window the insert
    // needs. maxResumePasses stays above the four claim-less passes that takes.
    const boundedHeartbeat = heartbeatService(db, {
      penstockAvailabilityGate: allowPenstockGate,
      queuedRunDispatchBounds: { scanLimit: 2, maxScanBatches: 1, maxResumePasses: 10 },
      beforeQueuedDispatchPassForTest: async (event) => {
        // `resumeQueuedRuns` walks every agent with queued rows, so scope the
        // hooks to this fixture's agent rather than whatever else is resident.
        if (event.agentId !== agentId) return;
        passReasons.push(event.reason);
        if (event.reason === "direct" && !heldFirstDirectPass) {
          heldFirstDirectPass = true;
          firstPassEntered();
          await releaseFirstPassPromise;
          return;
        }
        // First resumed pass: the cursor exists and the scan cannot exhaust
        // until this returns, so the row is provably behind the cursor and
        // provably present before any head rescan reads the queue.
        if (event.reason === "resume_bounded_scan" && !headRowInserted) {
          headRowInserted = true;
          await insertHeadRow();
        }
      },
      onQueuedDispatchCoalescedDemandForTest: (event) => {
        if (event.agentId === agentId && event.reason === "direct") directCoalesced();
      },
    });

    // The second call must fold into the first pass while it is still scanning —
    // precisely the window in which no cursor exists yet.
    const firstPass = boundedHeartbeat.resumeQueuedRuns();
    let coalescedPass: Promise<unknown> | undefined;
    // Diagnostic waits share ONE deadline, and the outer budget is sized above
    // diagnostics + teardown (Ally round 10). Previously four independent 30s
    // waits (two barriers, `vi.waitFor`, `waitForStarted`) could consume 120s
    // inside a 60s outer budget. That matters more than it looks: when vitest
    // fires its own timeout, the test body is still parked on an `await`, and JS
    // cannot unwind a pending await — so the `finally` below does not get to run,
    // and a bare outer timeout resurfaces exactly the cross-test leak that
    // `try/finally` was added to prevent. Round 9's verification injected a
    // failing *assertion*, which exercises only the throw path, so it did not
    // cover this door. A shared deadline bounds the whole diagnostic phase, and
    // exhausting it raises a labelled error rather than a bare timeout.
    const diagnosticBudgetMs = 30_000;
    const diagnosticDeadline = Date.now() + diagnosticBudgetMs;
    const diagnosticRemainingMs = (label: string) => {
      const remaining = diagnosticDeadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `diagnostic budget of ${diagnosticBudgetMs}ms was exhausted before "${label}"`,
        );
      }
      return remaining;
    };
    try {
      await waitForBarrier(
        firstPassEnteredPromise,
        "first direct pass entered",
        diagnosticRemainingMs("first direct pass entered"),
      );
      coalescedPass = boundedHeartbeat.resumeQueuedRuns();
      await waitForBarrier(
        directCoalescedPromise,
        "second call coalesced into the first pass",
        diagnosticRemainingMs("second call coalesced into the first pass"),
      );
      releaseFirstPass();
      // Bounded by the same shared deadline as the barriers above (Ally round
      // 11). Left unbounded, a hung dispatch pass parks the body here until the
      // outer vitest timeout, which cannot unwind the await — so the `finally`
      // never releases or drains the private service. `waitForBarrier` still
      // propagates a genuine rejection, so this is a bound, not a softening.
      await waitForBarrier(
        Promise.all([firstPass, coalescedPass]),
        "dispatch passes settled",
        diagnosticRemainingMs("dispatch passes settled"),
      );

      // Fixture precondition, asserted before the behavioural one so a fixture
      // breakdown ("the chain never reached a resumed pass") is distinguishable
      // from the regression this test guards ("the row was inserted and starved").
      await vi.waitFor(() => expect(headRowInserted).toBe(true), {
        timeout: diagnosticRemainingMs("head row inserted"),
        interval: 25,
      });

      // The remaining shared budget against a seven-row fixture is a very wide
      // margin (the head rescan lands in well under a second), and it now sits
      // inside a budget that still leaves room for the teardown below, so a
      // regression fails on this assertion rather than as a bare test timeout.
      expect(await adapter.waitForStarted(1, diagnosticRemainingMs("head run started"))).toBe(1);
      expect(adapter.started[0]).toBe(headRunId);

      // The row must have been reached by the head rescan the coalesced demand
      // armed — not by a prune follow-up, which would be an unrelated rescue and
      // would leave the starvation bug uncovered.
      expect(passReasons).toContain("resume_head_rescan_after_coalesced_demand");
      expect(passReasons).not.toContain("pruned_invalid_rows");

      // NOT asserted here: that the rescan is specifically what *started* the row.
      // Round 10 sampled the row's status at the start of the rescan pass and
      // required "queued". That over-specifies. What this case guards is that a
      // queued row with no trigger of its own starts rather than starves; it does
      // not own which pass reaches it first. Once the bounded scan exhausts, its
      // cursor resets and an ordinary `resume_bounded_scan` can legitimately claim
      // the row — the guarded behaviour still holds and the sampled status reads
      // "running", so the assertion failed intermittently on unchanged code
      // (observed locally: 11/11 green earlier the same day, then a 5.5s
      // decision-failure). A flaky assertion in the file whose whole purpose is
      // de-flaking this suite is self-defeating, and it violates BLO-20885's own
      // "20 consecutive runs" AC. Closing the causality hole deterministically
      // needs the fixture to make the row unreachable by bounded scans by
      // construction, which is a redesign, not an assertion: BLO-21815.

      // Sanity that the fixture did what the scenario needs: the chain really did
      // walk the whole backlog, rather than stalling early for some other reason.
      const stillQueuedBlocked = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.agentId, agentId),
          eq(heartbeatRuns.status, "queued"),
          inArray(heartbeatRuns.id, backlogRuns.map((row) => row.id as string)),
        ));
      expect(stillQueuedBlocked).toHaveLength(0);
    } finally {
      // Teardown must be unconditional: this instance is not the shared one
      // `afterEach` cleans, so a failed assertion would otherwise leave its gated
      // executions and scheduled passes alive for the rest of the file.
      // Release the barrier first — a failure above can leave the first pass
      // parked on it, and everything below would then block behind it.
      releaseFirstPass();
      await stopBacklog(agentId);
      adapter.disarm();
      // This instance owns its own dispatch state and scheduled passes; stop it so
      // nothing it scheduled can bleed into a later test in this file.
      boundedHeartbeat.stopDispatch();
      // Settle the passes before draining, so one that rejected after the test had
      // already failed cannot resurface as an unhandled rejection in a later test.
      // Bounded at 30s (Ally round 11): a hung pass must not consume the outer
      // budget before the drain below runs. Non-throwing, so it cannot mask the
      // real failure that brought us into this `finally`.
      await settleWithinMs([firstPass, coalescedPass], 30_000);
      // `drainInFlightExecutions(60_000)` checks its own deadline only before
      // each allSettled loop. If the current in-flight promise never settles, the
      // method cannot observe that deadline, so bound this cleanup step outside
      // the drain as well.
      await teardownWithinMs(boundedHeartbeat.drainInFlightExecutions(60_000), 60_000);
    }
    // 180s, not 60s: the outer budget must exceed the worst-case diagnostic phase
    // (30s, shared — now including dispatch-pass settlement) PLUS the worst-case
    // teardown (30s bounded settlement + a 60s drain) = 120s, leaving 60s of
    // headroom. Every wait on the path to the drain is bounded, so vitest's
    // timeout can no longer pre-empt the `finally` and let the leak this
    // teardown contains escape. 180_000 matches the ceiling-resume case above
    // rather than inventing a new constant.
  }, 180_000);

  it("does not re-arm an internally scheduled head rescan when it coalesces", async () => {
    // BLO-20396 (sixth review follow-up). A trailing head rescan is scheduled
    // from inside the currently held agent lock. It can therefore coalesce into
    // that active section before running. That coalescence must NOT be treated
    // as new external demand, or the head pass re-arms itself forever after it
    // exhausts an empty queue.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `H${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const terminalIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "HeadRescanLoopCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "HeadRescanLoopAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: terminalIssueId,
      companyId,
      title: "Already done",
      status: "done",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });

    const now = Date.now();
    const wakeRows: Array<typeof agentWakeupRequests.$inferInsert> = [];
    const runRows: Array<typeof heartbeatRuns.$inferInsert> = [];
    for (let i = 0; i < 2; i += 1) {
      const runId = randomUUID();
      const wakeId = randomUUID();
      const at = new Date(now + i);
      wakeRows.push({
        id: wakeId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: terminalIssueId },
        status: "queued",
        runId,
        requestedAt: at,
        updatedAt: at,
      });
      runRows.push({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: wakeId,
        contextSnapshot: { issueId: terminalIssueId, wakeReason: "issue_assigned" },
        createdAt: at,
        updatedAt: at,
      });
    }
    await db.insert(agentWakeupRequests).values(wakeRows);
    await db.insert(heartbeatRuns).values(runRows);

    let releaseFirstPass!: () => void;
    let firstPassEntered!: () => void;
    let directCoalesced!: () => void;
    const releaseFirstPassPromise = new Promise<void>((resolve) => {
      releaseFirstPass = resolve;
    });
    const firstPassEnteredPromise = new Promise<void>((resolve) => {
      firstPassEntered = resolve;
    });
    const directCoalescedPromise = new Promise<void>((resolve) => {
      directCoalesced = resolve;
    });
    let heldFirstDirectPass = false;
    const passReasons: string[] = [];
    const coalescedReasons: Array<{ reason: string; suppressHeadRescanDemand: boolean }> = [];
    const boundedHeartbeat = heartbeatService(db, {
      penstockAvailabilityGate: allowPenstockGate,
      queuedRunDispatchBounds: { scanLimit: 2, maxScanBatches: 1, maxResumePasses: 4 },
      beforeQueuedDispatchPassForTest: async (event) => {
        passReasons.push(event.reason);
        if (event.reason === "direct" && !heldFirstDirectPass) {
          heldFirstDirectPass = true;
          firstPassEntered();
          await releaseFirstPassPromise;
        }
      },
      onQueuedDispatchCoalescedDemandForTest: (event) => {
        coalescedReasons.push({
          reason: event.reason,
          suppressHeadRescanDemand: event.suppressHeadRescanDemand,
        });
        if (event.reason === "direct") directCoalesced();
      },
    });

    const first = boundedHeartbeat.resumeQueuedRuns();
    await firstPassEnteredPromise;
    const second = boundedHeartbeat.resumeQueuedRuns();
    await directCoalescedPromise;
    releaseFirstPass();
    await Promise.all([first, second]);
    await boundedHeartbeat.drainInFlightExecutions(5_000);

    expect(passReasons.filter((reason) => reason === "resume_head_rescan_after_coalesced_demand"))
      .toHaveLength(1);
    expect(coalescedReasons).toContainEqual({
      reason: "resume_head_rescan_after_coalesced_demand",
      suppressHeadRescanDemand: true,
    });

    const remainingQueued = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "queued")));
    expect(remainingQueued).toHaveLength(0);
  }, 60_000);
  // BLO-20396 follow-up: a malformed persisted `contextSnapshot.issueId` must
  // CONVERGE, not merely stop being fatal.
  //
  // Complements the priority-sort suite's "skips malformed persisted issue ids
  // in UUID batch lookups", which covers the first half — screening the value
  // out of the batch lookups so the pass survives and valid work still starts.
  // This asserts the second half, which screening alone does not give you: the
  // malformed row must leave the queue. Screened out of every batch lookup, it
  // still reached the single-issue readiness call in claimQueuedRun and raised
  // 22P02 there on every pass, while staying `queued` forever — a permanent
  // poison pill against this ticket's "invalid queued rows converge to zero".
  //
  // The bounded scan feeds every non-empty `issueId` straight into a uuid
  // `IN` predicate. `issues.id` is uuid, so a value like "not-a-uuid" raises
  // PostgreSQL 22P02 (`invalid input syntax for type uuid`) as the batch is
  // resolved — BEFORE any row is pruned or claimed. The scan cursor is a pass
  // local, so the next pass restarts from the head of the queue, reads the
  // same row, and aborts again: every later queued row for that agent is
  // wedged behind one bad value, permanently.
  //
  // Both sibling lanes already defend this. Lane A casts uuid -> text (total
  // and safe) precisely so untrusted text is never parsed per row, and the
  // recovery lane UUID-screens in JS for the same reason. The main scan was
  // the one path left undefended.
  it("converges a malformed persisted issueId instead of retrying it forever", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `M${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "MalformedCo",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "MalformedAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    const baseTime = Date.now() - 60 * 60 * 1000;

    // The malformed row is the OLDEST, so the scan reaches it first and every
    // later row sits behind it.
    const badRunId = randomUUID();
    const badWakeId = randomUUID();
    const badAt = new Date(baseTime);
    // A live issue the valid row can legitimately run.
    const validIssueId = randomUUID();
    const validRunId = randomUUID();
    const validWakeId = randomUUID();
    const validAt = new Date(baseTime + 60_000);

    await db.insert(issues).values({
      id: validIssueId,
      companyId,
      title: "Runnable work behind the malformed row",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });

    await db.insert(agentWakeupRequests).values([
      {
        id: badWakeId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: "not-a-uuid" },
        status: "queued",
        runId: badRunId,
        requestedAt: badAt,
        updatedAt: badAt,
      },
      {
        id: validWakeId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: validIssueId },
        status: "queued",
        runId: validRunId,
        requestedAt: validAt,
        updatedAt: validAt,
      },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        id: badRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: badWakeId,
        contextSnapshot: { issueId: "not-a-uuid", wakeReason: "issue_assigned" },
        createdAt: badAt,
        updatedAt: badAt,
      },
      {
        id: validRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: validWakeId,
        contextSnapshot: { issueId: validIssueId, wakeReason: "issue_assigned" },
        createdAt: validAt,
        updatedAt: validAt,
      },
    ]);

    // The pass must not raise. Before the fix this rejects with 22P02.
    await expect(heartbeat.resumeQueuedRuns()).resolves.not.toThrow();
    await heartbeat.drainInFlightExecutions(30_000);

    // The valid row behind the malformed one actually started.
    const [validAfter] = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, validRunId));
    expect(validAfter?.status).not.toBe("queued");

    // The malformed row is pruned deterministically rather than retried
    // forever: an id that cannot be a uuid can never resolve to an issue.
    const [badAfter] = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, badRunId));
    expect(badAfter?.status).toBe("cancelled");
    expect(badAfter?.errorCode).toBe("invalid_context_issue_id");
  }, 60_000);
});
