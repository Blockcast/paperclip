import { randomUUID } from "node:crypto";
import { and, eq, lte, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as metricsModule from "../services/metrics.js";
import {
  agents,
  agentWakeupRequests,
  activityLog,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { truncateCompanyScopedTestState } from "./helpers/truncate-company-scoped-test-state.js";
import { CAPACITY_ESCALATION_AFTER_MS, heartbeatService } from "../services/heartbeat.js";
import {
  CCROTATE_CAPACITY_MAX_PARK_MS,
  CCROTATE_CAPACITY_PARK_JITTER_RATIO,
} from "../services/ccrotate-capacity-retry.js";
import type {
  PenstockAvailabilityGate,
  PenstockAvailabilityGateCheckInput,
  PenstockAvailabilityGateResult,
} from "../services/penstock-availability-gate.js";

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => ({ track: vi.fn() }),
}));

vi.mock("../services/metrics.js", async () => {
  const actual = await vi.importActual<typeof import("../services/metrics.js")>("../services/metrics.js");
  return { ...actual, recordCcrotateCapacityDeferred: vi.fn(actual.recordCcrotateCapacityDeferred) };
});

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return { ...actual, trackAgentFirstHeartbeat: vi.fn() };
});

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        summary: "ok",
        resultJson: {},
        provider: "test",
        model: "test-model",
      })),
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres ccrotate capacity retry tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

/**
 * Deterministic Penstock availability gate that always defers with a fixed
 * resumeAt. Capacity gating now runs entirely through the Penstock gate; the
 * defer path still persists `scheduledRetryReason: "ccrotate_capacity"` and the
 * `ccrotate_capacity_exhausted` escalation origin (stable persisted contract).
 */
function denyingGate(resumeAt: Date | null): PenstockAvailabilityGate {
  return {
    async checkAdapter(_input: PenstockAvailabilityGateCheckInput): Promise<PenstockAvailabilityGateResult> {
      return {
        allow: false,
        provider: "anthropic",
        reason: "penstock.model_capacity_unavailable",
        model: "claude-test",
        probePath: "capacity",
        resumeAt,
        retryAfterSeconds: null,
      };
    },
    _resetForTesting() {},
  };
}

/**
 * BLO-29494 AC6. Operator-facing escalation prose — the issue that opens on
 * exhaustion AND the comment that closes it — must name Penstock and never the
 * retired ccrotate. Both halves of the lifecycle go through this one guard so
 * they cannot drift apart. A bare substring check is safe: the only value
 * interpolated into that prose is the target ("claude" | "codex"), while the
 * persisted identifiers that deliberately keep the old name (originKind,
 * activity action) are not operator text.
 */
function expectPenstockOperatorProse(text: string, artifact: string) {
  expect(text, `${artifact} names Penstock as the capacity owner`).toContain("Penstock");
  expect(text.toLowerCase(), `${artifact} must not point an operator at ccrotate`).not.toContain("ccrotate");
}

/** Deterministic gate that always allows (capacity recovered). */
function allowingGate(): PenstockAvailabilityGate {
  return {
    async checkAdapter(_input: PenstockAvailabilityGateCheckInput): Promise<PenstockAvailabilityGateResult> {
      return { allow: true };
    },
    _resetForTesting() {},
  };
}

function denyingGateAtBarrier(expectedChecks: number): PenstockAvailabilityGate {
  let checks = 0;
  let release!: () => void;
  const allChecked = new Promise<void>((resolve) => {
    release = resolve;
  });

  return {
    async checkAdapter(): Promise<PenstockAvailabilityGateResult> {
      checks += 1;
      if (checks === expectedChecks) release();
      await allChecked;
      return {
        allow: false,
        provider: "anthropic",
        reason: "penstock.model_capacity_unavailable",
        model: "claude-sonnet-5[1m]",
        probePath: "capacity",
        resumeAt: new Date("2026-07-14T11:00:00.000Z"),
        retryAfterSeconds: 300,
      };
    },
    _resetForTesting() {},
  };
}

/**
 * Deferring gate that advertises a `Retry-After` in seconds, deriving `resumeAt`
 * from it the way penstock does. `denyingGate` pins `retryAfterSeconds: null`,
 * which cannot express the BLO-24011 incident — the whole point of that row is
 * the advertised seconds figure sitting beside a contradictory park.
 */
function denyingGateWithRetryAfter(retryAfterSeconds: number): PenstockAvailabilityGate {
  return {
    async checkAdapter(_input: PenstockAvailabilityGateCheckInput): Promise<PenstockAvailabilityGateResult> {
      return {
        allow: false,
        provider: "anthropic",
        reason: "penstock.model_capacity_unavailable",
        model: "claude-sonnet-5[1m]",
        probePath: "capacity",
        resumeAt: new Date(Date.now() + retryAfterSeconds * 1000),
        retryAfterSeconds,
      };
    },
    _resetForTesting() {},
  };
}

describeEmbeddedPostgres("heartbeat ccrotate capacity-defer → scheduled retry", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-ccrotate-capacity-retry-");
    db = createDb(tempDb.connectionString);
  });

  afterEach(async () => {
    await truncateCompanyScopedTestState(db);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedAgent(
    adapterType: string = "claude_local",
  ): Promise<{ companyId: string; agentId: string }> {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ClaudeCoder",
      role: "engineer",
      status: "active",
      adapterType,
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    return { companyId, agentId };
  }

  async function seedCapacityPark(input: {
    companyId: string;
    agentId: string;
    taskKey: string;
    issueId?: string;
    scheduledRetryReason?: string;
  }): Promise<{ runId: string; wakeupRequestId: string }> {
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const contextSnapshot = {
      taskKey: input.taskKey,
      ...(input.issueId ? { issueId: input.issueId, taskId: input.issueId } : {}),
    };
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId: input.companyId,
      agentId: input.agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "provider_capacity_exhausted",
      payload: contextSnapshot,
      status: "scheduled",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "scheduled_retry",
      scheduledRetryAt: new Date(Date.now() + 60 * 60 * 1000),
      scheduledRetryAttempt: 3,
      scheduledRetryReason: input.scheduledRetryReason ?? "ccrotate_capacity",
      wakeupRequestId,
      contextSnapshot,
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId: runId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    return { runId, wakeupRequestId };
  }

  function manualWake(taskKey: string, issueId?: string) {
    return {
      source: "on_demand" as const,
      triggerDetail: "manual" as const,
      reason: "manual_operator_wake",
      requestedByActorType: "user" as const,
      requestedByActorId: "operator",
      payload: {
        taskKey,
        ...(issueId ? { issueId, taskId: issueId } : {}),
      },
      contextSnapshot: {
        taskKey,
        ...(issueId ? { issueId, taskId: issueId } : {}),
      },
    };
  }

  it("cancels an unscoped capacity park and queues a fresh manual wake", async () => {
    const { companyId, agentId } = await seedAgent();
    const taskKey = "agent:claude-capacity-reprobe";
    const parked = await seedCapacityPark({ companyId, agentId, taskKey });
    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: allowingGate(),
      skipQueuedRunDispatch: true,
    });

    const freshRun = await heartbeat.wakeup(agentId, manualWake(taskKey));

    expect(freshRun).not.toBeNull();
    expect(freshRun?.id).not.toBe(parked.runId);
    expect(freshRun?.status).toBe("queued");

    const oldRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, parked.runId))
      .then((rows) => rows[0] ?? null);
    expect(oldRun).toMatchObject({
      status: "cancelled",
      errorCode: "manual_capacity_reprobe",
      scheduledRetryReason: "ccrotate_capacity",
    });

    const oldWakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, parked.wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(oldWakeup?.status).toBe("cancelled");

    const lifecycleEvent = await db
      .select()
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, parked.runId))
      .then((rows) => rows.find((row) => row.message === "Provider-capacity retry superseded by an explicit manual wake"));
    expect(lifecycleEvent).toMatchObject({ eventType: "lifecycle", level: "info" });

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.runId, parked.runId))
      .then((rows) => rows.find((row) => row.action === "heartbeat.capacity_retry_superseded_by_manual_wake"));
    expect(activity).toMatchObject({
      actorType: "user",
      actorId: "operator",
      entityType: "heartbeat_run",
      entityId: parked.runId,
    });
  });

  it("releases issue ownership while retaining checkout promotion for a fresh replacement", async () => {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    const taskKey = "issue:capacity-reprobe";
    const parked = await seedCapacityPark({ companyId, agentId, taskKey, issueId });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Capacity parked issue",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: parked.runId,
      executionRunId: parked.runId,
      executionAgentNameKey: "claudecoder",
      executionLockedAt: new Date(),
      checkoutRestoreStatus: "todo",
    });
    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: allowingGate(),
      skipQueuedRunDispatch: true,
    });

    const freshRun = await heartbeat.wakeup(agentId, manualWake(taskKey, issueId));

    expect(freshRun).not.toBeNull();
    expect(freshRun?.status).toBe("queued");
    const issue = await db
      .select({
        status: issues.status,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        checkoutRestoreStatus: issues.checkoutRestoreStatus,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue).toEqual({
      status: "in_progress",
      checkoutRunId: null,
      executionRunId: null,
      checkoutRestoreStatus: "todo",
    });
  });

  it("does not cancel a sibling issue's capacity park that shares the task key", async () => {
    const { companyId, agentId } = await seedAgent();
    const sharedTaskKey = "shared:legacy-task-key";
    const targetIssueId = randomUUID();
    const siblingIssueId = randomUUID();
    const targetPark = await seedCapacityPark({
      companyId,
      agentId,
      taskKey: sharedTaskKey,
      issueId: targetIssueId,
    });
    const siblingPark = await seedCapacityPark({
      companyId,
      agentId,
      taskKey: sharedTaskKey,
    });
    await db.insert(issues).values([
      {
        id: targetIssueId,
        companyId,
        title: "Target capacity parked issue",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        executionRunId: targetPark.runId,
      },
      {
        id: siblingIssueId,
        companyId,
        title: "Sibling capacity parked issue",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        executionRunId: siblingPark.runId,
      },
    ]);
    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: allowingGate(),
      skipQueuedRunDispatch: true,
    });

    const freshRun = await heartbeat.wakeup(agentId, manualWake(sharedTaskKey, targetIssueId));

    expect(freshRun?.status).toBe("queued");
    const [target, sibling] = await Promise.all([
      db
        .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, targetPark.runId))
        .then((rows) => rows[0] ?? null),
      db
        .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, siblingPark.runId))
        .then((rows) => rows[0] ?? null),
    ]);
    expect(target).toEqual({ status: "cancelled", errorCode: "manual_capacity_reprobe" });
    expect(sibling).toEqual({ status: "scheduled_retry", errorCode: null });
  });

  it("coalesces concurrent manual capacity re-probes into one queued replacement", async () => {
    const { companyId, agentId } = await seedAgent();
    const taskKey = "agent:concurrent-capacity-reprobe";
    const parked = await seedCapacityPark({ companyId, agentId, taskKey });
    const first = heartbeatService(db, {
      penstockAvailabilityGate: allowingGate(),
      skipQueuedRunDispatch: true,
    });
    const secondDb = createDb(tempDb!.connectionString);
    const second = heartbeatService(secondDb, {
      penstockAvailabilityGate: allowingGate(),
      skipQueuedRunDispatch: true,
    });

    const [firstRun, secondRun] = await Promise.all([
      first.wakeup(agentId, manualWake(taskKey)),
      second.wakeup(agentId, manualWake(taskKey)),
    ]);

    expect(firstRun).not.toBeNull();
    expect(secondRun).not.toBeNull();
    expect(firstRun?.id).toBe(secondRun?.id);
    const runs = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toEqual(expect.arrayContaining([
      { id: parked.runId, status: "cancelled", errorCode: "manual_capacity_reprobe" },
      expect.objectContaining({ id: firstRun?.id, status: "queued", errorCode: null }),
    ]));
    expect(runs.filter((run) => run.status === "queued")).toHaveLength(1);
  });

  it("leaves non-capacity scheduled retries unchanged and coalesces manual wakes", async () => {
    const { companyId, agentId } = await seedAgent();
    const taskKey = "agent:transient-retry";
    const parked = await seedCapacityPark({
      companyId,
      agentId,
      taskKey,
      scheduledRetryReason: "transient_failure",
    });
    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: allowingGate(),
      skipQueuedRunDispatch: true,
    });

    const result = await heartbeat.wakeup(agentId, manualWake(taskKey));

    expect(result?.id).toBe(parked.runId);
    const run = await db
      .select({ status: heartbeatRuns.status, reason: heartbeatRuns.scheduledRetryReason })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, parked.runId))
      .then((rows) => rows[0] ?? null);
    expect(run).toEqual({ status: "scheduled_retry", reason: "transient_failure" });
    const coalescedWake = await db
      .select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "coalesced")))
      .then((rows) => rows[0] ?? null);
    expect(coalescedWake).toEqual({ status: "coalesced", runId: parked.runId });
  });

  it("coalesces concurrent capacity deferrals for one task across service instances", async () => {
    const { agentId } = await seedAgent();
    const taskKey = "pr_review:blockcast/linux-amt:123";
    const penstockAvailabilityGate = denyingGateAtBarrier(2);
    const firstApi = heartbeatService(db, {
      penstockAvailabilityGate,
      skipQueuedRunDispatch: true,
    });
    const secondDb = createDb(tempDb!.connectionString);
    const secondApi = heartbeatService(secondDb, {
      penstockAvailabilityGate,
      skipQueuedRunDispatch: true,
    });
    const wake = {
      source: "automation" as const,
      triggerDetail: "system",
      reason: "github_pr_opened",
      payload: { taskKey, deliveryId: "same-github-delivery" },
      contextSnapshot: {
        taskKey,
        reviewKind: "pr_review",
        wakeReason: "github_pr_opened",
        githubDeliveryId: "same-github-delivery",
      },
    };

    await Promise.all([
      firstApi.wakeup(agentId, wake),
      secondApi.wakeup(agentId, wake),
    ]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    const wakeups = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: "scheduled_retry",
      scheduledRetryReason: "ccrotate_capacity",
      wakeupRequestId: null,
    });
    expect(runs[0]?.contextSnapshot).toMatchObject({ taskKey });
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toMatchObject({
      status: "coalesced",
      runId: runs[0]?.id,
    });
  });

  it("schedules a capacity retry instead of dropping the wake when the gate defers", async () => {
    const { agentId } = await seedAgent();
    // BLO-23438: the deferral clock is now real `now`, and an advertised reset
    // is honoured only while it sits inside CCROTATE_CAPACITY_MAX_PARK_MS — so
    // this fixture must be a *near-future* instant rather than a hardcoded past
    // date, which the clamp would (correctly) discard as telling us nothing.
    // Leave enough room above the 60s minimum park for the async wake path to
    // finish before the resolver samples its own clock. At exactly the floor,
    // that elapsed time can move the floor-based retry past this assertion's
    // upper bound even though the resolver is behaving correctly.
    const resumeDelayMs = 90_000;
    const resumeAt = new Date(Date.now() + resumeDelayMs);
    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(resumeAt),
      skipQueuedRunDispatch: true,
    });

    await heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
    });

    const retryRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((rows) => rows[0] ?? null);

    expect(retryRun, "a heartbeatRuns row should be created instead of dropping the wake").not.toBeNull();
    expect(retryRun?.status).toBe("scheduled_retry");
    // An in-ceiling reset is honoured as a floor, plus jitter: a cohort denied
    // against one reset must not release in the same instant (BLO-23438).
    const scheduledMs = retryRun!.scheduledRetryAt!.getTime();
    expect(scheduledMs).toBeGreaterThanOrEqual(resumeAt.getTime());
    expect(scheduledMs).toBeLessThanOrEqual(
      resumeAt.getTime() + resumeDelayMs * CCROTATE_CAPACITY_PARK_JITTER_RATIO + 1,
    );
    expect(retryRun?.scheduledRetryReason).toBe("ccrotate_capacity");
    // The rate-limit family + retryNotBefore make the existing bounded-retry
    // backoff honor the park as the floor. That floor is now the instant we
    // actually intend to retry, not the provider's advertised horizon —
    // scheduleBoundedRetryForRun treats retryNotBefore as a floor, so parking a
    // multi-day advertised value there would reinstate the freeze on the next
    // failure of this run.
    const resultJson = (retryRun?.resultJson ?? {}) as Record<string, unknown>;
    expect(resultJson.errorFamily).toBe("rate_limit_exhausted");
    expect(resultJson.retryNotBefore).toBe(retryRun!.scheduledRetryAt!.toISOString());
    // The provider's claim stays legible under its own key.
    expect(resultJson.penstockAdvertisedResumeAt).toBe(resumeAt.toISOString());
    // BLO-29900 AC4, asserted through the real insert path rather than through
    // applyCcrotateCapacityDecision alone: a parked row states which probe
    // denied it, so a 429 from the cheap GET is distinguishable from a 429 the
    // fallback paid provider quota for.
    expect(resultJson.penstockProbePath).toBe("capacity");

    // The wake is NOT recorded as a terminal `skipped` drop.
    const skipped = await db
      .select()
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "skipped")))
      .then((rows) => rows[0] ?? null);
    expect(skipped, "the capacity defer must not terminally drop the wake as skipped").toBeNull();
  });

  // BLO-23995: four heartbeat suites injected their gate under the key
  // `penstockGate`, which is not a field on HeartbeatServiceOptions. TypeScript
  // drops an excess property and vitest transpiles without type checking, so
  // those gates were silently never injected and the suites ran against the
  // production default. This pins the wiring for the adapter the real gate
  // actually probes.
  it("consults the injected gate for a claude_k8s dispatch", async () => {
    const { agentId } = await seedAgent("claude_k8s");
    const probedAdapterTypes: string[] = [];
    const inner = denyingGate(new Date(Date.now() + 90_000));
    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: {
        ...inner,
        async checkAdapter(input: PenstockAvailabilityGateCheckInput) {
          probedAdapterTypes.push(input.adapterType);
          return inner.checkAdapter(input);
        },
      },
      skipQueuedRunDispatch: true,
    });

    await heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
    });

    // Injected, not the production default: the default gate fails open for an
    // adapterConfig carrying no penstock capacity URL, so a misspelled option
    // key dispatches the wake instead of parking it and leaves this empty.
    expect(probedAdapterTypes).toEqual(["claude_k8s"]);
    const row = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(row?.status).toBe("scheduled_retry");
    expect(row?.scheduledRetryReason).toBe("ccrotate_capacity");
  });

  it("clamps a multi-day advertised reset so no run parks past the 24h ceiling", async () => {
    // Reproduces the BLO-23438 incident through the real persistence path, not
    // just the resolver: on 2026-08-08 penstock answered a capacity denial with
    // retry_after_seconds 449933 (~5.2 days) and the scheduler stored it
    // verbatim, parking ~76 runs to 2026-08-14 at scheduledRetryAttempt 0.
    const { agentId } = await seedAgent();
    const advertised = new Date(Date.now() + 449_933 * 1000);
    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(advertised),
      skipQueuedRunDispatch: true,
    });

    await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system" });

    const row = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((rows) => rows[0] ?? null);

    expect(row?.status).toBe("scheduled_retry");
    const parkMs = row!.scheduledRetryAt!.getTime() - Date.now();
    // The acceptance criterion, asserted against what actually reaches the DB.
    expect(parkMs).toBeLessThan(24 * 60 * 60 * 1000);
    expect(parkMs).toBeGreaterThan(0);

    // A clamped park must stay legible from the row alone: the horizon we
    // declined, and the provider's original claim, both survive.
    const resultJson = (row?.resultJson ?? {}) as Record<string, unknown>;
    expect(resultJson.penstockCapacityParkClampedFrom).toBe(advertised.toISOString());
    expect(resultJson.penstockAdvertisedResumeAt).toBe(advertised.toISOString());
    // retryNotBefore is a *floor* for scheduleBoundedRetryForRun, so it must
    // carry the clamped instant — leaving the 5-day value here would reinstate
    // the freeze on this run's next failure.
    expect(resultJson.retryNotBefore).toBe(row!.scheduledRetryAt!.toISOString());
  });

  /**
   * BLO-28919. `transient_failure` is the DEFAULT `retryReason` of
   * `scheduleBoundedRetryForRun`, so a provider capacity denial whose reset
   * arrived as prose lands under that label carrying a capacity floor. Measured
   * 2026-08-19: 484 of 700 fleet parks, p50 4.6h, p90 == max == exactly 24h.
   *
   * The promotion-time capacity re-probe used to key on the REASON, so those
   * rows were promoted straight to `queued` with no re-probe at all. That is
   * what made shortening their horizon unsafe: promotion does not run the
   * wake-time penstock gate (`promoteDueScheduledRetries` reads
   * `scheduled_retry` rows directly and never enters `wakeup()`), so a shorter
   * park without this branch would burn a paid dispatch per hop into a pool
   * that is still empty — BLO-24011 inverted.
   *
   * These two cases pin both halves of the split: the capacity-driven park is
   * captured and relabelled, and a genuinely hintless transient park is not.
   */
  it("re-probes and relabels a capacity park that was labelled transient_failure", async () => {
    const { companyId, agentId } = await seedAgent();
    const due = new Date("2026-04-20T03:00:00.000Z");
    const runId = randomUUID();
    // Exactly the shape CEO's run 0b6f4d4f produced: the capacity family, a
    // prose-parsed floor, and the scheduler's defaulted transient label.
    const advertised = new Date(due.getTime() + 16_763 * 1000);
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "scheduled_retry",
      scheduledRetryReason: "transient_failure",
      scheduledRetryAt: due,
      scheduledRetryAttempt: 1,
      errorCode: "rate_limit_exhausted",
      resultJson: {
        errorFamily: "rate_limit_exhausted",
        retryNotBefore: advertised.toISOString(),
      },
      contextSnapshot: { wakeSource: "assignment" },
    });

    const stillExhausted = new Date(due.getTime() + 60_000);
    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(stillExhausted),
      skipQueuedRunDispatch: true,
    });
    const promotion = await heartbeat.promoteDueScheduledRetries(due);

    // The whole point: it is NOT promoted into a closed pool.
    expect(promotion.promoted, "a capacity park must re-probe, not dispatch").toBe(0);

    const row = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);

    expect(row?.status).toBe("scheduled_retry");
    // The AC's labelling criterion: it no longer reads as transient.
    expect(row?.scheduledRetryReason).toBe("ccrotate_capacity");
    expect(row?.scheduledRetryAttempt).toBe(2);
    // And it is re-deferred inside the capacity ceiling, not the 24h backstop.
    const parkMs = row!.scheduledRetryAt!.getTime() - due.getTime();
    expect(parkMs).toBeGreaterThan(0);
    expect(parkMs).toBeLessThanOrEqual(
      CCROTATE_CAPACITY_MAX_PARK_MS * (1 + CCROTATE_CAPACITY_PARK_JITTER_RATIO) + 1,
    );
    // The floor is rewritten to the clamped instant, so this run cannot
    // reinstate the long park on its next failure.
    const resultJson = (row?.resultJson ?? {}) as Record<string, unknown>;
    expect(resultJson.retryNotBefore).toBe(row!.scheduledRetryAt!.toISOString());
    // BLO-29900 AC4 on the *re-defer* write, which is a second, separate call
    // site from the insert above and rewrites the whole decision-key set.
    expect(resultJson.penstockProbePath).toBe("capacity");
  });

  it("leaves a hintless transient_failure park on its own path", async () => {
    // The negative control, and the other half of the census split-check. No
    // capacity family and no floor means nothing for the capacity branch to
    // claim: this park must promote normally rather than being swept into the
    // capacity path and given a 15m re-probe loop it does not need.
    const { companyId, agentId } = await seedAgent();
    const due = new Date("2026-04-20T03:00:00.000Z");
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "scheduled_retry",
      scheduledRetryReason: "transient_failure",
      scheduledRetryAt: due,
      scheduledRetryAttempt: 1,
      errorCode: null,
      resultJson: {},
      contextSnapshot: { wakeSource: "assignment" },
    });

    const heartbeat = heartbeatService(db, {
      // A denying gate proves the branch is not reached: if the hintless park
      // were captured, this gate would defer it instead of promoting.
      penstockAvailabilityGate: denyingGate(new Date(due.getTime() + 60_000)),
      skipQueuedRunDispatch: true,
    });
    const promotion = await heartbeat.promoteDueScheduledRetries(due);

    expect(promotion.promoted).toBe(1);
    const row = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(row?.status).toBe("queued");
    expect(row?.scheduledRetryReason).toBe("transient_failure");
  });

  it("increments the capacity-deferred metric when the penstock gate denies", async () => {
    const { agentId } = await seedAgent();
    const deferredSpy = vi.mocked(metricsModule.recordCcrotateCapacityDeferred);
    deferredSpy.mockClear();

    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(new Date("2026-04-20T03:02:00.000Z")),
      skipQueuedRunDispatch: true,
    });

    await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system" });

    expect(deferredSpy).toHaveBeenCalledOnce();
    expect(deferredSpy).toHaveBeenCalledWith({ adapter: "claude_local", provider: "anthropic" });
  });

  it("schedules with a bounded fallback delay when the gate returns no resumeAt", async () => {
    const { agentId } = await seedAgent();
    const before = Date.now();
    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(null),
      skipQueuedRunDispatch: true,
    });

    await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system" });

    const retryRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((rows) => rows[0] ?? null);

    expect(retryRun?.status).toBe("scheduled_retry");
    // A null resumeAt must NOT strand the row with a null scheduledRetryAt —
    // the sweep claims `scheduledRetryAt <= now`, which never matches null.
    expect(retryRun?.scheduledRetryAt, "null resumeAt must fall back to a bounded delay, not null").not.toBeNull();
    expect(retryRun!.scheduledRetryAt!.getTime()).toBeGreaterThan(before);
  });

  it("promotes the scheduled capacity retry when due and capacity has returned", async () => {
    const { companyId, agentId } = await seedAgent();
    // BLO-23438: near-future so the clamp honours it; the exact stored instant
    // now carries jitter, so drive promotion off the persisted value rather
    // than off the advertised one.
    const resumeAt = new Date(Date.now() + 60_000);
    // Defer with an exhausted gate to create the scheduled_retry row...
    const deferring = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(resumeAt),
      skipQueuedRunDispatch: true,
    });
    await deferring.wakeup(agentId, { source: "assignment", triggerDetail: "system" });

    const parked = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    const dueAt = parked!.scheduledRetryAt!;

    // Before due: still parked.
    const early = await deferring.promoteDueScheduledRetries(new Date(dueAt.getTime() - 1_000));
    expect(early.promoted).toBe(0);

    const escalationId = randomUUID();
    await db.insert(issues).values({
      id: escalationId,
      companyId,
      title: "Penstock capacity exhausted — claude",
      status: "todo",
      priority: "high",
      originKind: "ccrotate_capacity_exhausted",
      originId: "claude",
    });

    // Due + capacity recovered: a fresh instance whose gate now allows promotes it.
    const recovered = heartbeatService(db, {
      penstockAvailabilityGate: allowingGate(),
      skipQueuedRunDispatch: true,
    });
    const promotion = await recovered.promoteDueScheduledRetries(dueAt);
    expect(promotion.promoted).toBe(1);

    const promoted = await db
      .select({
        status: heartbeatRuns.status,
        error: heartbeatRuns.error,
        errorCode: heartbeatRuns.errorCode,
        scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
        scheduledRetryAttempt: heartbeatRuns.scheduledRetryAttempt,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(promoted?.status).toBe("queued");
    expect(promoted).toMatchObject({
      error: null,
      errorCode: null,
      scheduledRetryReason: "ccrotate_capacity",
      scheduledRetryAttempt: 0,
    });

    const closedEscalation = await db
      .select({ status: issues.status, completedAt: issues.completedAt })
      .from(issues)
      .where(eq(issues.id, escalationId))
      .then((rows) => rows[0] ?? null);
    expect(closedEscalation?.status, "recovered pool closes the stale escalation").toBe("done");
    expect(closedEscalation?.completedAt, "closed escalation records completion time").not.toBeNull();

    const recoveryComment = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, escalationId))
      .then((rows) => rows[0] ?? null);
    expectPenstockOperatorProse(recoveryComment?.body ?? "", "recovery close comment");

    // Closing the stale escalation removes it from the partial unique index so
    // a later real outage for the same pool can open a fresh issue.
    await expect(
      db.insert(issues).values({
        id: randomUUID(),
        companyId,
        title: "Penstock capacity exhausted — claude",
        status: "todo",
        priority: "high",
        originKind: "ccrotate_capacity_exhausted",
        originId: "claude",
      }),
    ).resolves.toBeDefined();
  });

  it("re-defers with backoff instead of promoting when capacity is still exhausted at promotion", async () => {
    const { agentId } = await seedAgent();
    // BLO-23438: both instants must be near-future relative to the clock the
    // deferral path now uses, and nextResumeAt must sit inside the park ceiling
    // measured from the promotion `now` for the re-defer to honour it verbatim.
    const resumeAt = new Date(Date.now() + 60_000);
    const nextResumeAt = new Date(resumeAt.getTime() + 5 * 60_000);
    // Same instance keeps denying — at promotion the re-gate must re-defer,
    // not dispatch a run that would immediately 429.
    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(nextResumeAt),
      skipQueuedRunDispatch: true,
    });

    // Seed the scheduled_retry row directly via a deferring wake.
    const seeding = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(resumeAt),
      skipQueuedRunDispatch: true,
    });
    await seeding.wakeup(agentId, { source: "assignment", triggerDetail: "system" });

    const parked = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    const dueAt = parked!.scheduledRetryAt!;

    const deferredSpy = vi.mocked(metricsModule.recordCcrotateCapacityDeferred);
    deferredSpy.mockClear();

    const promotion = await heartbeat.promoteDueScheduledRetries(dueAt);
    expect(promotion.promoted).toBe(0);

    // Re-deferral at promotion must also increment the counter so a sustained
    // stall (all runs re-checking on backoff) remains visible in the metric.
    expect(deferredSpy, "counter fires on re-deferral at promotion").toHaveBeenCalledOnce();
    expect(deferredSpy).toHaveBeenCalledWith({ adapter: "claude_local", provider: "anthropic" });

    const row = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(row?.status, "still exhausted → stays parked as scheduled_retry").toBe("scheduled_retry");
    expect(row?.scheduledRetryAttempt, "attempt is bumped on re-defer").toBe(1);
    // Pushed to the new resumeAt, plus jitter (BLO-23438).
    const rescheduledMs = row!.scheduledRetryAt!.getTime();
    expect(rescheduledMs, "scheduledRetryAt is pushed to the new resumeAt").toBeGreaterThanOrEqual(
      nextResumeAt.getTime(),
    );
    expect(rescheduledMs).toBeLessThanOrEqual(
      nextResumeAt.getTime()
        + (nextResumeAt.getTime() - dueAt.getTime()) * CCROTATE_CAPACITY_PARK_JITTER_RATIO
        + 1,
    );
  });

  it("keeps the run row describing the current denial across a two-gate re-defer", async () => {
    // Replays the BLO-24011 incident end to end. PlatformSREEngineer's run was
    // parked by one denial advertising 3834s (~64 min), then re-deferred at
    // promotion by a *second* denial advertising ~4.6 days. The row that
    // operators read afterwards mixed the two: `penstockRetryAfterSeconds: 3834`
    // and `retryNotBefore: 08:00Z` from the first gate, `scheduledRetryAt` four
    // days out from the second. Two orders of magnitude apart, on attempt 1,
    // with nothing in the row explaining why.
    const INCIDENT_RETRY_AFTER_SECONDS = 3834;
    const PROMOTION_RETRY_AFTER_SECONDS = 395_987;
    const { agentId } = await seedAgent();

    const seeding = heartbeatService(db, {
      penstockAvailabilityGate: denyingGateWithRetryAfter(INCIDENT_RETRY_AFTER_SECONDS),
      skipQueuedRunDispatch: true,
    });
    await seeding.wakeup(agentId, { source: "assignment", triggerDetail: "system" });

    const readRun = async () =>
      db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, agentId))
        .then((rows) => rows[0] ?? null);

    const parked = await readRun();
    const firstResult = (parked?.resultJson ?? {}) as Record<string, unknown>;
    expect(firstResult.penstockRetryAfterSeconds).toBe(INCIDENT_RETRY_AFTER_SECONDS);
    expect(firstResult.retryNotBefore).toBe(parked!.scheduledRetryAt!.toISOString());

    // Second denial, now advertising ~4.6 days, evaluated at promotion time.
    const promoting = heartbeatService(db, {
      penstockAvailabilityGate: denyingGateWithRetryAfter(PROMOTION_RETRY_AFTER_SECONDS),
      skipQueuedRunDispatch: true,
    });
    const promotion = await promoting.promoteDueScheduledRetries(parked!.scheduledRetryAt!);
    expect(promotion.promoted).toBe(0);

    const row = await readRun();
    const result = (row?.resultJson ?? {}) as Record<string, unknown>;
    expect(row?.status).toBe("scheduled_retry");
    expect(row?.scheduledRetryAttempt).toBe(1);

    // AC: attempt 1 never books a multi-day park, however long the provider asks.
    const parkMs = row!.scheduledRetryAt!.getTime() - Date.now();
    expect(parkMs, "attempt 1 must not park for days").toBeLessThan(24 * 60 * 60 * 1000);
    expect(parkMs).toBeGreaterThan(0);

    // AC: the row's own retry floor and its scheduled instant agree, rather than
    // disagreeing by two orders of magnitude. This is the assertion the incident
    // row would have failed.
    expect(result.retryNotBefore).toBe(row!.scheduledRetryAt!.toISOString());
    expect(result.transientRetryNotBefore).toBe(row!.scheduledRetryAt!.toISOString());

    // Every descriptive field now describes the *second* denial. The superseded
    // 3834s figure must be gone, not sitting beside a park it no longer explains.
    expect(result.penstockRetryAfterSeconds).toBe(PROMOTION_RETRY_AFTER_SECONDS);
    expect(result.penstockRetryAfterSeconds).not.toBe(INCIDENT_RETRY_AFTER_SECONDS);
    // ...and the horizon we declined is recorded, so the clamp is legible from
    // the row without reading the scheduler.
    const clampedFrom = result.penstockCapacityParkClampedFrom;
    expect(typeof clampedFrom).toBe("string");
    expect(new Date(clampedFrom as string).getTime()).toBeGreaterThan(
      row!.scheduledRetryAt!.getTime(),
    );
  });

  it("moves expired capacity re-deferrals beyond now so they cannot starve the bounded due scan", async () => {
    const { companyId, agentId } = await seedAgent();
    const due = new Date("2026-04-20T03:02:00.000Z");
    const expiredReset = new Date("2026-04-20T03:01:59.000Z");
    const capacityRows = Array.from({ length: 50 }, (_, index) => ({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "assignment" as const,
      status: "scheduled_retry" as const,
      scheduledRetryReason: "ccrotate_capacity",
      scheduledRetryAt: new Date(expiredReset.getTime() - (50 - index)),
      scheduledRetryAttempt: 0,
      errorCode: "rate_limit_exhausted",
      resultJson: { errorFamily: "rate_limit_exhausted" },
      contextSnapshot: { wakeSource: "assignment" },
    }));
    const targetRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      ...capacityRows,
      {
        id: targetRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "scheduled_retry",
        scheduledRetryReason: "transient_failure",
        scheduledRetryAt: due,
        scheduledRetryAttempt: 1,
        contextSnapshot: { wakeReason: "transient_failure_retry" },
      },
    ]);
    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(expiredReset),
      skipQueuedRunDispatch: true,
    });

    expect(await heartbeat.promoteDueScheduledRetries(due)).toMatchObject({ promoted: 0 });
    expect(await heartbeat.promoteDueScheduledRetries(due)).toMatchObject({
      promoted: 1,
      runIds: [targetRunId],
    });

    const stillImmediatelyDue = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.status, "scheduled_retry"), lte(heartbeatRuns.scheduledRetryAt, due)))
      .then((rows) => rows[0]?.count ?? 0);
    expect(stillImmediatelyDue).toBe(0);
  });

  it("stops re-deferring and terminates once the retry cap is reached", async () => {
    const { companyId, agentId } = await seedAgent();
    const runId = randomUUID();
    const due = new Date("2026-04-20T03:02:00.000Z");
    // BLO-28919: exhaustion is now decided on WALL CLOCK, not attempt count, so
    // this row is aged past the escalation horizon rather than given a large
    // `scheduledRetryAttempt`. The attempt count is deliberately left LOW to
    // prove attempts no longer terminate anything: under the old
    // `attempts > CCROTATE_CAPACITY_MAX_RETRY_ATTEMPTS` rule this row would have
    // been re-deferred, not exhausted.
    const firstDeferredAt = new Date(due.getTime() - CAPACITY_ESCALATION_AFTER_MS - 60 * 60 * 1000);
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "scheduled_retry",
      scheduledRetryReason: "ccrotate_capacity",
      scheduledRetryAt: due,
      scheduledRetryAttempt: 3,
      errorCode: "rate_limit_exhausted",
      resultJson: {
        errorFamily: "rate_limit_exhausted",
        penstockCapacityFirstDeferredAt: firstDeferredAt.toISOString(),
      },
      contextSnapshot: { wakeSource: "assignment" },
    });

    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(new Date("2026-04-20T09:00:00.000Z")),
      skipQueuedRunDispatch: true,
    });
    const promotion = await heartbeat.promoteDueScheduledRetries(due);
    expect(promotion.promoted).toBe(0);

    const row = await db
      .select({ status: heartbeatRuns.status, finishedAt: heartbeatRuns.finishedAt })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(row?.status, "exhausted capacity retry must terminate, not stay scheduled_retry").not.toBe(
      "scheduled_retry",
    );
    expect(row?.finishedAt, "terminated run is finished").not.toBeNull();

    // Exhaustion files one operator-visible escalation issue for the stuck pool.
    const escalations = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "ccrotate_capacity_exhausted")));
    expect(escalations.length, "exhaustion files exactly one escalation issue").toBe(1);
    expect(escalations[0]?.originId, "escalation is keyed on the ccrotate target").toBe("claude");
    expect(escalations[0]?.priority).toBe("high");
    expect(escalations[0]?.status).toBe("todo");

    // BLO-29494 AC6. The escalation is the one artifact of this subsystem an
    // operator actually reads, and it used to tell them to do a "ccrotate token
    // refresh / capacity top-up" — ccrotate was removed 2026-08-19, so that is
    // a lever that no longer exists. Pin the operator-facing text, because the
    // persisted identifiers deliberately keep the old name and nothing else
    // here distinguishes "the key still says ccrotate" (correct, asserted
    // above) from "we are still telling a human to go turn a knob that is
    // gone" (the defect).
    const operatorText = `${escalations[0]?.title ?? ""}\n${escalations[0]?.description ?? ""}`;
    expectPenstockOperatorProse(operatorText, "escalation");
  });

  it("keeps re-deferring a young chain no matter how many attempts it has burned", async () => {
    // BLO-28919 Critical 1, reproduced. This is the row shape the old rule got
    // wrong: `attempts x CCROTATE_CAPACITY_MAX_PARK_MS` made 48 hops = 12h the
    // real give-up horizon, so a pool 3h into an outage that had been re-probed
    // briskly would be CANCELLED — and a GitHub delivery parked there is "lost
    // for real, not merely late". Both outages on record (124.8h, ~5.2d) sit
    // outside 12h, so the population this ticket is about would have hard
    // exhausted. Attempts must no longer terminate anything.
    const { companyId, agentId } = await seedAgent();
    const runId = randomUUID();
    const due = new Date("2026-04-20T03:02:00.000Z");
    const attemptsPastOldCap = 96; // 2x the retired 48-attempt cap
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "scheduled_retry",
      scheduledRetryReason: "ccrotate_capacity",
      scheduledRetryAt: due,
      scheduledRetryAttempt: attemptsPastOldCap,
      errorCode: "rate_limit_exhausted",
      resultJson: {
        errorFamily: "rate_limit_exhausted",
        // Well inside the escalation horizon: the provider has been down 3h.
        penstockCapacityFirstDeferredAt: new Date(
          due.getTime() - 3 * 60 * 60 * 1000,
        ).toISOString(),
      },
      contextSnapshot: { wakeSource: "assignment" },
    });

    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(new Date("2026-04-20T09:00:00.000Z")),
      skipQueuedRunDispatch: true,
    });
    await heartbeat.promoteDueScheduledRetries(due);

    const row = await db
      .select({
        status: heartbeatRuns.status,
        attempt: heartbeatRuns.scheduledRetryAttempt,
        resultJson: heartbeatRuns.resultJson,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);

    expect(
      row?.status,
      "a pool only 3h into an outage must keep re-deferring however many attempts it has burned",
    ).toBe("scheduled_retry");
    expect(row?.attempt).toBe(attemptsPastOldCap + 1);

    // No escalation issue: the horizon has not elapsed, so nothing is escalated.
    const escalations = await db
      .select()
      .from(issues)
      .where(
        and(eq(issues.companyId, companyId), eq(issues.originKind, "ccrotate_capacity_exhausted")),
      );
    expect(escalations.length, "a young chain files no escalation").toBe(0);
  });

  it("carries the chain origin across a re-defer, so the horizon can actually elapse", async () => {
    // The infinite-park hazard, pinned end-to-end. `applyCcrotateCapacityDecision`
    // deletes and rewrites every key in CCROTATE_CAPACITY_DECISION_KEYS on each
    // hop by design. If `penstockCapacityFirstDeferredAt` were in that list it
    // would be re-seeded to `now` every hop, elapsed time would never grow, and
    // the run would park FOREVER — strictly worse than the 24h backstop this
    // ticket removed. This asserts the value survives a real re-defer.
    const { companyId, agentId } = await seedAgent();
    const runId = randomUUID();
    const due = new Date("2026-04-20T03:02:00.000Z");
    const origin = new Date(due.getTime() - 5 * 60 * 60 * 1000).toISOString();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "scheduled_retry",
      scheduledRetryReason: "ccrotate_capacity",
      scheduledRetryAt: due,
      scheduledRetryAttempt: 1,
      errorCode: "rate_limit_exhausted",
      resultJson: {
        errorFamily: "rate_limit_exhausted",
        penstockCapacityFirstDeferredAt: origin,
        // A stale descriptive field that MUST be replaced on re-defer, proving
        // the wipe still happens and only the origin is exempt from it.
        penstockRetryAfterSeconds: 3834,
      },
      contextSnapshot: { wakeSource: "assignment" },
    });

    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(new Date("2026-04-20T09:00:00.000Z")),
      skipQueuedRunDispatch: true,
    });
    await heartbeat.promoteDueScheduledRetries(due);

    const result = await db
      .select({ resultJson: heartbeatRuns.resultJson })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => (rows[0]?.resultJson ?? {}) as Record<string, unknown>);

    expect(
      result.penstockCapacityFirstDeferredAt,
      "the chain origin is set once and survives the decision-key wipe",
    ).toBe(origin);
  });

  it("coalesces escalation to one issue per pool when multiple agents exhaust the same target", async () => {
    const { companyId, agentId: agentA } = await seedAgent();
    const due = new Date("2026-04-20T03:02:00.000Z");
    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: denyingGate(new Date("2026-04-20T09:00:00.000Z")),
      skipQueuedRunDispatch: true,
    });

    const insertExhaustedRetry = async (agentId: string) =>
      db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "scheduled_retry",
        scheduledRetryReason: "ccrotate_capacity",
        scheduledRetryAt: due,
        scheduledRetryAttempt: 3,
        errorCode: "rate_limit_exhausted",
        resultJson: {
          errorFamily: "rate_limit_exhausted",
          // Aged past the wall-clock escalation horizon (BLO-28919).
          penstockCapacityFirstDeferredAt: new Date(
            due.getTime() - CAPACITY_ESCALATION_AFTER_MS - 60 * 60 * 1000,
          ).toISOString(),
        },
        contextSnapshot: { wakeSource: "assignment" },
      });

    // First agent exhausts → first escalation.
    await insertExhaustedRetry(agentA);
    await heartbeat.promoteDueScheduledRetries(due);

    // A second agent in the SAME company exhausts the SAME pool → must coalesce
    // onto the existing open escalation, not spam a duplicate.
    const agentB = randomUUID();
    await db.insert(agents).values({
      id: agentB,
      companyId,
      name: "ClaudeCoderB",
      role: "engineer",
      status: "active",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await insertExhaustedRetry(agentB);
    await heartbeat.promoteDueScheduledRetries(due);

    const escalations = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "ccrotate_capacity_exhausted")));
    expect(
      escalations.length,
      "both agents exhausting the same pool yield ONE coalesced escalation",
    ).toBe(1);
    expect(escalations[0]?.originId).toBe("claude");
  });

  it("enforces one open escalation per pool at the DB level (partial unique index)", async () => {
    // The sequential coalescing above is only safe because the SELECT sees the
    // prior INSERT; concurrent sweeps could both miss and both insert. The
    // partial unique index is what makes the guarantee real, so assert it
    // directly. PEN-382 (Ally review #307).
    const { companyId } = await seedAgent();
    const base = {
      companyId,
      title: "Penstock capacity exhausted — claude",
      originKind: "ccrotate_capacity_exhausted",
      originId: "claude",
    };

    // First open escalation inserts fine.
    await db.insert(issues).values({ id: randomUUID(), status: "todo", ...base });

    // A second OPEN escalation for the same pool is rejected by the index —
    // this is the concurrent-race case the app-level SELECT can't cover.
    // drizzle wraps the driver error, so unwrap to assert the real pg cause.
    let dupError: unknown;
    try {
      await db.insert(issues).values({ id: randomUUID(), status: "in_progress", ...base });
    } catch (error) {
      dupError = error;
    }
    expect(dupError, "second open duplicate must be rejected by the unique index").toBeDefined();
    const cause = ((dupError as { cause?: unknown })?.cause ?? dupError) as {
      code?: string;
      constraint?: string;
      constraint_name?: string;
    };
    expect(cause.code, "rejection is a unique-violation (23505)").toBe("23505");
    expect(
      cause.constraint ?? cause.constraint_name ?? "",
      "violated index is the ccrotate-exhaustion partial unique index",
    ).toBe("issues_active_ccrotate_capacity_exhaustion_uq");

    // A done duplicate is allowed — the index is partial (excludes done/cancelled),
    // so a fresh outage after recovery can open a new escalation.
    await expect(
      db.insert(issues).values({ id: randomUUID(), status: "done", ...base }),
    ).resolves.toBeDefined();
  });
});
