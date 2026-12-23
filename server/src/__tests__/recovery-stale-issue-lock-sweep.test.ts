import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentTaskSessions,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  detachedQueuedRunRecoveries,
  externalRuntimeReservations,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issueTreeHolds,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const mockTelemetryClient = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock("../telemetry.ts", () => ({ getTelemetryClient: () => mockTelemetryClient }));

// BLO-30087: the sweeper now corroborates output-silence with pod CPU before it
// frees a `running` holder's lock. Default "unknown" reproduces the pre-change
// behaviour exactly, so every pre-existing case in this file is unaffected.
const mockProbeAgentPodActivity = vi.hoisted(() => vi.fn(async () => "unknown" as string));
vi.mock("../services/k8s-job-liveness.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/k8s-job-liveness.ts")>();
  return { ...actual, probeAgentPodActivity: mockProbeAgentPodActivity };
});

import { heartbeatService } from "../services/heartbeat.ts";
import { issueService } from "../services/issues.ts";
import { AGENT_POD_BUSY_MAX_STALE_MS } from "../services/k8s-job-liveness.ts";
import { STALE_RUNNING_ISSUE_LOCK_MS } from "../services/recovery/service.ts";
import { LOCKLESS_DEFERRED_WAKE_MIN_AGE_MS } from "../services/recovery/service.ts";
import { NON_LIVE_EXECUTION_SILENCE_MS } from "../services/productivity-review.ts";
import {
  restoreCheckoutPromotedStatus,
  restoreCheckoutPromotedStatuses,
} from "../services/issue-checkout-status.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres stale-lock sweeper tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("recovery sweepStaleIssueLocks", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-stale-lock-sweep-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(activityLog);
    await db.delete(issueTreeHolds);
    await db.delete(issues);
    await db.delete(externalRuntimeReservations);
    // Must precede heartbeatRuns: the promotion tests drive
    // promoteDueScheduledRetries, which writes heartbeat_run_events, and the FK
    // heartbeat_run_events_run_id_heartbeat_runs_id_fk otherwise blocks the
    // delete and fails whichever test happens to run next.
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentTaskSessions);
    await db.delete(agents);
    await db.delete(companies);
    // BLO-30087: back to "no positive busy evidence" so a busy-pod case cannot
    // leak into the pre-existing cases, which all assume silence == dead.
    mockProbeAgentPodActivity.mockImplementation(async () => "unknown");
    // BLO-30245: reset the CALL HISTORY too, not just the implementation.
    // Without this the count accumulates across cases, so any probe-count
    // assertion silently measures every earlier test as well and its verdict
    // depends on execution order.
    mockProbeAgentPodActivity.mockClear();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const failedRunId = randomUUID();
    const runningRunId = randomUUID();
    const queuedRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: failedRunId,
        companyId,
        agentId,
        status: "failed",
        invocationSource: "manual",
        finishedAt: new Date(),
      },
      {
        id: runningRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "manual",
        startedAt: new Date(),
      },
      {
        // BLO-18995: never-started run — queued, startedAt null.
        id: queuedRunId,
        companyId,
        agentId,
        status: "queued",
        invocationSource: "automation",
        startedAt: null,
      },
    ]);

    return { companyId, agentId, failedRunId, runningRunId, queuedRunId };
  }

  it("clears lock columns when checkoutRunId points at a terminal heartbeat run", async () => {
    const { companyId, agentId, failedRunId } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stale lock — terminal checkoutRunId",
      // Status off in_progress + checkoutRunId still set → exactly the recurrence shape.
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: failedRunId,
      executionRunId: null,
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: null, executionRunId: null, executionLockedAt: null });

    const audit = await db
      .select({ action: activityLog.action, details: activityLog.details })
      .from(activityLog)
      .where(eq(activityLog.action, "issue.stale_lock_cleared"))
      .then((rows) => rows[0]);
    expect(audit?.action).toBe("issue.stale_lock_cleared");
    expect((audit?.details as { clearedCheckoutRunId?: string } | null)?.clearedCheckoutRunId).toBe(
      failedRunId,
    );
  });

  it("does not clear locks while the referenced run is still running", async () => {
    const { companyId, agentId, runningRunId } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Live lock — must be preserved",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: runningRunId,
      executionRunId: runningRunId,
      executionLockedAt: new Date(),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: runningRunId, executionRunId: runningRunId });
  });

  it("does not clear a terminal run lock while its external runtime reservation is active", async () => {
    const { companyId, agentId, failedRunId } = await seed();
    const issueId = randomUUID();
    const now = new Date();
    await db.insert(externalRuntimeReservations).values({
      companyId,
      agentId,
      runId: failedRunId,
      slotId: 0,
      state: "release_pending",
      expectedJobName: `agent-job-${failedRunId.slice(0, 8)}`,
      jobName: `agent-job-${failedRunId.slice(0, 8)}`,
      jobUid: `uid-${failedRunId}`,
      isolationMode: "shared",
      isolationKey: `agent-shared:${agentId}`,
      isolationBoundAt: now,
      reservedAt: now,
      launchingAt: now,
      launchedAt: now,
      releaseRequestedAt: now,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Terminal run with external cleanup pending",
      status: "in_review",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: failedRunId,
      executionRunId: failedRunId,
      executionLockedAt: now,
    });

    const result = await heartbeatService(db).sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({ checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: failedRunId, executionRunId: failedRunId });
  });

  it("rechecks external runtime reservations inside the stale-lock transaction", async () => {
    const { companyId, agentId, failedRunId } = await seed();
    const issueId = randomUUID();
    const now = new Date();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Terminal run whose cleanup starts during the sweep",
      status: "in_review",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: failedRunId,
      executionRunId: failedRunId,
      executionLockedAt: now,
    });

    const heartbeat = heartbeatService(db, {
      beforeStaleIssueLockSweepClearForTest: async (issue) => {
        if (issue.id !== issueId) return;
        await db.insert(externalRuntimeReservations).values({
          companyId,
          agentId,
          runId: failedRunId,
          slotId: 0,
          state: "release_pending",
          expectedJobName: `agent-job-${failedRunId.slice(0, 8)}`,
          jobName: `agent-job-${failedRunId.slice(0, 8)}`,
          jobUid: `uid-${failedRunId}`,
          isolationMode: "shared",
          isolationKey: `agent-shared:${agentId}`,
          isolationBoundAt: now,
          reservedAt: now,
          launchingAt: now,
          launchedAt: now,
          releaseRequestedAt: now,
        });
      },
    });

    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({ checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: failedRunId, executionRunId: failedRunId });
  });

  it("does not promote an ordinary deferred wake while an external monitor owns resumption", async () => {
    const { companyId, agentId, failedRunId } = await seed();
    const issueId = randomUUID();
    const monitorNextCheckAt = new Date("2099-12-01T12:00:00.000Z");
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "External wait with a deferred comment",
      status: "in_review",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: failedRunId,
      executionRunId: failedRunId,
      executionLockedAt: new Date(),
      executionPolicy: {
        monitor: {
          nextCheckAt: monitorNextCheckAt.toISOString(),
          scheduledBy: "assignee",
          kind: "external_service",
          serviceName: "github-actions",
        },
      },
      monitorNextCheckAt,
      monitorScheduledBy: "assignee",
    });
    const deferredWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: deferredWakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_execution_deferred",
      payload: {
        issueId,
        _paperclipWakeContext: { issueId, wakeReason: "issue_comment_added" },
      },
      status: "deferred_issue_execution",
    });

    const result = await heartbeatService(db).sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    const [wake, promotedRuns] = await Promise.all([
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
          sql`${heartbeatRuns.id} <> ${failedRunId}`,
        )),
    ]);
    expect(wake?.status).toBe("cancelled");
    expect(promotedRuns).toHaveLength(0);
  });

  it("does not clear when checkoutRunId is terminal but executionRunId is still running", async () => {
    const { companyId, agentId, failedRunId, runningRunId } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Mixed lock — preserve",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: failedRunId,
      executionRunId: runningRunId,
      executionLockedAt: new Date(),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: failedRunId, executionRunId: runningRunId });
  });

  it("is idempotent — second pass finds nothing to clear", async () => {
    const { companyId, agentId, failedRunId } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Idempotency",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: failedRunId,
      executionRunId: null,
    });

    const heartbeat = heartbeatService(db);
    const first = await heartbeat.sweepStaleIssueLocks();
    const second = await heartbeat.sweepStaleIssueLocks();
    expect(first.cleared).toBe(1);
    expect(second.cleared).toBe(0);
  });

  // BLO-18995: preserve upgrade cleanup for pre-claim locks written by older
  // deployments, even though current enqueue paths no longer create them.
  it("clears an execution lock held past the timeout by a run that never started (BLO-18995)", async () => {
    const { companyId, agentId, queuedRunId } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Pre-claim lock held by a never-started run",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: queuedRunId,
      // Past STALE_PRE_CLAIM_ISSUE_LOCK_MS (6h).
      executionLockedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const row = await db
      .select({
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ executionRunId: null, executionLockedAt: null });

    // The run itself is untouched — clearing the lock must not cancel queued
    // work; claimQueuedRun re-acquires the lock if the run is later claimed.
    const run = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, queuedRunId))
      .then((rows) => rows[0]);
    expect(run?.status).toBe("queued");

    const detachment = await db
      .select({ issueId: detachedQueuedRunRecoveries.issueId, status: detachedQueuedRunRecoveries.status })
      .from(detachedQueuedRunRecoveries)
      .where(eq(detachedQueuedRunRecoveries.sourceRunId, queuedRunId))
      .then((rows) => rows[0]);
    expect(detachment).toEqual({ issueId, status: "detached" });

    const audit = await db
      .select({ details: activityLog.details })
      .from(activityLog)
      .where(eq(activityLog.action, "issue.stale_lock_cleared"))
      .then((rows) => rows[0]);
    expect((audit?.details as { reason?: string } | null)?.reason).toBe("pre_claim_lock_expired");
  });

  it("preserves a pre-claim execution lock that is still within the timeout (BLO-18995)", async () => {
    // The timeout must be a real bound, not an immediate release: a queued run
    // legitimately waits behind a backlog, and clearing its lock early would
    // let duplicate wakes queue for the same issue.
    const { companyId, agentId, queuedRunId } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Pre-claim lock still fresh",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: queuedRunId,
      executionLockedAt: new Date(Date.now() - 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.executionRunId).toBe(queuedRunId);
  });

  it("clears a parked scheduled retry whose lock is older than the timeout (BLO-21309)", async () => {
    // Replaces "preserves a future scheduled retry even when its lock is older
    // than the timeout", which asserted the BLO-21309 bug: the staleness basis
    // was the FUTURE scheduledRetryAt, so `now - basis` was negative and the
    // lock survived the entire park. A ccrotate_capacity park is set from the
    // provider's capacity-reset horizon (~4 days here), and for that whole
    // window the issue's own assignee could not set status or re-arm its
    // monitor. The lock bound must be independent of the retry horizon.
    const { companyId, agentId } = await seed();
    const retryRunId = randomUUID();
    const issueId = randomUUID();
    const scheduledRetryAt = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000);
    await db.insert(heartbeatRuns).values({
      id: retryRunId,
      companyId,
      agentId,
      status: "scheduled_retry",
      invocationSource: "automation",
      startedAt: null,
      scheduledRetryAt,
      scheduledRetryAttempt: 0,
      scheduledRetryReason: "ccrotate_capacity",
      errorCode: "rate_limit_exhausted",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Parked ccrotate_capacity retry holding the lock",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: retryRunId,
      executionLockedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    expect(result.issueIds).toContain(issueId);
    const row = await db
      .select({
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.executionRunId).toBeNull();
    expect(row?.executionLockedAt).toBeNull();

    // The park itself must survive: releasing the lock is not a cancellation,
    // and the retry re-acquires via claimQueuedRun when it is finally claimed.
    const retryRun = await db
      .select({ status: heartbeatRuns.status, scheduledRetryAt: heartbeatRuns.scheduledRetryAt })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, retryRunId))
      .then((rows) => rows[0]);
    expect(retryRun?.status).toBe("scheduled_retry");
    expect(retryRun?.scheduledRetryAt?.toISOString()).toBe(scheduledRetryAt.toISOString());
  });

  it("preserves a parked scheduled retry whose lock is still within the timeout (BLO-21309)", async () => {
    // Keeps the bound a real bound rather than an immediate release, mirroring
    // the BLO-18995 pairing for `queued`: a short rate-limit retry (flat ~90s
    // curve) must never have its lock stripped out from under it.
    const { companyId, agentId } = await seed();
    const retryRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: retryRunId,
      companyId,
      agentId,
      status: "scheduled_retry",
      invocationSource: "automation",
      startedAt: null,
      scheduledRetryAt: new Date(Date.now() + 90 * 1000),
      scheduledRetryAttempt: 0,
      scheduledRetryReason: "ccrotate_capacity",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Freshly parked retry",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: retryRunId,
      executionLockedAt: new Date(Date.now() - 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.executionRunId).toBe(retryRunId);
    expect(row?.executionLockedAt).not.toBeNull();
  });

  it("does not clear a live checkout lock just because the execution lock expired (BLO-18995)", async () => {
    // The sweeper nulls checkoutRunId and executionRunId in one UPDATE, so the
    // new pre-claim-expiry allowance must not become a blanket bypass of the
    // checkout check. An issue whose checkoutRunId points at a live run keeps
    // its checkout lock no matter how stale the execution lock is.
    const { companyId, agentId, runningRunId, queuedRunId } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Expired execution lock, live checkout lock",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      checkoutRunId: runningRunId,
      executionRunId: queuedRunId,
      executionLockedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: runningRunId, executionRunId: queuedRunId });
  });

  it("clears an expired pre-claim lock when the same queued run also holds checkout (BLO-19566)", async () => {
    // Contrast with the test directly above: there, checkoutRunId points at a
    // *different* live run and the checkout guard rightly wins. Here both
    // columns point at the SAME never-started run, which is what a normal
    // checkout produces — it stamps checkout and execution together. BLO-19941
    // opened the checkout guard for that shape but only for a `running` holder,
    // leaving the BLO-18995 pre-claim path unreachable for every
    // checkout-stamped issue. Measured on the live fleet 2026-08-01T05:32Z, the
    // only two pins in the whole fleet past the 6h bound were both in this
    // population (BLO-19999 8.6h, BLO-20042 6.8h).
    const { companyId, agentId, queuedRunId } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Pre-claim lock where one queued run holds checkout and execution",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      checkoutRunId: queuedRunId,
      executionRunId: queuedRunId,
      // Past STALE_PRE_CLAIM_ISSUE_LOCK_MS (6h).
      executionLockedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: null, executionRunId: null, executionLockedAt: null });

    // Non-destructive in the same way as every other branch: the queued run is
    // left alone and re-acquires the lock if it is ever claimed.
    const run = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, queuedRunId))
      .then((rows) => rows[0]);
    expect(run?.status).toBe("queued");

    // Attributed to the pre-claim bound, not the BLO-19941 running-silent one.
    const audit = await db
      .select({ details: activityLog.details })
      .from(activityLog)
      .where(eq(activityLog.action, "issue.stale_lock_cleared"))
      .then((rows) => rows[0]);
    const details = audit?.details as
      | { reason?: string; preClaimLockTimeoutMs?: number }
      | null;
    expect(details?.reason).toBe("pre_claim_lock_expired");
    expect(details?.preClaimLockTimeoutMs).toBe(6 * 60 * 60 * 1000);
  });

  it("preserves a fresh pre-claim lock even when the same queued run holds checkout (BLO-19566)", async () => {
    // The widened checkout allowance must stay bounded by the same 6h timeout —
    // it opens the guard for the same-run shape, it does not make that shape
    // sweepable on sight.
    const { companyId, agentId, queuedRunId } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Fresh pre-claim lock, same run holds checkout",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      checkoutRunId: queuedRunId,
      executionRunId: queuedRunId,
      // Well inside STALE_PRE_CLAIM_ISSUE_LOCK_MS (6h).
      executionLockedAt: new Date(Date.now() - 30 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: queuedRunId, executionRunId: queuedRunId });
  });

  it("does not clear a stale pre-claim lock if a claim refreshes executionLockedAt after scan", async () => {
    const { companyId, agentId, queuedRunId } = await seed();
    const issueId = randomUUID();
    const staleLockedAt = new Date(Date.now() - 7 * 60 * 60 * 1000);
    const refreshedLockedAt = new Date();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Pre-claim lock claimed during sweep",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: queuedRunId,
      executionLockedAt: staleLockedAt,
    });

    // BLO-29023: this ordering used to be timed, not stated — the sweep was
    // started inside a transaction holding the row FOR UPDATE, then a
    // `setTimeout(..., 100)` stood in for "the scan has run". The scan is a
    // plain non-locking select, so it does not block on that row lock; the test
    // passed only while the scan's SQL happened to execute inside the 100ms
    // window. On a 4-way-sharded runner against a shared Postgres it often did
    // not, the scan then read the *refreshed* timestamp, the row was never a
    // candidate, and the counter read 0 — reddening whichever innocent PR was
    // at the merge-queue head.
    //
    // Use the seam the neighbouring BLO-19848 tests use instead. It fires as the
    // first statement inside the sweep's own transaction: strictly after the
    // candidate scan, strictly before the FOR UPDATE re-read. That is the exact
    // interleaving this test wants, as a fact rather than a hope.
    const heartbeat = heartbeatService(db, {
      beforeStaleIssueLockSweepClearForTest: async (issue) => {
        if (issue.id !== issueId) return;
        await db
          .update(issues)
          .set({ executionLockedAt: refreshedLockedAt, updatedAt: refreshedLockedAt })
          .where(eq(issues.id, issueId));
      },
    });
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    // BLO-22060: a bump landing on the sweep's own 30s cadence can starve the
    // clear indefinitely, and `cleared: 0` alone reads identically to a quiet
    // pass. Count the bailout so the starvation is observable.
    expect(result.skippedByConcurrentLockChange).toBe(1);
    expect(result.skippedByConcurrentLockChangeIssueIds).toEqual([issueId]);
    const row = await db
      .select({
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.executionRunId).toBe(queuedRunId);
    expect(row?.executionLockedAt?.getTime()).toBe(refreshedLockedAt.getTime());
  });

  // Ally's review suggestion on #905 (BLO-19566). The widened same-run checkout
  // allowance decides eligibility from a snapshot read during the scan, so the
  // holder's run status can change before the compare-and-swap lands. Pin the
  // resulting contract so a future change to either side has to state its intent.
  //
  // This test originally asserted the opposite — that the CAS re-checks the three
  // lock columns but NOT the run's status, so a holder that goes live mid-sweep
  // still loses its lock. BLO-19848 (f0985fa53, #906) deliberately changed that:
  // the CAS now re-reads the holder's run row FOR UPDATE and re-evaluates
  // staleness against the *current* status. A run that has genuinely started is
  // therefore no longer eligible, and the sweep declines.
  //
  // Master's semantics win here on merit, not just precedence. The old rationale
  // argued only that clearing was *harmless* (claimQueuedRun re-acquires under
  // `or(isNull(executionRunId), eq(executionRunId, self))`), which is a case for
  // it being survivable, not for it being right. Re-validating under FOR UPDATE
  // is strictly more conservative: it avoids releasing the lock of a run that is
  // at that moment executing, which is exactly the window where a concurrent
  // claim could dispatch a second run for the same issue.
  //
  // Master moved again in 8446c1011 ("bind issue locks only for running runs"),
  // which stops the deferred-wake promotion stamping executionRunId onto a
  // freshly queued run. That is a *different* seam: it removes one producer of
  // pre-claim locks, whereas the two tests below cover the sweeper that has to
  // cope with the ones already written by older deployments. Both sides of the
  // merge therefore survive — they are not competing statements of one contract.
  it("declines to clear the lock when the holder starts after the scan (BLO-19566, BLO-19848)", async () => {
    const { companyId, agentId, queuedRunId } = await seed();
    const issueId = randomUUID();
    const staleLockedAt = new Date(Date.now() - 7 * 60 * 60 * 1000);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Same-run pre-claim holder that starts mid-sweep",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      checkoutRunId: queuedRunId,
      executionRunId: queuedRunId,
      executionLockedAt: staleLockedAt,
    });

    const heartbeat = heartbeatService(db);
    let sweepPromise: ReturnType<typeof heartbeat.sweepStaleIssueLocks> | null = null;

    // Hold the issue row so the sweep parks on the CAS after it has scanned,
    // then flip the holder queued -> running inside that window.
    await db.transaction(async (tx) => {
      await tx.execute(sql`select id from issues where id = ${issueId} for update`);
      sweepPromise = heartbeat.sweepStaleIssueLocks();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await db
        .update(heartbeatRuns)
        .set({ status: "running", startedAt: new Date() })
        .where(eq(heartbeatRuns.id, queuedRunId));
    });

    expect(sweepPromise).not.toBeNull();
    const result = await sweepPromise!;

    // The scan saw `queued` with a 7h-stale lock, but the in-transaction re-read
    // sees `running` with startedAt=now — neither pre-claim-expired nor
    // running-silent — so the lock survives the race.
    expect(result.cleared).toBe(0);
    expect(result.issueIds).toEqual([]);

    // The sweep remains non-destructive: a run that just started is never
    // cancelled or failed by lock recovery.
    const run = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, queuedRunId))
      .then((rows) => rows[0]);
    expect(run?.status).toBe("running");

    // And the live holder keeps the lock it is actively using.
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
        status: issues.status,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.checkoutRunId).toBe(queuedRunId);
    expect(row?.executionRunId).toBe(queuedRunId);
    expect(row?.executionLockedAt?.getTime()).toBe(staleLockedAt.getTime());
    expect(row?.status).toBe("in_progress");
  });

  it("leaves the deferred wake parked when the holder starts after the scan (BLO-19566, BLO-19848)", async () => {
    // Same race, but with a deferred issue wake queued behind the lock. The
    // concern is a second run being dispatched for an issue whose original
    // holder just went live. Since BLO-19848 the lock is not released at all in
    // this window, so the wake stays parked and is promoted later by
    // releaseIssueExecutionAndPromote when the live holder actually finishes —
    // which is the path that guarantees exactly one dispatch.
    const { companyId, agentId, queuedRunId } = await seed();
    const issueId = randomUUID();
    const deferredWakeId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Same-run pre-claim holder with a deferred wake behind it",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      checkoutRunId: queuedRunId,
      executionRunId: queuedRunId,
      executionLockedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });
    await db.insert(agentWakeupRequests).values({
      id: deferredWakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_execution_deferred",
      payload: {
        issueId,
        _paperclipWakeContext: {
          issueId,
          taskId: issueId,
          wakeReason: "issue_comment_followup",
        },
      },
      status: "deferred_issue_execution",
    });

    const heartbeat = heartbeatService(db);
    let sweepPromise: ReturnType<typeof heartbeat.sweepStaleIssueLocks> | null = null;

    await db.transaction(async (tx) => {
      await tx.execute(sql`select id from issues where id = ${issueId} for update`);
      sweepPromise = heartbeat.sweepStaleIssueLocks();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await db
        .update(heartbeatRuns)
        .set({ status: "running", startedAt: new Date() })
        .where(eq(heartbeatRuns.id, queuedRunId));
    });

    expect(sweepPromise).not.toBeNull();
    const result = await sweepPromise!;
    expect(result.cleared).toBe(0);

    // The started holder is untouched.
    const holder = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, queuedRunId))
      .then((rows) => rows[0]);
    expect(holder?.status).toBe("running");

    // No promotion happened, so nothing was dispatched behind the live holder.
    // This is the load-bearing assertion: the race must not fan out into a
    // second run for the same issue.
    const promoted = await db
      .select({ id: agentWakeupRequests.id, status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, deferredWakeId))
      .then((rows) => rows[0]);
    expect(promoted?.status).toBe("deferred_issue_execution");
  });

  it("promotes the oldest eligible deferred issue wake without binding its queued run", async () => {
    const { companyId, agentId, queuedRunId } = await seed();
    const issueId = randomUUID();
    const deferredWakeId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Expired holder with deferred follow-up",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      checkoutRunId: null,
      executionRunId: queuedRunId,
      executionLockedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });
    await db.insert(agentWakeupRequests).values({
      id: deferredWakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_execution_deferred",
      payload: {
        issueId,
        commentId: "comment-1",
        _paperclipWakeContext: {
          issueId,
          taskId: issueId,
          wakeReason: "issue_comment_followup",
        },
      },
      status: "deferred_issue_execution",
      requestedByActorType: "system",
      requestedByActorId: null,
      requestedAt: new Date(Date.now() - 5 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const wake = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        runId: agentWakeupRequests.runId,
        error: agentWakeupRequests.error,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, deferredWakeId))
      .then((rows) => rows[0]);
    expect(wake).toMatchObject({
      status: "queued",
      reason: "issue_execution_promoted",
      error: null,
    });
    expect(wake?.runId).toBeTruthy();
    expect(wake?.runId).not.toBe(queuedRunId);

    const promotedRun = await db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        wakeupRequestId: heartbeatRuns.wakeupRequestId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        responsibleUserId: heartbeatRuns.responsibleUserId,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, wake!.runId!))
      .then((rows) => rows[0]);
    expect(promotedRun).toMatchObject({
      id: wake?.runId,
      status: "queued",
      wakeupRequestId: deferredWakeId,
      responsibleUserId: "responsible-user",
    });
    expect(promotedRun?.contextSnapshot).toMatchObject({
      issueId,
      taskId: issueId,
      wakeReason: "issue_comment_followup",
      wakeSource: "automation",
      wakeTriggerDetail: "system",
      commentId: "comment-1",
    });

    const issue = await db
      .select({
        executionRunId: issues.executionRunId,
        executionAgentNameKey: issues.executionAgentNameKey,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(issue).toEqual({
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
    });

    const originalRun = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, queuedRunId))
      .then((rows) => rows[0]);
    expect(originalRun?.status).toBe("queued");
  });

  it("applies session reset lineage and attempt accounting during stale-lock promotion", async () => {
    const { companyId, agentId, queuedRunId } = await seed();
    const issueId = randomUUID();
    const deferredWakeId = randomUUID();
    const taskKey = randomUUID();
    await db.update(agents).set({ adapterType: "opencode_k8s" }).where(eq(agents.id, agentId));
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: { issueId, taskKey } })
      .where(eq(heartbeatRuns.id, queuedRunId));
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Expired holder with deferred session reset",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      checkoutRunId: null,
      executionRunId: queuedRunId,
      executionLockedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });
    const otherTaskKey = randomUUID();
    await db.insert(agentTaskSessions).values([
      {
        companyId,
        agentId,
        adapterType: "opencode_k8s",
        taskKey,
        sessionParamsJson: { sessionId: "poisoned-session" },
        sessionDisplayId: "poisoned-session",
      },
      {
        companyId,
        agentId,
        adapterType: "opencode_k8s",
        taskKey: otherTaskKey,
        sessionParamsJson: { sessionId: "other-task-session" },
        sessionDisplayId: "other-task-session",
      },
      {
        companyId,
        agentId,
        adapterType: "opencode_local",
        taskKey,
        sessionParamsJson: { sessionId: "other-adapter-session" },
        sessionDisplayId: "other-adapter-session",
      },
    ]);
    await db.insert(agentWakeupRequests).values({
      id: deferredWakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_execution_deferred",
      payload: {
        issueId,
        _paperclipWakeContext: {
          issueId,
          taskId: issueId,
          taskKey,
          wakeReason: "issue_zero_token_session_reset",
          retryReason: "zero_token_session_reset",
          retryOfRunId: queuedRunId,
          scheduledRetryAttempt: 2,
        },
      },
      status: "deferred_issue_execution",
      requestedAt: new Date(Date.now() - 5 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    const remainingSessions = await db
      .select({ adapterType: agentTaskSessions.adapterType, taskKey: agentTaskSessions.taskKey })
      .from(agentTaskSessions)
      .where(eq(agentTaskSessions.agentId, agentId));
    expect(remainingSessions).toEqual(
      expect.arrayContaining([
        { adapterType: "opencode_k8s", taskKey: otherTaskKey },
        { adapterType: "opencode_local", taskKey },
      ]),
    );
    expect(remainingSessions).toHaveLength(2);
    const promotedRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.wakeupRequestId, deferredWakeId))
      .then((rows) => rows[0] ?? null);
    expect(promotedRun).toMatchObject({
      retryOfRunId: queuedRunId,
      scheduledRetryAttempt: 2,
    });
    expect(promotedRun?.contextSnapshot).toMatchObject({
      retryReason: "zero_token_session_reset",
      taskKey,
    });
  });

  it("cancels stale-lock session reset promotion when newer issue execution supersedes its lineage", async () => {
    const { companyId, agentId, queuedRunId } = await seed();
    const issueId = randomUUID();
    const deferredWakeId = randomUUID();
    const taskKey = randomUUID();
    await db.update(agents).set({ adapterType: "opencode_k8s" }).where(eq(agents.id, agentId));
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: { issueId, taskKey } })
      .where(eq(heartbeatRuns.id, queuedRunId));
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Expired holder with superseded session reset",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      executionRunId: queuedRunId,
      executionLockedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "opencode_k8s",
      taskKey,
      sessionParamsJson: { sessionId: "still-current-session" },
      sessionDisplayId: "still-current-session",
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "automation",
      status: "failed",
      contextSnapshot: { issueId, taskKey },
      createdAt: new Date(Date.now() + 1_000),
      updatedAt: new Date(Date.now() + 1_000),
      finishedAt: new Date(Date.now() + 1_000),
    });
    await db.insert(agentWakeupRequests).values({
      id: deferredWakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_execution_deferred",
      payload: {
        issueId,
        _paperclipWakeContext: {
          issueId,
          taskId: issueId,
          taskKey,
          retryReason: "zero_token_session_reset",
          retryOfRunId: queuedRunId,
          scheduledRetryAttempt: 1,
        },
      },
      status: "deferred_issue_execution",
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    const wake = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, deferredWakeId))
      .then((rows) => rows[0] ?? null);
    expect(wake).toMatchObject({
      status: "cancelled",
      runId: null,
      error: "Deferred session reset was superseded by newer issue execution",
    });
    await expect(
      db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId)),
    ).resolves.toHaveLength(1);
    const promotedRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.wakeupRequestId, deferredWakeId));
    expect(promotedRuns).toHaveLength(0);
  });

  it("promotes a deferred issue-scoped wake for a non-assignee without taking the issue lock", async () => {
    const { companyId, agentId, queuedRunId } = await seed();
    const mentionedAgentId = randomUUID();
    const issueId = randomUUID();
    const deferredWakeId = randomUUID();
    await db.insert(agents).values({
      id: mentionedAgentId,
      companyId,
      name: "Mentioned Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Expired holder with cross-agent mention",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      checkoutRunId: null,
      executionRunId: queuedRunId,
      executionLockedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });
    await db.insert(agentWakeupRequests).values({
      id: deferredWakeId,
      companyId,
      agentId: mentionedAgentId,
      source: "comment",
      triggerDetail: "issue_comment_mentioned",
      reason: "issue_execution_deferred",
      payload: {
        issueId,
        commentId: "comment-mention",
        _paperclipWakeContext: {
          issueId,
          taskId: issueId,
          wakeReason: "issue_comment_mentioned",
        },
      },
      status: "deferred_issue_execution",
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      requestedAt: new Date(Date.now() - 5 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    const wake = await db
      .select({
        status: agentWakeupRequests.status,
        runId: agentWakeupRequests.runId,
        error: agentWakeupRequests.error,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, deferredWakeId))
      .then((rows) => rows[0]);
    expect(wake).toMatchObject({
      status: "queued",
      error: null,
    });
    expect(wake?.runId).toBeTruthy();

    const promotedRun = await db
      .select({
        agentId: heartbeatRuns.agentId,
        wakeupRequestId: heartbeatRuns.wakeupRequestId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, wake!.runId!))
      .then((rows) => rows[0]);
    expect(promotedRun).toMatchObject({
      agentId: mentionedAgentId,
      wakeupRequestId: deferredWakeId,
    });
    expect(promotedRun?.contextSnapshot).toMatchObject({
      issueId,
      taskId: issueId,
      wakeReason: "issue_comment_mentioned",
      commentId: "comment-mention",
    });

    const issue = await db
      .select({
        executionRunId: issues.executionRunId,
        executionAgentNameKey: issues.executionAgentNameKey,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(issue).toEqual({
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
    });
  });

  it("fails non-invokable deferred wakes and promotes the next eligible wake", async () => {
    const { companyId, agentId, queuedRunId } = await seed();
    const pausedAgentId = randomUUID();
    const issueId = randomUUID();
    const pausedWakeId = randomUUID();
    const activeWakeId = randomUUID();
    await db.insert(agents).values({
      id: pausedAgentId,
      companyId,
      name: "Paused Coder",
      role: "engineer",
      status: "paused",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Expired holder with mixed deferred wakes",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: queuedRunId,
      executionLockedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });
    await db.insert(agentWakeupRequests).values([
      {
        id: pausedWakeId,
        companyId,
        agentId: pausedAgentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_execution_deferred",
        payload: { issueId, _paperclipWakeContext: { issueId, taskId: issueId } },
        status: "deferred_issue_execution",
        requestedAt: new Date(Date.now() - 10 * 60 * 1000),
      },
      {
        id: activeWakeId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_execution_deferred",
        payload: { issueId, _paperclipWakeContext: { issueId, taskId: issueId } },
        status: "deferred_issue_execution",
        requestedAt: new Date(Date.now() - 5 * 60 * 1000),
      },
    ]);

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    const wakes = await db
      .select({
        id: agentWakeupRequests.id,
        status: agentWakeupRequests.status,
        runId: agentWakeupRequests.runId,
        error: agentWakeupRequests.error,
      })
      .from(agentWakeupRequests)
      .where(sql`${agentWakeupRequests.id} in (${pausedWakeId}, ${activeWakeId})`);
    const byId = new Map(wakes.map((wake) => [wake.id, wake]));
    expect(byId.get(pausedWakeId)).toMatchObject({
      status: "failed",
      runId: null,
      error: "Deferred wake could not be promoted: agent is not invokable",
    });
    expect(byId.get(activeWakeId)?.status).toBe("queued");
    expect(byId.get(activeWakeId)?.runId).toBeTruthy();
  });

  it("cancels deferred wake promotion when a subtree pause hold is active", async () => {
    const { companyId, agentId, queuedRunId } = await seed();
    const issueId = randomUUID();
    const deferredWakeId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Expired holder under pause hold",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: queuedRunId,
      executionLockedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });
    await db.insert(issueTreeHolds).values({
      companyId,
      rootIssueId: issueId,
      mode: "pause",
      status: "active",
      reason: "manual pause",
      releasePolicy: { strategy: "manual" },
      createdByActorType: "user",
      createdByUserId: "board-user",
    });
    await db.insert(agentWakeupRequests).values({
      id: deferredWakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_execution_deferred",
      payload: { issueId, _paperclipWakeContext: { issueId, taskId: issueId } },
      status: "deferred_issue_execution",
      requestedByActorType: "system",
      requestedByActorId: null,
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    const wake = await db
      .select({
        status: agentWakeupRequests.status,
        runId: agentWakeupRequests.runId,
        error: agentWakeupRequests.error,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, deferredWakeId))
      .then((rows) => rows[0]);
    expect(wake).toMatchObject({
      status: "cancelled",
      runId: null,
      error: "Deferred wake suppressed by active subtree pause hold",
    });

    const issue = await db
      .select({
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(issue).toEqual({ executionRunId: null, executionLockedAt: null });
  });

  // BLO-19941: `running` is neither missing nor terminal, so isCleanable() was
  // false forever and isPreClaimLockExpired() only covered queued/scheduled_retry.
  // A run whose row is wedged at `running` therefore held the issue lock
  // indefinitely and PATCH /api/issues/{id} returned 409 forever, with no
  // self-service escape for the assignee. reapOrphanedRuns is the primary path
  // but not a guarantee — several of its skips are clock-unbounded.
  async function seedWedgedRunningIssue(input: {
    companyId: string;
    agentId: string;
    // Most-recent genuine activity on the holder run.
    lastOutputAt: Date | null;
    lastUsefulActionAt?: Date | null;
    startedAt?: Date | null;
    lockedAt: Date;
    // The wedge shape claims checkout + execution together.
    sameRunHoldsCheckout?: boolean;
    updatedAt?: Date;
  }) {
    const wedgedRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: wedgedRunId,
      companyId: input.companyId,
      agentId: input.agentId,
      status: "running",
      invocationSource: "assignment",
      // `??` would collapse an explicit null into the default, which is exactly
      // the no-signal case these tests need to exercise.
      startedAt: "startedAt" in input ? input.startedAt : new Date(Date.now() - 8 * 60 * 60 * 1000),
      lastOutputAt: input.lastOutputAt,
      ...("lastUsefulActionAt" in input ? { lastUsefulActionAt: input.lastUsefulActionAt } : {}),
      ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      title: "Lock held by a run wedged at running",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: input.agentId,
      checkoutRunId: input.sameRunHoldsCheckout === false ? null : wedgedRunId,
      executionRunId: wedgedRunId,
      executionLockedAt: input.lockedAt,
    });
    return { wedgedRunId, issueId };
  }

  it("clears a lock whose holder has been running and silent past the bound (BLO-19941)", async () => {
    const { companyId, agentId } = await seed();
    const { wedgedRunId, issueId } = await seedWedgedRunningIssue({
      companyId,
      agentId,
      // Silent for 3h — past STALE_RUNNING_ISSUE_LOCK_MS (2h).
      lastOutputAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      lockedAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    expect(result.issueIds).toEqual([issueId]);

    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: null, executionRunId: null, executionLockedAt: null });

    // Clearing the lock is non-destructive: the run row itself is untouched.
    const run = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, wedgedRunId))
      .then((rows) => rows[0]);
    expect(run?.status).toBe("running");

    const audit = await db
      .select({ details: activityLog.details })
      .from(activityLog)
      .where(eq(activityLog.action, "issue.stale_lock_cleared"))
      .then((rows) => rows[0]);
    const details = audit?.details as
      | { reason?: string; runningLockTimeoutMs?: number; runningLockSilentMs?: number }
      | null;
    expect(details?.reason).toBe("running_lock_silent");
    expect(details?.runningLockTimeoutMs).toBe(2 * 60 * 60 * 1000);
    expect(details?.runningLockSilentMs).toBeGreaterThanOrEqual(3 * 60 * 60 * 1000);
  });

  // BLO-30087 — the seam between the hard-stale reaper and this sweeper.
  //
  // Both components were individually well tested and both suites passed while
  // the bug was live, because each tested its own half in isolation:
  //   * the sweeper suite asserts the holder run is left `running` when its lock
  //     is cleared, and calls that non-destructive SAFETY.
  //   * the reaper suite (heartbeat-hard-stale-subprocess-liveness) asserts a
  //     busy-pod run SURVIVES, and never asserts it still owns its lock.
  // Neither asked what a sibling can do next. These cases cross that seam.
  describe("busy-pod holders (BLO-30087)", () => {
    // Inside the window the bug opened: past the sweeper's 2h bound, under the
    // reaper's 3h busy ceiling. Pre-fix this cleared the lock of a run the
    // reaper was deliberately keeping alive.
    const SILENT_INSIDE_WINDOW_MS = 2.5 * 60 * 60 * 1000;

    it("keeps the lock of a silent holder whose pod is busy, and a sibling still cannot acquire it", async () => {
      const { companyId, agentId } = await seed();
      const { wedgedRunId, issueId } = await seedWedgedRunningIssue({
        companyId,
        agentId,
        lastOutputAt: new Date(Date.now() - SILENT_INSIDE_WINDOW_MS),
        lastUsefulActionAt: new Date(Date.now() - SILENT_INSIDE_WINDOW_MS),
        lockedAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
      });
      mockProbeAgentPodActivity.mockImplementation(async () => "busy");

      const result = await heartbeatService(db).sweepStaleIssueLocks();
      expect(result.cleared).toBe(0);
      expect(result.issueIds).not.toContain(issueId);

      // (a) the lock is intact.
      const row = await db
        .select({
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
      expect(row).toEqual({ checkoutRunId: wedgedRunId, executionRunId: wedgedRunId });

      // (b) — the assertion that actually pins the bug. Asserting only (a)
      // reproduces the isolation blind spot: what made BLO-30087 bite was a
      // SIBLING getting a legitimate clean acquire on an unlocked row and then
      // sharing the still-writing holder's workspace. A second run of the same
      // agent must be refused.
      const siblingRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: siblingRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "assignment",
        startedAt: new Date(),
      });
      await expect(
        issueService(db).checkout(issueId, agentId, ["in_progress"], siblingRunId),
      ).rejects.toMatchObject({ status: 409 });

      // And the lock still belongs to the original holder afterwards.
      const afterCheckout = await db
        .select({ executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
      expect(afterCheckout?.executionRunId).toBe(wedgedRunId);
    });

    it("still clears the lock of a busy-looking holder past the busy ceiling", async () => {
      // The zombie bound: a run wedged in a CPU-burning spin loop looks "busy"
      // forever. Past the shared ceiling it loses the lock regardless, exactly
      // as the reaper kills it regardless — so BLO-19941 reclamation keeps a
      // bound and a spin-looping pod cannot hold an issue hostage indefinitely.
      const { companyId, agentId } = await seed();
      const silentFor = AGENT_POD_BUSY_MAX_STALE_MS + 10 * 60 * 1000;
      const { issueId } = await seedWedgedRunningIssue({
        companyId,
        agentId,
        lastOutputAt: new Date(Date.now() - silentFor),
        lastUsefulActionAt: new Date(Date.now() - silentFor),
        lockedAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
      });
      mockProbeAgentPodActivity.mockImplementation(async () => "busy");

      const result = await heartbeatService(db).sweepStaleIssueLocks();
      expect(result.cleared).toBe(1);
      expect(result.issueIds).toEqual([issueId]);
    });

    // Why the in-transaction revalidation's `=== true` arm is still a no-op —
    // reviewed and asserted rather than left to inference.
    //
    // `currentRunningLockSilent` reads the memoized busy verdict rather than
    // probing, which reads like a hole: a holder probed at 2h30m could be past
    // the 3h ceiling by the time the transaction revalidates, and a memoized
    // "busy" would then preserve a zombie's lock. Two independent guards stop
    // it, and it is worth being precise about which does what, because
    // BLO-30245 turned on exactly this distinction.
    //
    // 1. A holder spared inside the band never gets here at all:
    //
    //      executionLockExpired = isPreClaimLockExpired(...) || runningLockSilent
    //      runningLockSilent    = isRunningLockSilent(...) && !isBusySparedRunningHolder(...)
    //
    //    and a non-cleanable `running` holder that is not expired hits
    //    `continue` before `db.transaction` is ever opened.
    // 2. A holder PAST the ceiling does now reach this transaction — the
    //    BLO-30245 hoist returns false early so the lock can be reclaimed — so
    //    guard 1 no longer covers it. What covers it is that the revalidation
    //    re-derives the ceiling itself before consulting the memo.
    //
    // Guard 1 alone was the original argument, and it was load-bearing: the
    // moment the hoist let a past-ceiling holder through, the `=== true` arm
    // stopped being a no-op and became the very bug it is mistaken for, one
    // layer below where the hoist could see it. Hence guard 2. This case pins
    // guard 1; the BLO-30245 mid-invocation case below pins guard 2.
    it("never lets a spared busy holder reach the sweep transaction", async () => {
      const { companyId, agentId } = await seed();
      // Spared: busy pod, inside the band.
      const busy = await seedWedgedRunningIssue({
        companyId,
        agentId,
        lastOutputAt: new Date(Date.now() - SILENT_INSIDE_WINDOW_MS),
        lastUsefulActionAt: new Date(Date.now() - SILENT_INSIDE_WINDOW_MS),
        lockedAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
      });
      // Control, so the negative assertion below cannot pass vacuously: same
      // fixture, same band, but no positive busy evidence. This one MUST reach
      // the transaction and be cleared — proving the hook fires at all.
      const idle = await seedWedgedRunningIssue({
        companyId,
        agentId,
        lastOutputAt: new Date(Date.now() - SILENT_INSIDE_WINDOW_MS),
        lastUsefulActionAt: new Date(Date.now() - SILENT_INSIDE_WINDOW_MS),
        lockedAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
      });
      mockProbeAgentPodActivity.mockImplementation(async (runId: string) =>
        runId === busy.wedgedRunId ? "busy" : "idle",
      );

      const reachedTransaction: string[] = [];
      const heartbeat = heartbeatService(db, {
        beforeStaleIssueLockSweepClearForTest: async (issue) => {
          reachedTransaction.push(issue.id);
        },
      });
      const result = await heartbeat.sweepStaleIssueLocks();

      // The spared holder is filtered out before the transaction opens.
      expect(reachedTransaction).not.toContain(busy.issueId);
      // The control did open a transaction and was cleared.
      expect(reachedTransaction).toContain(idle.issueId);
      expect(result.cleared).toBe(1);
      expect(result.issueIds).toEqual([idle.issueId]);

      // And the spared holder still owns every lock column.
      const row = await db
        .select({
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, busy.issueId))
        .then((rows) => rows[0]);
      expect(row).toEqual({
        checkoutRunId: busy.wedgedRunId,
        executionRunId: busy.wedgedRunId,
      });
    });

    // BLO-30245: one run can hold execution locks on SEVERAL candidates, and the
    // loop derives `silentMs` per candidate from a live clock while `runById` is
    // a pre-loop snapshot. The busy verdict is memoized per run to hold the
    // probe to one k8s round-trip per invocation — so the memo is necessarily
    // read at points where the holder's silence has moved on from where it was
    // probed. These cases pin the ceiling as the authority at every read site,
    // rather than something baked once into the memoized value.
    describe("multi-issue holders crossing the ceiling (BLO-30245)", () => {
      // One `running` holder, N issues, all locked by it. Distinct from
      // seedWedgedRunningIssue, which mints a fresh holder per issue and so can
      // never exercise a shared memo.
      async function seedOneHolderManyIssues(input: {
        companyId: string;
        agentId: string;
        silentFor: number;
        issueCount: number;
      }) {
        const wedgedRunId = randomUUID();
        const silentSince = new Date(Date.now() - input.silentFor);
        await db.insert(heartbeatRuns).values({
          id: wedgedRunId,
          companyId: input.companyId,
          agentId: input.agentId,
          status: "running",
          invocationSource: "assignment",
          startedAt: silentSince,
          lastOutputAt: silentSince,
          lastUsefulActionAt: silentSince,
        });
        const issueIds: string[] = [];
        for (let index = 0; index < input.issueCount; index += 1) {
          const issueId = randomUUID();
          issueIds.push(issueId);
          await db.insert(issues).values({
            id: issueId,
            companyId: input.companyId,
            title: `Lock ${index} held by one multi-issue holder`,
            status: "in_progress",
            priority: "high",
            assigneeAgentId: input.agentId,
            checkoutRunId: wedgedRunId,
            executionRunId: wedgedRunId,
            executionLockedAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
          });
        }
        return { wedgedRunId, issueIds };
      }

      async function stillLockedIssueIds(issueIds: string[]) {
        const rows = await db
          .select({ id: issues.id, executionRunId: issues.executionRunId })
          .from(issues)
          .where(inArray(issues.id, issueIds));
        return rows
          .filter((row) => row.executionRunId !== null)
          .map((row) => row.id)
          .sort();
      }

      it("clears every lock of a holder already past the busy ceiling, without probing", async () => {
        // The unconditional half of the acceptance criterion: a holder that was
        // already past the ceiling when the sweep opened loses EVERY lock, with
        // no dependence on which candidate is visited first.
        const { companyId, agentId } = await seed();
        const { issueIds } = await seedOneHolderManyIssues({
          companyId,
          agentId,
          silentFor: AGENT_POD_BUSY_MAX_STALE_MS + 10 * 60 * 1000,
          issueCount: 2,
        });
        mockProbeAgentPodActivity.mockImplementation(async () => "busy");

        const result = await heartbeatService(db).sweepStaleIssueLocks();

        expect(result.cleared).toBe(2);
        expect([...result.issueIds].sort()).toEqual([...issueIds].sort());
        expect(await stillLockedIssueIds(issueIds)).toEqual([]);
        // The ceiling settles this outright, so it must not cost a k8s call:
        // past the bound no pod state can spare the lock.
        expect(mockProbeAgentPodActivity).not.toHaveBeenCalled();
      });

      it("spares every lock of an in-band busy holder, probing exactly once", async () => {
        // The other half: memoization is preserved, not removed. Hoisting the
        // ceiling must not turn the spare into a per-issue k8s round-trip.
        const { companyId, agentId } = await seed();
        const { wedgedRunId, issueIds } = await seedOneHolderManyIssues({
          companyId,
          agentId,
          silentFor: SILENT_INSIDE_WINDOW_MS,
          issueCount: 2,
        });
        mockProbeAgentPodActivity.mockImplementation(async () => "busy");

        const result = await heartbeatService(db).sweepStaleIssueLocks();

        expect(result.cleared).toBe(0);
        expect(await stillLockedIssueIds(issueIds)).toEqual([...issueIds].sort());
        expect(mockProbeAgentPodActivity).toHaveBeenCalledTimes(1);
        expect(mockProbeAgentPodActivity).toHaveBeenCalledWith(wedgedRunId);
      });

      it("clears the lock of a holder that crosses the busy ceiling mid-invocation", async () => {
        // The bug. Pre-fix the memo was read BEFORE the ceiling was evaluated,
        // so a run probed `busy` at 2h58m answered a later candidate at 3h03m
        // straight from the memo and kept that lock for the rest of the
        // invocation — past the bound the sweeper advertises.
        //
        // Only the clock moves between the two candidates: they share one
        // holder, and `runById` is a pre-loop snapshot. So advancing it from
        // inside the probe mock lands the crossing precisely between them. The
        // probe fires exactly once (the sole memo miss) and the first
        // candidate's `silentMs` is already computed when it fires, so that
        // candidate is legitimately in-band and keeps its lock. `silentMs` is
        // re-derived per candidate, which is what makes the second one differ.
        //
        // Note this asserts the PRECISE criterion, not the loose reading of it:
        // for a mid-loop crossing only the post-crossing candidates can clear.
        // "every candidate" holds unconditionally in the already-past-ceiling
        // case above, which is why both cases are needed.
        const { companyId, agentId } = await seed();
        const realNow = Date.now.bind(Date);
        let clockOffsetMs = 0;
        // vi.spyOn over Date.now, not fake timers: this suite drives real
        // Postgres I/O, and `new Date()` does not route through Date.now in V8,
        // so the service's own `clearedAt` stamps stay truthful.
        const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffsetMs);
        try {
          const { issueIds } = await seedOneHolderManyIssues({
            companyId,
            agentId,
            silentFor: AGENT_POD_BUSY_MAX_STALE_MS - 2 * 60 * 1000,
            issueCount: 2,
          });
          mockProbeAgentPodActivity.mockImplementation(async () => {
            // Crossing the ceiling between candidate one and candidate two.
            clockOffsetMs = 5 * 60 * 1000;
            return "busy";
          });

          const result = await heartbeatService(db).sweepStaleIssueLocks();

          // Caught by re-deriving the ceiling, not by spending a second probe.
          expect(mockProbeAgentPodActivity).toHaveBeenCalledTimes(1);
          // Pre-fix this is 0: the memo spared both candidates.
          expect(result.cleared).toBe(1);
          // The candidates query has no ORDER BY (see the pre-transaction scan),
          // so which issue is visited first is unspecified. Assert the
          // partition, never the identity: one keeps its lock, the other loses
          // it, and they are not the same issue.
          const stillLocked = await stillLockedIssueIds(issueIds);
          expect(stillLocked).toHaveLength(1);
          expect(issueIds).toContain(stillLocked[0]);
          expect(result.issueIds).toHaveLength(1);
          expect(stillLocked).not.toContain(result.issueIds[0]);
        } finally {
          // This suite has no restoreAllMocks in afterEach; leaking a shifted
          // clock would corrupt every later case.
          nowSpy.mockRestore();
        }
      });

      it("still spares an in-band candidate of a holder whose other candidate is past the ceiling", async () => {
        // Two candidates of ONE holder on opposite sides of the ceiling inside a
        // single invocation. Reachable because `runningLockStaleBasis` falls back
        // to the PER-ISSUE lock timestamp when a `running` holder has stamped no
        // activity at all — the mid-claim shape — so `silentMs` stops being a
        // property of the run alone.
        //
        // This pins the decision NOT to memoize the past-ceiling early return.
        // Recording "not busy" there would poison the memo for the in-band
        // candidate and clear a lock the ceiling never authorised clearing: the
        // reported bug with its sign flipped, losing a live holder's workspace
        // instead of over-holding a dead one. Order-independent by construction
        // — whichever candidate the (unordered) query yields first, the
        // past-ceiling one clears, the in-band one is spared, and the probe
        // fires exactly once.
        const { companyId, agentId } = await seed();
        const wedgedRunId = randomUUID();
        await db.insert(heartbeatRuns).values({
          id: wedgedRunId,
          companyId,
          agentId,
          status: "running",
          invocationSource: "assignment",
          // No activity signal of any kind, forcing the per-issue fallback.
          startedAt: null,
          lastOutputAt: null,
          lastUsefulActionAt: null,
        });
        const pastCeilingIssueId = randomUUID();
        const inBandIssueId = randomUUID();
        await db.insert(issues).values([
          {
            id: pastCeilingIssueId,
            companyId,
            title: "Lock held past the busy ceiling",
            status: "in_progress",
            priority: "high",
            assigneeAgentId: agentId,
            checkoutRunId: wedgedRunId,
            executionRunId: wedgedRunId,
            executionLockedAt: new Date(
              Date.now() - (AGENT_POD_BUSY_MAX_STALE_MS + 10 * 60 * 1000),
            ),
          },
          {
            id: inBandIssueId,
            companyId,
            title: "Lock held inside the busy band",
            status: "in_progress",
            priority: "high",
            assigneeAgentId: agentId,
            checkoutRunId: wedgedRunId,
            executionRunId: wedgedRunId,
            executionLockedAt: new Date(Date.now() - SILENT_INSIDE_WINDOW_MS),
          },
        ]);
        mockProbeAgentPodActivity.mockImplementation(async () => "busy");

        const result = await heartbeatService(db).sweepStaleIssueLocks();

        expect(result.cleared).toBe(1);
        expect(result.issueIds).toEqual([pastCeilingIssueId]);
        expect(
          await stillLockedIssueIds([pastCeilingIssueId, inBandIssueId]),
        ).toEqual([inBandIssueId]);
        expect(mockProbeAgentPodActivity).toHaveBeenCalledTimes(1);
      });
    });

    // Regression guards: a genuinely wedged holder is still reclaimed on the
    // existing schedule. `idle` is positive evidence of wedging; `unknown` is
    // the no-metrics-server case and must degrade to byte-for-byte pre-change
    // behaviour, matching the fail-closed posture PR #1465 adopted.
    for (const activity of ["idle", "unknown"] as const) {
      it(`clears the lock of a silent holder whose pod reports ${activity}`, async () => {
        const { companyId, agentId } = await seed();
        const { wedgedRunId, issueId } = await seedWedgedRunningIssue({
          companyId,
          agentId,
          lastOutputAt: new Date(Date.now() - SILENT_INSIDE_WINDOW_MS),
          lastUsefulActionAt: new Date(Date.now() - SILENT_INSIDE_WINDOW_MS),
          lockedAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
        });
        mockProbeAgentPodActivity.mockImplementation(async () => activity);

        const result = await heartbeatService(db).sweepStaleIssueLocks();
        expect(result.cleared).toBe(1);
        expect(result.issueIds).toEqual([issueId]);

        const row = await db
          .select({
            checkoutRunId: issues.checkoutRunId,
            executionRunId: issues.executionRunId,
            executionLockedAt: issues.executionLockedAt,
          })
          .from(issues)
          .where(eq(issues.id, issueId))
          .then((rows) => rows[0]);
        expect(row).toEqual({ checkoutRunId: null, executionRunId: null, executionLockedAt: null });

        // BLO-22060 accounting is unchanged on this path.
        const run = await db
          .select({
            status: heartbeatRuns.status,
            issueLockReleaseCount: heartbeatRuns.issueLockReleaseCount,
          })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, wedgedRunId))
          .then((rows) => rows[0]);
        expect(run?.status).toBe("running");
        expect(run?.issueLockReleaseCount).toBe(1);

        const audit = await db
          .select({ details: activityLog.details })
          .from(activityLog)
          .where(eq(activityLog.action, "issue.stale_lock_cleared"))
          .then((rows) => rows[0]);
        expect((audit?.details as { reason?: string } | null)?.reason).toBe("running_lock_silent");
      });
    }

    // Constant-drift guard. BLO-30087 was a disagreement between two bounds
    // that were never asserted against each other, and the 45min/2h/3h
    // relationship inverted silently when PR #1465 raised the reaper's ceiling.
    it("pins the relationship between all three silence bounds", () => {
      // The sweeper fires BEFORE the busy ceiling — that gap IS the window the
      // busy-pod check above now covers. If a future edit closes it by raising
      // the sweeper's bound instead, this fails and the busy-pod cases become
      // dead code that would silently stop testing anything.
      expect(STALE_RUNNING_ISSUE_LOCK_MS).toBeLessThan(AGENT_POD_BUSY_MAX_STALE_MS);
      // productivity-review.ts documents NON_LIVE_EXECUTION_SILENCE_MS as
      // "matches STALE_RUNNING_ISSUE_LOCK_MS" but keeps it as a local constant
      // to avoid coupling. Nothing enforced that until now.
      expect(NON_LIVE_EXECUTION_SILENCE_MS).toBe(STALE_RUNNING_ISSUE_LOCK_MS);
    });
  });

  it("preserves a holder whose useful-action stamp is stale but whose output is fresh (BLO-19848)", async () => {    // The three activity columns are independent stamps, not a priority chain.
    // A `??` chain returns the FIRST non-null, so a 5h-old lastUsefulActionAt
    // masked a 1-minute-old lastOutputAt and classified a demonstrably live run
    // as silent — clearing the lock out from under it. Both the pre-transaction
    // scan and the in-transaction revalidation must select the NEWEST stamp.
    const { companyId, agentId } = await seed();
    const { wedgedRunId, issueId } = await seedWedgedRunningIssue({
      companyId,
      agentId,
      lastOutputAt: new Date(Date.now() - 60 * 1000),
      lastUsefulActionAt: new Date(Date.now() - 5 * 60 * 60 * 1000),
      startedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
      lockedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: wedgedRunId, executionRunId: wedgedRunId });
  });

  it("still clears when every activity stamp is past the bound (BLO-19848)", async () => {
    // Companion to the test above: taking the max must not make the sweep
    // unreachable whenever lastUsefulActionAt happens to be populated.
    const { companyId, agentId } = await seed();
    const { issueId } = await seedWedgedRunningIssue({
      companyId,
      agentId,
      lastOutputAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      lastUsefulActionAt: new Date(Date.now() - 4 * 60 * 60 * 1000),
      lockedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    expect(result.issueIds).toEqual([issueId]);
  });

  it("preserves a long-running holder that is still producing output (BLO-19941)", async () => {
    // The bound must be measured from the run's own activity, never from
    // executionLockedAt: a healthy 8h run legitimately holds an 8h-old lock, and
    // keying on lock age would clear the locks of every long, healthy run.
    const { companyId, agentId } = await seed();
    const { wedgedRunId, issueId } = await seedWedgedRunningIssue({
      companyId,
      agentId,
      lastOutputAt: new Date(Date.now() - 60 * 1000),
      lockedAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: wedgedRunId, executionRunId: wedgedRunId });
  });

  it("preserves a running holder that is silent but still within the bound (BLO-19941)", async () => {
    const { companyId, agentId } = await seed();
    const { issueId } = await seedWedgedRunningIssue({
      companyId,
      agentId,
      // 30m of silence: the reaper owns this window, not the sweeper.
      lastOutputAt: new Date(Date.now() - 30 * 60 * 1000),
      lockedAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.executionRunId).not.toBeNull();
  });

  it("clears a silent running holder even while review churn bumps updatedAt (BLO-19941)", async () => {
    // BLO-8827: review/recovery churn bumps heartbeat_runs.updatedAt every
    // ~minute. Keying the bound on updatedAt would shield a dead run forever, so
    // the sweeper must ignore it entirely.
    const { companyId, agentId } = await seed();
    const { issueId } = await seedWedgedRunningIssue({
      companyId,
      agentId,
      lastOutputAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      lockedAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
      updatedAt: new Date(),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    expect(result.issueIds).toEqual([issueId]);
  });

  it("falls back to lock age for a running holder with no activity signal (BLO-19941)", async () => {
    // A `running` row with no startedAt/lastOutputAt is also the shape of a run
    // mid-claim, so a freshly-taken lock must survive...
    const { companyId, agentId } = await seed();
    const fresh = await seedWedgedRunningIssue({
      companyId,
      agentId,
      lastOutputAt: null,
      startedAt: null,
      lockedAt: new Date(Date.now() - 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    expect((await heartbeat.sweepStaleIssueLocks()).cleared).toBe(0);
    const freshRow = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, fresh.issueId))
      .then((rows) => rows[0]);
    expect(freshRow?.executionRunId).toBe(fresh.wedgedRunId);

    // ...while one held past the bound with no signal at all is reclaimed.
    const stale = await seedWedgedRunningIssue({
      companyId,
      agentId,
      lastOutputAt: null,
      startedAt: null,
      lockedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
    });
    const result = await heartbeat.sweepStaleIssueLocks();
    expect(result.issueIds).toEqual([stale.issueId]);
  });

  it("does not clear a live checkout lock held by a different run than the silent holder (BLO-19941)", async () => {
    // The checkout allowance is deliberately narrow: it is satisfied only when
    // the SAME wedged run holds both columns. A distinct, live checkout holder
    // keeps its lock no matter how silent the execution holder is.
    const { companyId, agentId, runningRunId } = await seed();
    const { issueId } = await seedWedgedRunningIssue({
      companyId,
      agentId,
      lastOutputAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      lockedAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
      sameRunHoldsCheckout: false,
    });
    await db
      .update(issues)
      .set({ checkoutRunId: runningRunId })
      .where(eq(issues.id, issueId));

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({ checkoutRunId: issues.checkoutRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.checkoutRunId).toBe(runningRunId);
  });

  // BLO-19848: the BLO-18307 production shape. checkout and execution are
  // claimed together, so both columns name ONE run parked at `scheduled_retry`.
  // Before this fix nothing could clear it: isCleanable() is false for a
  // non-terminal status, the BLO-19941 `running`-silent allowance does not
  // apply, and so the loop `continue`d at the checkout guard on every 30s pass.
  // BLO-18307 stayed wedged ~1d7h with its fix already merged, returning 409 to
  // three close attempts by the assignee.
  async function seedWedgedScheduledRetryIssue(input: {
    companyId: string;
    agentId: string;
    lockedAt: Date;
    scheduledRetryAt: Date;
    scheduledRetryReason?: string | null;
    sameRunHoldsCheckout?: boolean;
    // Only the wake-driven case needs this: enqueueWakeup resolves a
    // responsible user before it can seed a run, and throws 422 without one.
    // Left null by default so the sweep-only cases keep their existing shape.
    responsibleUserId?: string | null;
  }) {
    const wedgedRunId = randomUUID();
    const issueId = randomUUID();
    const scheduledRetryReason = input.scheduledRetryReason ?? "ccrotate_capacity";
    await db.insert(heartbeatRuns).values({
      id: wedgedRunId,
      companyId: input.companyId,
      agentId: input.agentId,
      status: "scheduled_retry",
      invocationSource: "automation",
      startedAt: null,
      scheduledRetryAt: input.scheduledRetryAt,
      scheduledRetryAttempt: 1,
      scheduledRetryReason,
      contextSnapshot: { issueId, taskId: issueId, retryReason: scheduledRetryReason },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      title: "Lock held by a run parked at scheduled_retry",
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: input.agentId,
      responsibleUserId: input.responsibleUserId ?? null,
      checkoutRunId: input.sameRunHoldsCheckout === false ? null : wedgedRunId,
      executionRunId: wedgedRunId,
      executionLockedAt: input.lockedAt,
    });
    return { wedgedRunId, issueId };
  }

  it("clears a lock whose scheduled_retry holder also holds the checkout column (BLO-19848)", async () => {
    const { companyId, agentId } = await seed();
    const { issueId } = await seedWedgedScheduledRetryIssue({
      companyId,
      agentId,
      lockedAt: new Date(Date.now() - 31 * 60 * 60 * 1000),
      // Retry deadline itself went stale 7h ago — past the 6h pre-claim bound.
      scheduledRetryAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      checkoutRunId: null,
      executionRunId: null,
      executionLockedAt: null,
    });
  });

  it("reclaims a scheduled_retry lock whose deadline is parked far in the future (BLO-21309)", async () => {
    // scheduledRetryAt is caller-supplied and re-parkable, so it cannot be the
    // staleness basis: a capacity retry pushed days out — and pushed again on
    // each re-park — would pin the lock forever, and while the basis is in the
    // future `now - basis` is negative so the bound never fires at all.
    // Staleness is therefore measured from executionLockedAt, exactly like the
    // `queued` branch.
    const { companyId, agentId } = await seed();
    const { issueId } = await seedWedgedScheduledRetryIssue({
      companyId,
      agentId,
      lockedAt: new Date(Date.now() - 13 * 60 * 60 * 1000),
      // Deadline still 3 days out: a deadline-relative bound could never fire.
      scheduledRetryAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(1);
    const row = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.executionRunId).toBeNull();
  });

  // BLO-22060: the cap the test above proves is renewable unless the release is
  // recorded on the run. The sweep deliberately leaves the parked run alive, and
  // enqueueWakeup's legacy-run fallback re-selected exactly that run —
  // cancelStaleScheduledRetry declines to cancel a park owned by the issue's own
  // assignee — then re-stamped executionLockedAt = now(). One wake restored the
  // full 6h window, so a capacity park deadlined days out kept the issue out of
  // service for its assignee indefinitely, in 6h slices rather than one block.
  it("does not let a wake re-adopt a parked retry whose lock the sweep already released (BLO-22060)", async () => {
    const { companyId, agentId } = await seed();
    const { issueId, wedgedRunId } = await seedWedgedScheduledRetryIssue({
      companyId,
      agentId,
      lockedAt: new Date(Date.now() - 13 * 60 * 60 * 1000),
      // Capacity parks take their horizon from the provider's reset, so the
      // deadline is routinely days out — the whole window this bug covers.
      scheduledRetryAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
      sameRunHoldsCheckout: false,
      responsibleUserId: "responsible-user",
    });

    const heartbeat = heartbeatService(db, { skipQueuedRunDispatch: true });

    const sweep = await heartbeat.sweepStaleIssueLocks();
    expect(sweep.cleared).toBe(1);
    expect(sweep.issueIds).toContain(issueId);

    // The release is recorded on the run, because the issue columns it was
    // recorded on are exactly what the sweep just nulled.
    const releasedRun = await db
      .select({
        status: heartbeatRuns.status,
        issueLockReleaseCount: heartbeatRuns.issueLockReleaseCount,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, wedgedRunId))
      .then((rows) => rows[0]);
    expect(releasedRun?.issueLockReleaseCount).toBe(1);
    // The park itself survives — the sweep releases the lock, it does not cancel
    // the retry, so the run still fires when its deadline arrives.
    expect(releasedRun?.status).toBe("scheduled_retry");

    // `manual` is user-initiated and so bypasses the ccrotate availability gate,
    // keeping this hermetic. The adoption path under test is shared by every
    // wake source.
    const wake = await heartbeat.enqueueWakeup(agentId, {
      source: "manual",
      reason: "issue_assigned",
      contextSnapshot: { issueId },
      payload: { issueId },
    });

    // The assertion that survives master's 8446c1011. That commit stopped the
    // legacy fallback from re-stamping `executionLockedAt` for a non-`running`
    // holder, which fixes the visible renewal — but it still assigns the park to
    // `activeExecutionRun`, so a same-agent wake is *coalesced into a run that
    // will not execute until its deadline* and produces nothing. Observed in
    // production on BLO-22438: two comments, both absorbed, zero runs.
    //
    // enqueueWakeup returns the run row itself, and the coalesce branch returns
    // the run it merged into — so absorption is exactly `wake.id === wedgedRunId`
    // with the park's own status. Asserting the fresh `queued` run positively
    // keeps this non-vacuous: a suppressed wake returns null, which would
    // satisfy any `not.toBe` on its own.
    expect(wake).not.toBeNull();
    expect(wake?.id).not.toBe(wedgedRunId);
    expect(wake?.status).toBe("queued");

    const afterWake = await db
      .select({
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);

    // The core assertion: the burnt-out park is not the holder again. Before the
    // fix this was `wedgedRunId` with a brand-new executionLockedAt.
    expect(afterWake?.executionRunId).not.toBe(wedgedRunId);
    // And the sweep's release stays effective: nothing re-armed a 6h window on
    // behalf of the run that just lost one.
    const reReleasedRun = await db
      .select({ issueLockReleaseCount: heartbeatRuns.issueLockReleaseCount })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, wedgedRunId))
      .then((rows) => rows[0]);
    expect(reReleasedRun?.issueLockReleaseCount).toBe(1);

    // Idempotent under wake volume: the bound is on the run, not on the wake, so
    // repeat wakes cannot walk it back.
    const secondWake = await heartbeat.enqueueWakeup(agentId, {
      source: "manual",
      reason: "issue_assigned",
      contextSnapshot: { issueId },
      payload: { issueId },
    });
    const afterSecondWake = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(afterSecondWake?.executionRunId).not.toBe(wedgedRunId);
    expect(secondWake?.run?.id).not.toBe(wedgedRunId);
  });

  // BLO-22060 review follow-up: the bound must not be status-scoped. The sweep
  // releases — and counts — three shapes of holder, and enqueueWakeup's
  // legacy-run fallback selects all three via
  // EXECUTION_PATH_HEARTBEAT_RUN_STATUSES. Scoping the predicate to
  // `scheduled_retry` left the *original* renewable shape (BLO-18995's never-
  // claimed `queued` lock) and BLO-19941's silent-`running` lock re-adoptable on
  // every wake, and let a released park evade the bound outright by being
  // promoted — promotion flips the run to `queued`, carrying its release count
  // across, so a status-scoped predicate stopped applying to the same row.
  async function seedSweptAdoptableIssue(input: {
    companyId: string;
    agentId: string;
    status: "queued" | "running" | "scheduled_retry";
    lockedAt: Date;
    // `running` holders are bounded on their own most-recent activity, never on
    // the lock timestamp — see runningLockStaleBasis.
    lastSignalAt?: Date;
    scheduledRetryAt?: Date;
  }) {
    const wedgedRunId = randomUUID();
    const issueId = randomUUID();
    const runningSignal = input.status === "running" ? (input.lastSignalAt ?? null) : null;
    await db.insert(heartbeatRuns).values({
      id: wedgedRunId,
      companyId: input.companyId,
      agentId: input.agentId,
      status: input.status,
      invocationSource: "automation",
      startedAt: runningSignal,
      lastOutputAt: runningSignal,
      lastUsefulActionAt: runningSignal,
      ...(input.status === "scheduled_retry"
        ? {
            scheduledRetryAt: input.scheduledRetryAt ?? new Date(Date.now() - 60_000),
            scheduledRetryAttempt: 1,
            // Deliberately not one of the reasons in
            // SCHEDULED_RETRY_REASONS_REQUIRING_CONTINUOUS_ISSUE_LOCK, which the
            // sweep refuses to release at all.
            scheduledRetryReason: "ccrotate_capacity",
          }
        : {}),
      // The fallback matches candidates on this. A run without it is not an
      // adoption candidate at all, which would make the assertions vacuous.
      contextSnapshot: { issueId, taskId: issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      title: `Lock held by a run at ${input.status}`,
      status: "in_progress",
      priority: "high",
      assigneeAgentId: input.agentId,
      // enqueueWakeup resolves a responsible user before it can seed a run.
      responsibleUserId: "responsible-user",
      checkoutRunId: null,
      executionRunId: wedgedRunId,
      executionLockedAt: input.lockedAt,
    });
    return { wedgedRunId, issueId };
  }

  it("does not let a wake re-adopt a never-claimed queued run whose lock the sweep released (BLO-22060)", async () => {
    // The BLO-18995 shape: four enqueue paths stamp the lock at enqueue time
    // alongside a freshly-inserted `queued` run. If that run is never claimed the
    // sweep is the only thing that releases it — and re-adoption here restored
    // the full 6h window, so the issue was never actually freed for its assignee.
    const { companyId, agentId } = await seed();
    const { issueId, wedgedRunId } = await seedSweptAdoptableIssue({
      companyId,
      agentId,
      status: "queued",
      lockedAt: new Date(Date.now() - 13 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db, { skipQueuedRunDispatch: true });

    const sweep = await heartbeat.sweepStaleIssueLocks();
    expect(sweep.cleared).toBe(1);
    expect(sweep.issueIds).toContain(issueId);

    // Non-vacuity: the release is counted for a `queued` holder too, and the run
    // is still alive and therefore still selectable by the fallback.
    const released = await db
      .select({
        status: heartbeatRuns.status,
        issueLockReleaseCount: heartbeatRuns.issueLockReleaseCount,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, wedgedRunId))
      .then((rows) => rows[0]);
    expect(released?.status).toBe("queued");
    expect(released?.issueLockReleaseCount).toBe(1);

    const wake = await heartbeat.enqueueWakeup(agentId, {
      source: "manual",
      reason: "issue_assigned",
      contextSnapshot: { issueId },
      payload: { issueId },
    });

    const afterWake = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(afterWake?.executionRunId).not.toBe(wedgedRunId);
    // Not just un-stamped — un-absorbed. A released holder must not swallow the
    // wake as a coalesce target either (see the scheduled_retry case above).
    // The positive `queued` assertion keeps this non-vacuous.
    expect(wake).not.toBeNull();
    expect(wake?.id).not.toBe(wedgedRunId);
    expect(wake?.status).toBe("queued");
  });

  it("does not let a wake re-adopt a silent running run whose lock the sweep released (BLO-22060)", async () => {
    // BLO-19941's shape. Re-adopting a holder the sweep has already declared
    // silent re-wedges the issue behind a run nothing is driving.
    const { companyId, agentId } = await seed();
    const { issueId, wedgedRunId } = await seedSweptAdoptableIssue({
      companyId,
      agentId,
      status: "running",
      lockedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
      // Every activity stamp well past STALE_RUNNING_ISSUE_LOCK_MS (2h).
      lastSignalAt: new Date(Date.now() - 5 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db, { skipQueuedRunDispatch: true });

    const sweep = await heartbeat.sweepStaleIssueLocks();
    expect(sweep.cleared).toBe(1);
    expect(sweep.issueIds).toContain(issueId);

    const released = await db
      .select({
        status: heartbeatRuns.status,
        issueLockReleaseCount: heartbeatRuns.issueLockReleaseCount,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, wedgedRunId))
      .then((rows) => rows[0]);
    expect(released?.status).toBe("running");
    expect(released?.issueLockReleaseCount).toBe(1);

    const wake = await heartbeat.enqueueWakeup(agentId, {
      source: "manual",
      reason: "issue_assigned",
      contextSnapshot: { issueId },
      payload: { issueId },
    });

    const afterWake = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(afterWake?.executionRunId).not.toBe(wedgedRunId);
    // Not just un-stamped — un-absorbed. A released holder must not swallow the
    // wake as a coalesce target either (see the scheduled_retry case above).
    // The positive `queued` assertion keeps this non-vacuous.
    expect(wake).not.toBeNull();
    expect(wake?.id).not.toBe(wedgedRunId);
    expect(wake?.status).toBe("queued");
  });

  it("does not let a released park evade the bound by being promoted to queued (BLO-22060)", async () => {
    // The status-transition hole. The park is released and counted while it is
    // `scheduled_retry`, then promoteDueScheduledRetries flips the same row to
    // `queued`. A predicate keyed on status stopped applying at that point, so
    // the next wake re-adopted the run and re-stamped executionLockedAt — the
    // bound was one promotion away from being renewable again.
    const { companyId, agentId } = await seed();
    const { issueId, wedgedRunId } = await seedSweptAdoptableIssue({
      companyId,
      agentId,
      status: "scheduled_retry",
      lockedAt: new Date(Date.now() - 13 * 60 * 60 * 1000),
      // Due, so promotion below is real rather than simulated by a status poke.
      scheduledRetryAt: new Date(Date.now() - 60_000),
    });

    const heartbeat = heartbeatService(db, { skipQueuedRunDispatch: true });

    const sweep = await heartbeat.sweepStaleIssueLocks();
    expect(sweep.cleared).toBe(1);
    expect(sweep.issueIds).toContain(issueId);

    const promotion = await heartbeat.promoteDueScheduledRetries(new Date());
    expect(promotion.runIds).toContain(wedgedRunId);

    // The release count survives the status transition — that is what lets the
    // bound keep applying to a row that is no longer a `scheduled_retry`.
    const promoted = await db
      .select({
        status: heartbeatRuns.status,
        issueLockReleaseCount: heartbeatRuns.issueLockReleaseCount,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, wedgedRunId))
      .then((rows) => rows[0]);
    expect(promoted?.status).toBe("queued");
    expect(promoted?.issueLockReleaseCount).toBe(1);

    const wake = await heartbeat.enqueueWakeup(agentId, {
      source: "manual",
      reason: "issue_assigned",
      contextSnapshot: { issueId },
      payload: { issueId },
    });

    const afterWake = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(afterWake?.executionRunId).not.toBe(wedgedRunId);
    // Not just un-stamped — un-absorbed. A released holder must not swallow the
    // wake as a coalesce target either (see the scheduled_retry case above).
    // The positive `queued` assertion keeps this non-vacuous.
    expect(wake).not.toBeNull();
    expect(wake?.id).not.toBe(wedgedRunId);
    expect(wake?.status).toBe("queued");
  });

  it.each([
    "max_turns_continuation",
    "capacity_blocked",
    "job_failed",
  ])("preserves and promotes lock-required scheduled_retry holders (%s)", async (scheduledRetryReason) => {
    const { companyId, agentId } = await seed();
    const { issueId, wedgedRunId } = await seedWedgedScheduledRetryIssue({
      companyId,
      agentId,
      lockedAt: new Date(Date.now() - 13 * 60 * 60 * 1000),
      scheduledRetryAt: new Date(Date.now() - 60_000),
      scheduledRetryReason,
    });

    const heartbeat = heartbeatService(db, { skipQueuedRunDispatch: true });
    const sweep = await heartbeat.sweepStaleIssueLocks();

    expect(sweep.cleared).toBe(0);
    const locked = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(locked?.executionRunId).toBe(wedgedRunId);

    const promotion = await heartbeat.promoteDueScheduledRetries(new Date());
    expect(promotion.runIds).toContain(wedgedRunId);
    const run = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, wedgedRunId))
      .then((rows) => rows[0]);
    expect(run?.status).toBe("queued");
  });

  it("re-reads running-holder output inside the sweep transaction before clearing (BLO-19848)", async () => {
    // Transaction-path companion to the timestamp-ordering regression. The
    // holder looks silent to the pre-transaction scan, then emits output while
    // the sweep is in flight — leaving lastUsefulActionAt stale. The
    // in-transaction revalidation must select the newest stamp too, or it
    // clears the lock of a run that just proved it is alive.
    const { companyId, agentId } = await seed();
    const { issueId, wedgedRunId } = await seedWedgedRunningIssue({
      companyId,
      agentId,
      lastOutputAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      lastUsefulActionAt: new Date(Date.now() - 5 * 60 * 60 * 1000),
      lockedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db, {
      beforeStaleIssueLockSweepClearForTest: async (issue) => {
        if (issue.id !== issueId) return;
        await db
          .update(heartbeatRuns)
          .set({ lastOutputAt: new Date() })
          .where(eq(heartbeatRuns.id, wedgedRunId));
      },
    });
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.checkoutRunId).toBe(wedgedRunId);
    expect(row?.executionRunId).toBe(wedgedRunId);
    expect(row?.executionLockedAt).not.toBeNull();
  });

  it("re-reads run state inside the sweep transaction before clearing (BLO-19848)", async () => {
    // The decision must be made on the row as it exists under FOR UPDATE, not on
    // the pre-transaction snapshot. The realistic race is the one the sweep
    // exists to handle: a parked holder is promoted and starts running while the
    // sweep is already in flight. Re-reading sees a live holder and declines;
    // trusting the snapshot would strip the lock out from under a running run.
    const { companyId, agentId } = await seed();
    const { issueId, wedgedRunId } = await seedWedgedScheduledRetryIssue({
      companyId,
      agentId,
      lockedAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
      scheduledRetryAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    });

    const heartbeat = heartbeatService(db, {
      beforeStaleIssueLockSweepClearForTest: async (issue) => {
        if (issue.id !== issueId) return;
        await db
          .update(heartbeatRuns)
          .set({ status: "running", lastOutputAt: new Date() })
          .where(eq(heartbeatRuns.id, wedgedRunId));
      },
    });
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.checkoutRunId).toBe(wedgedRunId);
    expect(row?.executionRunId).toBe(wedgedRunId);
    expect(row?.executionLockedAt).not.toBeNull();
  });

  it("does not clear a scheduled_retry lock held by a different live checkout run (BLO-19848)", async () => {
    // The same-run restriction is what makes the checkout allowance safe. A
    // distinct live checkout holder must keep its lock however stale the
    // execution holder is.
    const { companyId, agentId, runningRunId } = await seed();
    const { issueId } = await seedWedgedScheduledRetryIssue({
      companyId,
      agentId,
      lockedAt: new Date(Date.now() - 31 * 60 * 60 * 1000),
      scheduledRetryAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
      sameRunHoldsCheckout: false,
    });
    await db
      .update(issues)
      .set({ checkoutRunId: runningRunId })
      .where(eq(issues.id, issueId));

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.sweepStaleIssueLocks();

    expect(result.cleared).toBe(0);
    const row = await db
      .select({ checkoutRunId: issues.checkoutRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.checkoutRunId).toBe(runningRunId);
  });

  // BLO-29913: the sweep is the last writer that can restore a checkout
  // promotion, because clearing the lock columns is exactly what makes every
  // other (run-context-scoped) restore call site unable to reach the row again.
  describe("checkout promotion restore (BLO-29913)", () => {
    async function seedStrandedPromotion(input: {
      companyId: string;
      agentId: string;
      lockRunId: string;
      startedAt: Date;
      checkoutRestoreStatus?: string | null;
      monitorNextCheckAt?: Date | null;
      description?: string | null;
    }) {
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId: input.companyId,
        title: "Stranded checkout promotion",
        description: input.description ?? null,
        status: "in_progress",
        priority: "high",
        assigneeAgentId: input.agentId,
        checkoutRunId: input.lockRunId,
        executionRunId: null,
        checkoutRestoreStatus:
          "checkoutRestoreStatus" in input ? input.checkoutRestoreStatus : "todo",
        startedAt: input.startedAt,
        monitorNextCheckAt: input.monitorNextCheckAt ?? null,
      });
      return issueId;
    }

    function readRow(issueId: string) {
      return db
        .select({
          status: issues.status,
          startedAt: issues.startedAt,
          checkoutRestoreStatus: issues.checkoutRestoreStatus,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
    }

    it("restores the queue-tier status, clears startedAt, and preserves the assignee", async () => {
      const { companyId, agentId, failedRunId } = await seed();
      const issueId = await seedStrandedPromotion({
        companyId,
        agentId,
        lockRunId: failedRunId,
        startedAt: new Date(Date.now() - 40 * 60 * 60 * 1000),
      });

      const heartbeat = heartbeatService(db);
      const result = await heartbeat.sweepStaleIssueLocks();

      expect(result.cleared).toBe(1);
      const row = await readRow(issueId);
      // Demoted back to the tier checkout promoted it from...
      expect(row?.status).toBe("todo");
      // ...with the long_active_duration clock stopped...
      expect(row?.startedAt).toBeNull();
      expect(row?.checkoutRestoreStatus).toBeNull();
      // ...and still in its owner's queue rather than released to the pool.
      expect(row?.assigneeAgentId).toBe(agentId);
      expect(row?.checkoutRunId).toBeNull();
    });

    // BLO-33144: a `blocked` marker is only restored verbatim when an edge can
    // actually wake the row again. `checkout` accepts `blocked` in
    // `expectedStatuses` and the recovery path writes `blocked` on stranded
    // rows, so the marker is minted far more often than real dependency
    // blocking — measured on the 2026-09-10 cohort, 141 of 141 rows carrying a
    // `blocked` marker had zero blocker edges. Restoring those verbatim turns a
    // loud row into a silent permanent one, because the heartbeat skips
    // `blocked` (BLO-27553).
    async function seedBlocker(input: {
      companyId: string;
      blockedIssueId: string;
      blockerStatus: string;
    }) {
      const blockerId = randomUUID();
      await db.insert(issues).values({
        id: blockerId,
        companyId: input.companyId,
        title: "Blocker",
        status: input.blockerStatus,
        priority: "high",
      });
      await db.insert(issueRelations).values({
        companyId: input.companyId,
        issueId: blockerId,
        relatedIssueId: input.blockedIssueId,
        type: "blocks",
      });
      return blockerId;
    }

    it("restores a promotion whose pre-checkout status was blocked, when a live blocker edge still exists", async () => {
      const { companyId, agentId, failedRunId } = await seed();
      const issueId = await seedStrandedPromotion({
        companyId,
        agentId,
        lockRunId: failedRunId,
        startedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
        checkoutRestoreStatus: "blocked",
      });
      // The edge is what makes `blocked` a real waiting state: when this
      // blocker reaches `done`, issue_blockers_resolved_sweep wakes the row.
      await seedBlocker({ companyId, blockedIssueId: issueId, blockerStatus: "todo" });

      await heartbeatService(db).sweepStaleIssueLocks();

      const row = await readRow(issueId);
      expect(row?.status).toBe("blocked");
      expect(row?.startedAt).toBeNull();
    });

    it("lands a blocked marker with no blocker edge in todo rather than stranding it", async () => {
      const { companyId, agentId, failedRunId } = await seed();
      const issueId = await seedStrandedPromotion({
        companyId,
        agentId,
        lockRunId: failedRunId,
        startedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
        checkoutRestoreStatus: "blocked",
      });

      await heartbeatService(db).sweepStaleIssueLocks();

      const row = await readRow(issueId);
      // `blocked` here would have no wake path of any kind: the heartbeat skips
      // it and there is no edge for the resolved sweep to fire on. `todo` keeps
      // it in inbox-lite and re-dispatchable.
      expect(row?.status).toBe("todo");
      expect(row?.startedAt).toBeNull();
      expect(row?.assigneeAgentId).toBe(agentId);
    });

    it("lands a blocked marker whose only blocker is cancelled in todo", async () => {
      const { companyId, agentId, failedRunId } = await seed();
      const issueId = await seedStrandedPromotion({
        companyId,
        agentId,
        lockRunId: failedRunId,
        startedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
        checkoutRestoreStatus: "blocked",
      });
      // A cancelled blocker never reaches `done`, so "every blocker done" is
      // unreachable and the resolved sweep can never fire. Worse than no edge:
      // it reads as a live dependency on every triage surface.
      await seedBlocker({ companyId, blockedIssueId: issueId, blockerStatus: "cancelled" });

      await heartbeatService(db).sweepStaleIssueLocks();

      expect((await readRow(issueId))?.status).toBe("todo");
    });

    it("lands a blocked marker whose blockers are all done in todo", async () => {
      const { companyId, agentId, failedRunId } = await seed();
      const issueId = await seedStrandedPromotion({
        companyId,
        agentId,
        lockRunId: failedRunId,
        startedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
        checkoutRestoreStatus: "blocked",
      });
      // The resolved sweep fires on the TRANSITION to all-done, which already
      // happened while this row was `in_progress`. Restoring `blocked` now
      // would wait for an event that has been and gone.
      await seedBlocker({ companyId, blockedIssueId: issueId, blockerStatus: "done" });

      await heartbeatService(db).sweepStaleIssueLocks();

      expect((await readRow(issueId))?.status).toBe("todo");
    });

    // PEN-6587: the declaration is the one thing that distinguishes a deliberate park
    // from the strand the 141-of-141 drain above exists for. A checkout is taken at
    // DISPATCH, so without this the hold is destroyed simply by the row being worked —
    // and the restore writes no activity row, so nothing records that it happened.
    const EXTERNAL_WAIT_DECLARATION =
      "external owner: Anthropic support\nexternal action: enable Admin API key minting on workspace df8303ae";

    it("keeps a blocked marker with no edge blocked when the description declares an external wait", async () => {
      const { companyId, agentId, failedRunId } = await seed();
      const issueId = await seedStrandedPromotion({
        companyId,
        agentId,
        lockRunId: failedRunId,
        startedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
        checkoutRestoreStatus: "blocked",
        description: `Waiting on a human.\n\n${EXTERNAL_WAIT_DECLARATION}\n`,
      });

      await heartbeatService(db).sweepStaleIssueLocks();

      const row = await readRow(issueId);
      // Zero blocker edges, exactly like the drained case above — the difference is that
      // this row names the person who has to act, so its wake path is a human rather than
      // an edge and `blocked` is not a dead end.
      expect(row?.status).toBe("blocked");
      // Still a completed restore in every other respect: the promotion is undone.
      expect(row?.startedAt).toBeNull();
      expect(row?.checkoutRestoreStatus).toBeNull();
      expect(row?.assigneeAgentId).toBe(agentId);
    });

    it("keeps a declared external wait blocked even when its only blocker edge is cancelled", async () => {
      const { companyId, agentId, failedRunId } = await seed();
      const issueId = await seedStrandedPromotion({
        companyId,
        agentId,
        lockRunId: failedRunId,
        startedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
        checkoutRestoreStatus: "blocked",
        description: EXTERNAL_WAIT_DECLARATION,
      });
      // A cancelled edge can never resolve, so the blocker arm correctly declines it.
      // The declared human can still act, so the row is parked rather than stranded.
      await seedBlocker({ companyId, blockedIssueId: issueId, blockerStatus: "cancelled" });

      await heartbeatService(db).sweepStaleIssueLocks();

      expect((await readRow(issueId))?.status).toBe("blocked");
    });

    it("still drains a blocked marker whose description only half-declares a wait", async () => {
      const { companyId, agentId, failedRunId } = await seed();
      const issueId = await seedStrandedPromotion({
        companyId,
        agentId,
        lockRunId: failedRunId,
        startedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
        checkoutRestoreStatus: "blocked",
        // `externalWaitFromDescription` requires BOTH lines. One alone is prose, not a
        // declaration, and must not buy a hold — this is the arm that keeps the fourth
        // case narrow rather than widening BLO-33144's drain.
        description: "external owner: Anthropic support\n(no action line)",
      });

      await heartbeatService(db).sweepStaleIssueLocks();

      expect((await readRow(issueId))?.status).toBe("todo");
    });

    // PEN-6593 — every case above enters through `sweepStaleIssueLocks()`, which is one
    // of three callers of `restoreCheckoutPromotionSet`. The two RELEASE entry points
    // share that helper today, so they already behave identically; what was missing is
    // anything that would fail if they stopped. This drain cannot afford that divergence
    // quietly: the restore writes no activity row, so a hold dropped on the release path
    // is dropped silently — the exact property PEN-6587 exists to fix.
    describe("release entry points honour the declaration too (PEN-6593)", () => {
      async function seedDeclaredAndUndeclared(input: {
        companyId: string;
        agentId: string;
        lockRunId: string;
      }) {
        const common = {
          ...input,
          startedAt: new Date(Date.now() - 9 * 60 * 60 * 1000),
          checkoutRestoreStatus: "blocked",
        };
        // Identical in every respect a restore looks at except the declaration, so the
        // two rows differ by exactly the variable under test.
        const declaredId = await seedStrandedPromotion({
          ...common,
          description: `Waiting on a human.\n\n${EXTERNAL_WAIT_DECLARATION}\n`,
        });
        const undeclaredId = await seedStrandedPromotion({
          ...common,
          description: "Waiting on a human, but nowhere in the declared two-line form.",
        });
        return { declaredId, undeclaredId };
      }

      it("keeps a declared zero-blocker wait blocked across a single-row release", async () => {
        const { companyId, agentId, failedRunId } = await seed();
        const { declaredId, undeclaredId } = await seedDeclaredAndUndeclared({
          companyId,
          agentId,
          lockRunId: failedRunId,
        });

        expect(await restoreCheckoutPromotedStatus(db, { issueId: declaredId, companyId }))
          .toBe(true);
        expect(await restoreCheckoutPromotedStatus(db, { issueId: undeclaredId, companyId }))
          .toBe(true);

        const declared = await readRow(declaredId);
        // The hold survives the release...
        expect(declared?.status).toBe("blocked");
        // ...and it is a COMPLETED restore in every other respect, not a skipped one:
        // the promotion is undone, only the status is held.
        expect(declared?.startedAt).toBeNull();
        expect(declared?.checkoutRestoreStatus).toBeNull();
        expect(declared?.assigneeAgentId).toBe(agentId);

        // Control through the SAME entry point. Without it, an arm that held every
        // `blocked` marker would pass the assertions above just as happily.
        expect((await readRow(undeclaredId))?.status).toBe("todo");
      });

      it("keeps a declared zero-blocker wait blocked across a batch release", async () => {
        const { companyId, agentId, failedRunId } = await seed();
        const { declaredId, undeclaredId } = await seedDeclaredAndUndeclared({
          companyId,
          agentId,
          lockRunId: failedRunId,
        });

        // Both rows in ONE statement: the batch form resolves declarations per row, so a
        // declared and an undeclared row released together must still diverge. A batch
        // that decided once for the whole set would fail here and nowhere else.
        const restored = await restoreCheckoutPromotedStatuses(db, {
          issueIds: [declaredId, undeclaredId],
          companyId,
        });

        expect([...restored].sort()).toEqual([declaredId, undeclaredId].sort());
        expect((await readRow(declaredId))?.status).toBe("blocked");
        expect((await readRow(undeclaredId))?.status).toBe("todo");
      });
    });

    it("does not demote a row holding a dispatchable monitor with a future check", async () => {
      const { companyId, agentId, failedRunId } = await seed();
      const startedAt = new Date(Date.now() - 40 * 60 * 60 * 1000);
      const monitorNextCheckAt = new Date(Date.now() + 60 * 60 * 1000);
      const issueId = await seedStrandedPromotion({
        companyId,
        agentId,
        lockRunId: failedRunId,
        startedAt,
        monitorNextCheckAt,
      });

      const result = await heartbeatService(db).sweepStaleIssueLocks();

      // The stale lock is still released — only the promotion is retained, so
      // the monitor keeps the `in_progress` status it needs in order to fire.
      expect(result.cleared).toBe(1);
      const row = await readRow(issueId);
      expect(row?.status).toBe("in_progress");
      expect(row?.startedAt?.getTime()).toBe(startedAt.getTime());
      expect(row?.checkoutRestoreStatus).toBe("todo");
      expect(row?.checkoutRunId).toBeNull();
    });

    it("leaves a deliberate in_progress write alone when no promotion marker is present", async () => {
      const { companyId, agentId, failedRunId } = await seed();
      const startedAt = new Date(Date.now() - 40 * 60 * 60 * 1000);
      const issueId = await seedStrandedPromotion({
        companyId,
        agentId,
        lockRunId: failedRunId,
        startedAt,
        // Any explicit status write clears the marker, so its absence means the
        // `in_progress` is owned by a writer other than checkout.
        checkoutRestoreStatus: null,
      });

      const result = await heartbeatService(db).sweepStaleIssueLocks();

      expect(result.cleared).toBe(1);
      const row = await readRow(issueId);
      expect(row?.status).toBe("in_progress");
      expect(row?.startedAt?.getTime()).toBe(startedAt.getTime());
    });
  });

  // BLO-33144: the reconciliation half. BLO-29913 stops NEW strands but is
  // forward-only — the candidate scan requires a non-null lock column, and on
  // an already-stranded row an earlier pass nulled both without restoring. So
  // the fixed sweep can never select the accumulated cohort (measured
  // 2026-09-10: 225 of 225 drainable rows had both lock columns NULL).
  describe("stranded promotion drain (BLO-33144)", () => {
    async function seedLockFreeStrand(input: {
      companyId: string;
      agentId: string | null;
      assigneeUserId?: string | null;
      startedAt?: Date;
      checkoutRestoreStatus?: string | null;
      monitorNextCheckAt?: Date | null;
      status?: string;
    }) {
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId: input.companyId,
        title: "Lock-free stranded promotion",
        status: input.status ?? "in_progress",
        priority: "high",
        assigneeAgentId: input.agentId,
        assigneeUserId: input.assigneeUserId ?? null,
        // The defining shape: no lock left for the sweep's scan to find.
        checkoutRunId: null,
        executionRunId: null,
        checkoutRestoreStatus:
          "checkoutRestoreStatus" in input ? input.checkoutRestoreStatus : "todo",
        startedAt: input.startedAt ?? new Date(Date.now() - 40 * 60 * 60 * 1000),
        monitorNextCheckAt: input.monitorNextCheckAt ?? null,
      });
      return issueId;
    }

    function readRow(issueId: string) {
      return db
        .select({
          status: issues.status,
          startedAt: issues.startedAt,
          checkoutRestoreStatus: issues.checkoutRestoreStatus,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          monitorNextCheckAt: issues.monitorNextCheckAt,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
    }

    it("drains a row whose lock columns an earlier pass already cleared", async () => {
      const { companyId, agentId } = await seed();
      const issueId = await seedLockFreeStrand({ companyId, agentId });

      const result = await heartbeatService(db).sweepStaleIssueLocks();

      // Nothing to clear — this row is invisible to the lock scan entirely,
      // which is the whole reason it needed its own pass.
      expect(result.cleared).toBe(0);
      expect(result.restoredStrandedPromotions).toBe(1);
      expect(result.restoredStrandedPromotionIssueIds).toContain(issueId);

      const row = await readRow(issueId);
      expect(row?.status).toBe("todo");
      // The load-bearing half: long_active_duration measures from startedAt.
      expect(row?.startedAt).toBeNull();
      expect(row?.checkoutRestoreStatus).toBeNull();
      expect(row?.assigneeAgentId).toBe(agentId);
    });

    it("is idempotent — a second pass restores nothing", async () => {
      const { companyId, agentId } = await seed();
      await seedLockFreeStrand({ companyId, agentId });

      const first = await heartbeatService(db).sweepStaleIssueLocks();
      expect(first.restoredStrandedPromotions).toBe(1);

      // The restore clears the marker, so the shared guard no longer matches.
      const second = await heartbeatService(db).sweepStaleIssueLocks();
      expect(second.restoredStrandedPromotions).toBe(0);
      expect(second.restoredStrandedPromotionIssueIds).toEqual([]);
    });

    it("skips a lock-free row holding a dispatchable monitor with a future check", async () => {
      const { companyId, agentId } = await seed();
      const startedAt = new Date(Date.now() - 40 * 60 * 60 * 1000);
      const monitorNextCheckAt = new Date(Date.now() + 60 * 60 * 1000);
      const issueId = await seedLockFreeStrand({
        companyId,
        agentId,
        startedAt,
        monitorNextCheckAt,
      });

      const result = await heartbeatService(db).sweepStaleIssueLocks();

      // Attended: `in_progress` is the state the monitor needs to fire, so the
      // promotion is deferred rather than cancelled (BLO-29554).
      expect(result.restoredStrandedPromotions).toBe(0);
      const row = await readRow(issueId);
      expect(row?.status).toBe("in_progress");
      expect(row?.startedAt?.getTime()).toBe(startedAt.getTime());
      expect(row?.checkoutRestoreStatus).toBe("todo");
      expect(row?.monitorNextCheckAt?.getTime()).toBe(monitorNextCheckAt.getTime());
    });

    it("skips a lock-free row carrying no promotion marker", async () => {
      const { companyId, agentId } = await seed();
      const startedAt = new Date(Date.now() - 40 * 60 * 60 * 1000);
      const issueId = await seedLockFreeStrand({
        companyId,
        agentId,
        startedAt,
        checkoutRestoreStatus: null,
      });

      const result = await heartbeatService(db).sweepStaleIssueLocks();

      expect(result.restoredStrandedPromotions).toBe(0);
      const row = await readRow(issueId);
      expect(row?.status).toBe("in_progress");
      expect(row?.startedAt?.getTime()).toBe(startedAt.getTime());
    });

    it("leaves an ownerless row loud rather than laundering it into a silent strand", async () => {
      const { companyId } = await seed();
      const startedAt = new Date(Date.now() - 40 * 60 * 60 * 1000);
      const issueId = await seedLockFreeStrand({
        companyId,
        agentId: null,
        assigneeUserId: null,
        startedAt,
      });

      const result = await heartbeatService(db).sweepStaleIssueLocks();

      // Heartbeat selection is by assignee, so restoring this to `todo` would
      // put it in no inbox at all — the mirror of the blocked-with-no-edge
      // strand, and quieter, because it would read as a healthy actionable row
      // (BLO-30095). `in_progress` with a live `startedAt` at least stays
      // anomalous, and the marker is preserved so a later restore is possible
      // once the row has an owner.
      expect(result.restoredStrandedPromotions).toBe(0);
      const row = await readRow(issueId);
      expect(row?.status).toBe("in_progress");
      expect(row?.startedAt?.getTime()).toBe(startedAt.getTime());
      expect(row?.checkoutRestoreStatus).toBe("todo");
    });

    it("drains a row whose only owner is a user, since their inbox is a real wake path", async () => {
      const { companyId } = await seed();
      const issueId = await seedLockFreeStrand({
        companyId,
        agentId: null,
        assigneeUserId: "user_wake_path",
      });

      const result = await heartbeatService(db).sweepStaleIssueLocks();

      expect(result.restoredStrandedPromotions).toBe(1);
      expect(result.restoredStrandedPromotionIssueIds).toContain(issueId);

      const row = await readRow(issueId);
      expect(row?.status).toBe("todo");
      expect(row?.startedAt).toBeNull();
      expect(row?.checkoutRestoreStatus).toBeNull();
      expect(row?.assigneeUserId).toBe("user_wake_path");
    });

    it("leaves a row held by a live run to the lock sweep", async () => {
      const { companyId, agentId, runningRunId } = await seed();
      const issueId = randomUUID();
      const startedAt = new Date(Date.now() - 40 * 60 * 60 * 1000);
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Live run holds this",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        responsibleUserId: "pen-3739-responsible-user",
        executionRunId: runningRunId,
        executionLockedAt: new Date(),
        checkoutRestoreStatus: "todo",
        startedAt,
      });

      const result = await heartbeatService(db).sweepStaleIssueLocks();

      // The drain only ever selects both-columns-NULL rows, so the two passes
      // are disjoint and neither can demote a row out from under a live run.
      expect(result.restoredStrandedPromotionIssueIds).not.toContain(issueId);
      const row = await readRow(issueId);
      expect(row?.status).toBe("in_progress");
      expect(row?.startedAt?.getTime()).toBe(startedAt.getTime());
    });

    it("drains a blocked marker with no edge to todo, and keeps one with a live edge blocked", async () => {
      const { companyId, agentId } = await seed();
      const strandedId = await seedLockFreeStrand({
        companyId,
        agentId,
        checkoutRestoreStatus: "blocked",
      });
      const genuinelyBlockedId = await seedLockFreeStrand({
        companyId,
        agentId,
        checkoutRestoreStatus: "blocked",
      });
      const blockerId = randomUUID();
      await db.insert(issues).values({
        id: blockerId,
        companyId,
        title: "Blocker",
        status: "todo",
        priority: "high",
      });
      await db.insert(issueRelations).values({
        companyId,
        issueId: blockerId,
        relatedIssueId: genuinelyBlockedId,
        type: "blocks",
      });

      const result = await heartbeatService(db).sweepStaleIssueLocks();

      expect(result.restoredStrandedPromotions).toBe(2);
      // This is the case that makes the drain safe to run at all: without it,
      // the drain would mint a row with no wake path of any kind.
      expect((await readRow(strandedId))?.status).toBe("todo");
      expect((await readRow(genuinelyBlockedId))?.status).toBe("blocked");
    });
  });

  // PEN-3739. The sibling of the block above, for deferred WAKES rather than
  // checkout promotions, and stranded by the same selection criterion: the
  // sweep's candidate scan needs a non-null lock column and its own repair nulls
  // both, so every pass mints rows the next pass cannot select.
  //
  // Each case seeds a wake older than LOCKLESS_DEFERRED_WAKE_MIN_AGE_MS against
  // an issue with NO execution lock and NO finalizing run — the shape whose only
  // other promoter is "the next run that finalizes on this issue", which on a
  // quiet issue is never.
  describe("lockless deferred issue-wake drain (PEN-3739)", () => {
    // The promote arm re-enters the live `enqueueWakeup`, which dispatches the
    // run it queues. Dispatch is not what these cases are about, and letting it
    // run races the suite's own teardown (a dispatched run writes
    // heartbeat_run_events after the test body returns, and the afterEach
    // delete order then trips the FK). Suppressing it leaves exactly the signal
    // under test: the wake reached the queue.
    const drainSweep = () => heartbeatService(db, { skipQueuedRunDispatch: true });

    async function seedDeferredWake(input: {
      companyId: string;
      agentId: string;
      issueId: string;
      reason?: string;
      requestedByActorType?: "user" | "agent" | "system";
      requestedAt?: Date;
      wakeCommentIds?: string[];
    }) {
      const wakeId = randomUUID();
      await db.insert(agentWakeupRequests).values({
        id: wakeId,
        companyId: input.companyId,
        agentId: input.agentId,
        source: "automation",
        triggerDetail: "system",
        // What the deferral insert actually writes — it hardcodes this constant
        // and the real wake reason rides in the context snapshot. The fixture
        // used to put the reason here too, which is a divergence no production
        // producer has, and it hid the fact that the drain was carrying the
        // deferral reason forward onto the wake it promoted.
        reason: "issue_execution_deferred",
        payload: {
          issueId: input.issueId,
          _paperclipWakeContext: {
            issueId: input.issueId,
            wakeReason: input.reason ?? "issue_comment_added",
            wakeCommentId: "comment-under-test",
            ...(input.wakeCommentIds ? { wakeCommentIds: input.wakeCommentIds } : {}),
          },
        },
        requestedByActorType: input.requestedByActorType ?? "agent",
        status: "deferred_issue_execution",
        requestedAt: input.requestedAt ?? new Date(Date.now() - 2 * 60 * 60 * 1000),
      });
      return wakeId;
    }

    // A comment the reopen predicate can actually resolve an author for.
    // `createdByRunId: null` is a human comment; passing a run id makes it
    // agent-authored, which is what the self-wake conjunct screens on.
    async function seedIssueComment(input: {
      companyId: string;
      issueId: string;
      createdByRunId?: string | null;
      createdAt?: Date;
    }) {
      const commentId = randomUUID();
      await db.insert(issueComments).values({
        id: commentId,
        ...(input.createdAt ? { createdAt: input.createdAt } : {}),
        companyId: input.companyId,
        issueId: input.issueId,
        body: "Please pick this back up.",
        authorType: "user",
        authorUserId: "pen-3739-human",
        createdByRunId: input.createdByRunId ?? null,
      });
      return commentId;
    }

    async function seedLocklessIssue(input: {
      companyId: string;
      agentId: string;
      status?: "todo" | "in_progress" | "done" | "cancelled";
      closedAt?: Date;
      executionRunId?: string;
      unassigned?: boolean;
    }) {
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        completedAt: input.status === "done" ? (input.closedAt ?? null) : null,
        cancelledAt: input.status === "cancelled" ? (input.closedAt ?? null) : null,
        companyId: input.companyId,
        title: "Quiet issue with a stranded deferred wake",
        status: input.status ?? "in_progress",
        priority: "high",
        assigneeAgentId: input.unassigned ? null : input.agentId,
        // enqueueWakeup refuses to seed a run it cannot attribute
        // (`responsible_user_unresolved`, 422). A real issue carries this; a
        // fixture without it would make the promote arm vacuously unreachable
        // and every assertion below meaningless.
        responsibleUserId: "pen-3739-responsible-user",
        // The whole point: no lock for the sweep's candidate scan to find.
        checkoutRunId: null,
        executionRunId: input.executionRunId ?? null,
        executionLockedAt: input.executionRunId ? new Date() : null,
      });
      return issueId;
    }

    // Closed an hour ago, with a user comment on either side of the close.
    async function seedMentionAroundClose(input: {
      status: "done" | "cancelled";
      comment: "before" | "after";
      executionRunId?: string;
      unassigned?: boolean;
      companyId: string;
      agentId: string;
    }) {
      const closedAt = new Date(Date.now() - 60 * 60 * 1000);
      const mentionedAgentId = randomUUID();
      await db.insert(agents).values({
        id: mentionedAgentId,
        companyId: input.companyId,
        name: "Mentioned Coder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      const issueId = await seedLocklessIssue({ ...input, closedAt });
      const commentId = await seedIssueComment({
        companyId: input.companyId,
        issueId,
        createdAt: new Date(closedAt.getTime() + (input.comment === "before" ? -60_000 : 60_000)),
      });
      const wakeId = await seedDeferredWake({
        companyId: input.companyId,
        agentId: mentionedAgentId,
        issueId,
        reason: "issue_comment_mentioned",
        requestedByActorType: "user",
        wakeCommentIds: [commentId],
      });
      return { issueId, wakeId, mentionedAgentId };
    }

    const runsFor = (agentId: string) =>
      db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, agentId));

    for (const status of ["done", "cancelled"] as const) {
      for (const comment of ["before", "after"] as const) {
        const expected = comment === "before" ? status : "todo";

        it(`drain: a mention ${comment} the close leaves a ${status} issue ${expected} and is delivered (BLO-65061)`, async () => {
          const { companyId, agentId } = await seed();
          const seeded = await seedMentionAroundClose({ companyId, agentId, status, comment });

          const result = await drainSweep().sweepStaleIssueLocks();

          expect(result.drainedDeferredWakePromotionWakeIds).toEqual([seeded.wakeId]);
          expect((await readIssue(seeded.issueId))?.status).toBe(expected);
          expect(await runsFor(seeded.mentionedAgentId)).toHaveLength(1);
        });

        it(`promoter: a mention ${comment} the close leaves a ${status} issue ${expected} and is delivered (BLO-65061)`, async () => {
          const { companyId, agentId, runningRunId } = await seed();
          const seeded = await seedMentionAroundClose({
            companyId,
            agentId,
            status,
            comment,
            executionRunId: runningRunId,
          });

          await drainSweep().cancelRun(runningRunId);

          expect((await readWake(seeded.wakeId))?.status).toBe("queued");
          expect((await readIssue(seeded.issueId))?.status).toBe(expected);
          expect(await runsFor(seeded.mentionedAgentId)).toHaveLength(1);
        });
      }
    }

    it.each(["drain", "promoter"])(
      "%s: a mention before the close reopens an unassigned issue the mentioned agent can close again (BLO-65061)",
      async (path) => {
        const { companyId, agentId, runningRunId } = await seed();
        const seeded = await seedMentionAroundClose({
          companyId,
          agentId,
          status: "done",
          comment: "before",
          unassigned: true,
          executionRunId: path === "promoter" ? runningRunId : undefined,
        });

        if (path === "promoter") await drainSweep().cancelRun(runningRunId);
        else await drainSweep().sweepStaleIssueLocks();

        expect((await readIssue(seeded.issueId))?.status).toBe("todo");
        expect(await runsFor(seeded.mentionedAgentId)).toHaveLength(1);
      },
    );

    const readWake = (wakeId: string) =>
      db
        .select({
          status: agentWakeupRequests.status,
          error: agentWakeupRequests.error,
          reason: agentWakeupRequests.reason,
        })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeId))
        .then((rows) => rows[0] ?? null);

    const readIssue = (issueId: string) =>
      db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);

    it("promotes a lockless deferred wake and attributes the promotion to the drain", async () => {
      const { companyId, agentId } = await seed();
      const issueId = await seedLocklessIssue({ companyId, agentId });
      const wakeId = await seedDeferredWake({ companyId, agentId, issueId });

      const result = await drainSweep().sweepStaleIssueLocks();

      // Attributable by the drain's own emitted evidence. A row merely leaving
      // `deferred_issue_execution` proves nothing while
      // releaseIssueExecutionAndPromote could equally have caused it — and here
      // there is no run to finalize, which is exactly the point.
      expect(result.drainedDeferredWakePromotions).toBe(1);
      expect(result.drainedDeferredWakePromotionWakeIds).toEqual([wakeId]);
      expect(result.drainedDeferredWakeCancellations).toBe(0);

      const wake = await readWake(wakeId);
      expect(wake?.status).toBe("cancelled");
      expect(wake?.error).toContain("lockless drain");

      // Re-entered through the live entry point rather than hand-promoted, so a
      // real run exists for the issue.
      const queued = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`);
      expect(queued).toHaveLength(1);
    });

    it("cancels a lockless deferred wake whose issue has an unresolved blocker", async () => {
      const { companyId, agentId } = await seed();
      const issueId = await seedLocklessIssue({ companyId, agentId });
      const blockerId = randomUUID();
      await db.insert(issues).values({
        id: blockerId,
        companyId,
        title: "Blocker",
        status: "todo",
        priority: "high",
      });
      await db.insert(issueRelations).values({
        companyId,
        issueId: blockerId,
        relatedIssueId: issueId,
        type: "blocks",
      });
      const wakeId = await seedDeferredWake({ companyId, agentId, issueId });

      const result = await drainSweep().sweepStaleIssueLocks();

      // A policy choice, not a forced one — promoting would write a durable
      // dep-blocked park rather than re-queueing into suppression. What the
      // cancel avoids is this drain re-selecting the row and minting a fresh
      // park every pass, because `enqueueWakeup` returns `null` for a park and
      // a decline alike. Grounds in full at the arm.
      expect(result.drainedDeferredWakeCancellations).toBe(1);
      expect(result.drainedDeferredWakeCancellationWakeIds).toEqual([wakeId]);
      expect(result.drainedDeferredWakePromotions).toBe(0);
      expect((await readWake(wakeId))?.error).toContain("dependency blocker");

      const queued = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`);
      expect(queued).toHaveLength(0);
    });

    it("cancels a system wake on a closed issue but keeps one that can reopen it", async () => {
      const { companyId, agentId } = await seed();
      const closedIssueId = await seedLocklessIssue({ companyId, agentId, status: "done" });
      const reopenableIssueId = await seedLocklessIssue({
        companyId,
        agentId,
        status: "done",
      });
      const systemWakeId = await seedDeferredWake({
        companyId,
        agentId,
        issueId: closedIssueId,
        reason: "scheduled_retry",
        requestedByActorType: "system",
      });
      // A human follow-up: a comment with no authoring run. Both the
      // comment-referenced and the not-self-authored conjuncts need this to be
      // a real row — a wake naming no resolvable comment is not reopen-eligible.
      const humanCommentId = await seedIssueComment({
        companyId,
        issueId: reopenableIssueId,
      });
      const reopenWakeId = await seedDeferredWake({
        companyId,
        agentId,
        issueId: reopenableIssueId,
        reason: "issue_reopened_via_comment",
        requestedByActorType: "user",
        wakeCommentIds: [humanCommentId],
      });

      const result = await drainSweep().sweepStaleIssueLocks();

      // Not a blanket terminal cancel: releaseIssueExecutionAndPromote reopens a
      // closed issue for a human or comment-reopen wake, and cancelling those
      // would destroy the one wake class whose purpose is reviving closed work.
      expect(result.drainedDeferredWakeCancellationWakeIds).toEqual([systemWakeId]);
      expect((await readWake(systemWakeId))?.error).toContain("cannot reopen it");
      expect(result.drainedDeferredWakePromotionWakeIds).toEqual([reopenWakeId]);

      // The arm's whole purpose. Promoting without this delivers the wake
      // against an issue still `done` — the agent wakes on closed work with no
      // reopen in context, and the deferred row is retired anyway, so the wake
      // is consumed without reviving anything. Asserting only the wake-id
      // bookkeeping above cannot see that.
      expect((await readIssue(reopenableIssueId))?.status).toBe("todo");
      expect((await readIssue(closedIssueId))?.status).toBe("done");

      // The reopen is attributable to the drain, not to a finalizing run —
      // there is none, which is the condition this drain exists to repair.
      const reopenActivity = await db
        .select({ details: activityLog.details, runId: activityLog.runId })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.action, "issue.updated"),
            eq(activityLog.entityId, reopenableIssueId),
            // Scoped to the drain's own row rather than to every `issue.updated`
            // on this issue. `issuesSvc.update` logging one of its own would
            // make the length assertion below fail for a reason that has nothing
            // to do with the drain — an invariant of a service this test does
            // not own.
            sql`${activityLog.details} ->> 'source' = 'lockless_deferred_wake_drain'`,
          ),
        );
      expect(reopenActivity).toHaveLength(1);
      expect(reopenActivity[0]?.runId).toBeNull();
      expect(reopenActivity[0]?.details).toMatchObject({
        reopened: true,
        reopenedFrom: "done",
        source: "lockless_deferred_wake_drain",
      });

      // The promoted run carries the reopen in its context, as the steady-state
      // promoter's `promotedContextSeed.reopenedFrom` does.
      const promotedRun = await db
        .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
        .from(heartbeatRuns)
        .where(sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${reopenableIssueId}`);
      expect(promotedRun).toHaveLength(1);
      expect(
        (promotedRun[0]?.contextSnapshot as Record<string, unknown> | null)?.reopenedFrom,
      ).toBe("done");
    });

    it("cancels a terminal wake whose only comment is the waking agent's own (BLO-23206 shape)", async () => {
      const { companyId, agentId, failedRunId } = await seed();
      const issueId = await seedLocklessIssue({ companyId, agentId, status: "done" });
      // Local-CLI agents post under *user* auth, so this arrives indistinguishable
      // from a human follow-up on every field except the comment's authoring run.
      const selfCommentId = await seedIssueComment({
        companyId,
        issueId,
        createdByRunId: failedRunId,
      });
      const selfWakeId = await seedDeferredWake({
        companyId,
        agentId,
        issueId,
        reason: "issue_comment_added",
        requestedByActorType: "user",
        wakeCommentIds: [selfCommentId],
      });

      const result = await drainSweep().sweepStaleIssueLocks();

      // The `user` actor type alone would have made this reopen-eligible, which
      // is what re-queues an agent onto the issue its own run just closed.
      expect(result.drainedDeferredWakeCancellationWakeIds).toEqual([selfWakeId]);
      expect((await readIssue(issueId))?.status).toBe("done");
    });

    it("does not let a self-authored comment vouch for an unresolved sibling id in the same wake", async () => {
      const { companyId, agentId, failedRunId } = await seed();
      const issueId = await seedLocklessIssue({ companyId, agentId, status: "done" });
      const selfCommentId = await seedIssueComment({
        companyId,
        issueId,
        createdByRunId: failedRunId,
      });
      // A deleted comment: the id resolves to no row. Alone it reads as
      // reopen-eligible; batched beside a self-authored id it must too.
      const vanishedCommentId = randomUUID();
      const wakeId = await seedDeferredWake({
        companyId,
        agentId,
        issueId,
        reason: "issue_comment_added",
        requestedByActorType: "user",
        wakeCommentIds: [selfCommentId, vanishedCommentId],
      });

      const result = await drainSweep().sweepStaleIssueLocks();

      expect(result.drainedDeferredWakeCancellationWakeIds).toEqual([]);
      expect(result.drainedDeferredWakePromotionWakeIds).toEqual([wakeId]);
      expect((await readIssue(issueId))?.status).toBe("todo");
    });

    it("records a drained promotion as promoted, not as the deferral it carried", async () => {
      const { companyId, agentId } = await seed();
      const issueId = await seedLocklessIssue({ companyId, agentId });
      await seedDeferredWake({ companyId, agentId, issueId });

      await drainSweep().sweepStaleIssueLocks();

      // The deferral insert hardcodes `issue_execution_deferred`. Carrying that
      // forward left a drained wake indistinguishable from a fresh deferral in
      // the table, against the attributability this drain is built around.
      const promoted = await db
        .select({ reason: agentWakeupRequests.reason })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.status, "queued"),
          ),
        );
      expect(promoted).toHaveLength(1);
      expect(promoted[0]?.reason).toBe("issue_execution_promoted");
    });

    it("leaves a deferred wake alone while the issue still holds an execution lock", async () => {
      const { companyId, agentId, runningRunId } = await seed();
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Live holder",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        executionRunId: runningRunId,
        executionLockedAt: new Date(),
      });
      const wakeId = await seedDeferredWake({ companyId, agentId, issueId });

      const result = await drainSweep().sweepStaleIssueLocks();

      // The existing lock-clearing pass owns this row; the drain must not race
      // it or force a run past a live holder.
      expect(result.drainedDeferredWakePromotions).toBe(0);
      expect(result.drainedDeferredWakeCancellations).toBe(0);
      expect((await readWake(wakeId))?.status).toBe("deferred_issue_execution");
    });

    it("leaves a wake younger than the quiet period, then drains it once it ages", async () => {
      const { companyId, agentId } = await seed();
      const issueId = await seedLocklessIssue({ companyId, agentId });
      const wakeId = await seedDeferredWake({
        companyId,
        agentId,
        issueId,
        // Inside the window where a finalizer's own promotion loop is the
        // expected promoter; acting here would race the steady-state path.
        requestedAt: new Date(Date.now() - 60 * 1000),
      });

      const heartbeat = drainSweep();
      expect((await heartbeat.sweepStaleIssueLocks()).drainedDeferredWakePromotions).toBe(0);
      expect((await readWake(wakeId))?.status).toBe("deferred_issue_execution");

      await db
        .update(agentWakeupRequests)
        .set({ requestedAt: new Date(Date.now() - LOCKLESS_DEFERRED_WAKE_MIN_AGE_MS - 60_000) })
        .where(eq(agentWakeupRequests.id, wakeId));

      expect((await heartbeat.sweepStaleIssueLocks()).drainedDeferredWakePromotionWakeIds)
        .toEqual([wakeId]);
    });

    it("does not reopen a closed issue when the assignee cannot be invoked", async () => {
      const { companyId, agentId } = await seed();
      const issueId = await seedLocklessIssue({ companyId, agentId, status: "done" });
      const humanCommentId = await seedIssueComment({ companyId, issueId });
      const wakeId = await seedDeferredWake({
        companyId,
        agentId,
        issueId,
        // Reopen-eligible on every conjunct, so the ONLY thing standing between
        // this row and a `done` -> `todo` write is the invokability gate.
        reason: "issue_reopened_via_comment",
        requestedByActorType: "user",
        wakeCommentIds: [humanCommentId],
      });
      await db
        .update(agents)
        .set({ status: "paused" })
        .where(eq(agents.id, agentId));

      const heartbeat = drainSweep();
      const first = await heartbeat.sweepStaleIssueLocks();

      // The reopen used to run ABOVE this gate, so pass 1 wrote the issue to
      // `todo` and then skipped — and pass 2 saw a non-terminal issue, took the
      // ordinary promote path, and skipped again. Net: closed work silently
      // reopened, the wake that justified reopening never delivered, and the row
      // still stranded. Both halves have to hold, so assert both.
      expect(first.drainedDeferredWakePromotions).toBe(0);
      expect(first.drainedDeferredWakeCancellations).toBe(0);
      expect((await readIssue(issueId))?.status).toBe("done");
      expect((await readWake(wakeId))?.status).toBe("deferred_issue_execution");

      // Skipping is a real verb, but it holds a batch slot, so it is reported
      // rather than silent: zero promotions and zero cancellations otherwise
      // read identically to "nothing to drain".
      expect(first.drainedDeferredWakeSkips).toBe(1);
      expect(first.drainedDeferredWakeSkippedWakeIds).toEqual([wakeId]);

      // Stable across passes — not reopened on the second one either.
      const second = await heartbeat.sweepStaleIssueLocks();
      expect(second.drainedDeferredWakeSkippedWakeIds).toEqual([wakeId]);
      expect((await readIssue(issueId))?.status).toBe("done");

      // And it drains for real once the seat comes back, so the gate defers the
      // reopen rather than permanently refusing it.
      await db
        .update(agents)
        .set({ status: "active" })
        .where(eq(agents.id, agentId));

      const third = await heartbeat.sweepStaleIssueLocks();
      expect(third.drainedDeferredWakePromotionWakeIds).toEqual([wakeId]);
      expect(third.drainedDeferredWakeSkips).toBe(0);
      expect((await readIssue(issueId))?.status).toBe("todo");
    });

    it("still retires both cancel arms behind a paused assignee, rather than skipping them", async () => {
      const { companyId, agentId } = await seed();

      // Arm 1: an unresolved dependency edge.
      const blockedIssueId = await seedLocklessIssue({ companyId, agentId });
      const blockerId = randomUUID();
      await db.insert(issues).values({
        id: blockerId,
        companyId,
        title: "Blocker",
        status: "todo",
        priority: "high",
      });
      await db.insert(issueRelations).values({
        companyId,
        issueId: blockerId,
        relatedIssueId: blockedIssueId,
        type: "blocks",
      });
      const blockedWakeId = await seedDeferredWake({
        companyId,
        agentId,
        issueId: blockedIssueId,
      });

      // Arm 2: a closed issue whose wake cannot reopen it.
      const closedIssueId = await seedLocklessIssue({ companyId, agentId, status: "done" });
      const closedWakeId = await seedDeferredWake({ companyId, agentId, issueId: closedIssueId });

      await db
        .update(agents)
        .set({ status: "paused" })
        .where(eq(agents.id, agentId));

      const result = await drainSweep().sweepStaleIssueLocks();

      // The invokability gate sits BELOW both cancel arms on purpose, and
      // nothing else pins that. Hoisting it above them — which is the ordering
      // a reader following "match the promoter" would reach for — leaves every
      // other case in this describe green while turning both of these into
      // skips, re-creating in the two arms that drain cleanly the exact batch
      // starvation the gate exists to bound. Each arm decides on a fact about
      // the row that is true whatever the assignee's state, so a paused seat
      // must not hold either one.
      expect(result.drainedDeferredWakeCancellations).toBe(2);
      expect([...result.drainedDeferredWakeCancellationWakeIds].sort()).toEqual(
        [blockedWakeId, closedWakeId].sort(),
      );
      expect(result.drainedDeferredWakeSkips).toBe(0);
      expect(result.drainedDeferredWakeSkippedWakeIds).toEqual([]);
      expect((await readWake(blockedWakeId))?.status).toBe("cancelled");
      expect((await readWake(closedWakeId))?.status).toBe("cancelled");

      // Retired, not reopened — the gate is below the cancel arms but still
      // above the only irreversible write.
      expect((await readIssue(closedIssueId))?.status).toBe("done");
    });

    it("is idempotent — a second pass finds nothing left to drain", async () => {
      const { companyId, agentId } = await seed();
      const issueId = await seedLocklessIssue({ companyId, agentId });
      await seedDeferredWake({ companyId, agentId, issueId });

      const heartbeat = drainSweep();
      expect((await heartbeat.sweepStaleIssueLocks()).drainedDeferredWakePromotions).toBe(1);

      const second = await heartbeat.sweepStaleIssueLocks();
      expect(second.drainedDeferredWakePromotions).toBe(0);
      expect(second.drainedDeferredWakeCancellations).toBe(0);
    });
  });
});
