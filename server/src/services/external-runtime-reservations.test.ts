import { randomUUID } from "node:crypto";
import { eq, inArray, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  externalRuntimeReservations,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import {
  bindExternalRuntimeReservationIsolation,
  claimRunWithExternalRuntimeSlot,
  claimRunWithExternalRuntimeSlotPool,
  ExternalRuntimeIsolationConflictError,
  externalRuntimeReservationCanRelease,
  markExternalRuntimeReservationLaunching,
  getActiveExternalRuntimeReservation,
  lockExternalRuntimeIsolationBinding,
  rearmExternalRuntimeReservationForRetry,
  recordExpectedExternalRuntimeJobName,
  recordExternalRuntimeJobIdentity,
  releaseExternalRuntimeReservation,
  requireExternalRuntimeExecutionOwnership,
  requireExternalRuntimeLaunchOwnership,
} from "./external-runtime-reservations.js";
import { parseExpectedExternalRuntimeJobNameFromMetaCommand } from "./heartbeat.js";
import {
  EXTERNAL_RUNTIME_RESERVATION_EVENTS_METRIC,
  EXTERNAL_RUNTIME_RESERVATIONS_ACTIVE_METRIC,
  __resetMetricsForTest,
  renderMetrics,
} from "./metrics.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("external runtime reservations", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId: string;
  let agentId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-external-runtime-reservations-");
    db = createDb(tempDb.connectionString);
  });

  afterEach(async () => {
    await db.delete(externalRuntimeReservations);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
    __resetMetricsForTest();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedQueuedRuns(count: number): Promise<string[]> {
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "External Runtime Test",
      issuePrefix: `ER${companyId.replaceAll("-", "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "External Agent",
      role: "engineer",
      status: "idle",
      adapterType: "opencode_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const runIds = Array.from({ length: count }, () => randomUUID());
    await db.insert(heartbeatRuns).values(runIds.map((id) => ({
      id,
      companyId,
      agentId,
      status: "queued",
      contextSnapshot: {},
    })));
    return runIds;
  }

  function eventCount(body: string, event: string): number {
    const match = new RegExp(
      `^${EXTERNAL_RUNTIME_RESERVATION_EVENTS_METRIC}\\{event="${event}"\\} (\\d+)`,
      "m",
    ).exec(body);
    return match ? Number(match[1]) : 0;
  }

  it("atomically gives one slot to only one concurrent dispatcher", async () => {
    const [firstRunId, secondRunId] = await seedQueuedRuns(2);
    const now = new Date("2026-07-13T12:00:00.000Z");

    const results = await Promise.all([
      claimRunWithExternalRuntimeSlot(db, firstRunId, now),
      claimRunWithExternalRuntimeSlot(db, secondRunId, now),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    const runs = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(inArray(heartbeatRuns.id, [firstRunId, secondRunId]));
    expect(runs.filter((run) => run.status === "running")).toHaveLength(1);
    expect(runs.filter((run) => run.status === "queued")).toHaveLength(1);
    expect(await db.select().from(externalRuntimeReservations)).toHaveLength(1);

    const metrics = await renderMetrics();
    expect(metrics.body).toContain(`${EXTERNAL_RUNTIME_RESERVATIONS_ACTIVE_METRIC} 1`);
    expect(metrics.body).toContain(`${EXTERNAL_RUNTIME_RESERVATION_EVENTS_METRIC}{event="reserved"} 1`);
    expect(metrics.body).toContain(`${EXTERNAL_RUNTIME_RESERVATION_EVENTS_METRIC}{event="contended"} 1`);
  });

  it("books one contended event when every slot in a pool is occupied", async () => {
    const runIds = await seedQueuedRuns(4);
    const now = new Date("2026-08-09T12:00:00.000Z");

    for (const runId of runIds.slice(0, 3)) {
      expect(await claimRunWithExternalRuntimeSlotPool(db, runId, now, 3)).not.toBeNull();
    }

    __resetMetricsForTest();
    expect(await claimRunWithExternalRuntimeSlotPool(db, runIds[3], now, 3)).toBeNull();

    const metrics = await renderMetrics();
    expect(eventCount(metrics.body, "contended")).toBe(1);
    expect(eventCount(metrics.body, "reserved")).toBe(0);
  });

  it("books one reserved event when a pool claim wins a later slot", async () => {
    const runIds = await seedQueuedRuns(3);
    const now = new Date("2026-08-09T12:05:00.000Z");

    for (const runId of runIds.slice(0, 2)) {
      expect(await claimRunWithExternalRuntimeSlotPool(db, runId, now, 3)).not.toBeNull();
    }

    __resetMetricsForTest();
    expect(await claimRunWithExternalRuntimeSlotPool(db, runIds[2], now, 3)).not.toBeNull();

    const metrics = await renderMetrics();
    expect(eventCount(metrics.body, "reserved")).toBe(1);
    expect(eventCount(metrics.body, "contended")).toBe(0);
  });

  it("atomically fills a bounded slot pool without over-claiming", async () => {
    const runIds = await seedQueuedRuns(3);
    const now = new Date("2026-07-14T12:00:00.000Z");

    const results = await Promise.all(
      runIds.map((runId) => claimRunWithExternalRuntimeSlotPool(db, runId, now, 2)),
    );

    expect(results.filter(Boolean)).toHaveLength(2);
    const reservations = await db
      .select({ runId: externalRuntimeReservations.runId, slotId: externalRuntimeReservations.slotId })
      .from(externalRuntimeReservations);
    expect(reservations.map((reservation) => reservation.slotId).sort()).toEqual([0, 1]);

    const runs = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(inArray(heartbeatRuns.id, runIds));
    expect(runs.filter((run) => run.status === "running")).toHaveLength(2);
    expect(runs.filter((run) => run.status === "queued")).toHaveLength(1);
  });

  it("does not claim a PR review task already running on another reviewer", async () => {
    const [followUpRunId] = await seedQueuedRuns(1);
    const ownerAgentId = randomUUID();
    const taskKey = "pr_review:Blockcast/paperclip:1014";
    const now = new Date("2026-08-04T12:00:00.000Z");

    await db.insert(agents).values({
      id: ownerAgentId,
      companyId,
      name: "Existing Review Owner",
      role: "engineer",
      status: "running",
      adapterType: "opencode_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: { taskKey, reviewKind: "pr_review" } })
      .where(eq(heartbeatRuns.id, followUpRunId));
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: ownerAgentId,
      status: "running",
      contextSnapshot: { taskKey, reviewKind: "pr_review" },
      startedAt: now,
    });

    __resetMetricsForTest();
    const claim = await claimRunWithExternalRuntimeSlotPool(db, followUpRunId, now, 3, {
      exclusivePrReviewTaskKey: taskKey,
    });

    expect(claim).toBeNull();
    expect(eventCount((await renderMetrics()).body, "contended")).toBe(1);
    expect(await db.select().from(externalRuntimeReservations)).toHaveLength(0);
    const followUp = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, followUpRunId))
      .then((rows) => rows[0] ?? null);
    expect(followUp?.status).toBe("queued");
  });

  it("atomically serializes concurrent PR review claims across reviewers", async () => {
    const [firstRunId, secondRunId] = await seedQueuedRuns(2);
    const secondReviewerId = randomUUID();
    const taskKey = "pr_review:Blockcast/paperclip:1015";
    const now = new Date("2026-08-04T12:05:00.000Z");

    await db.insert(agents).values({
      id: secondReviewerId,
      companyId,
      name: "Second Review Claimant",
      role: "engineer",
      status: "idle",
      adapterType: "opencode_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: { taskKey, reviewKind: "pr_review" } })
      .where(eq(heartbeatRuns.id, firstRunId));
    await db
      .update(heartbeatRuns)
      .set({
        agentId: secondReviewerId,
        contextSnapshot: { taskKey, reviewKind: "pr_review" },
      })
      .where(eq(heartbeatRuns.id, secondRunId));

    const claims = await Promise.all([
      claimRunWithExternalRuntimeSlotPool(db, firstRunId, now, 2, {
        exclusivePrReviewTaskKey: taskKey,
      }),
      claimRunWithExternalRuntimeSlotPool(db, secondRunId, now, 2, {
        exclusivePrReviewTaskKey: taskKey,
      }),
    ]);

    expect(claims.filter(Boolean)).toHaveLength(1);
    const runs = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(inArray(heartbeatRuns.id, [firstRunId, secondRunId]));
    expect(runs.filter((run) => run.status === "running")).toHaveLength(1);
    expect(runs.filter((run) => run.status === "queued")).toHaveLength(1);
    expect(await db.select().from(externalRuntimeReservations)).toHaveLength(1);
  });

  it("clears parked retry error metadata when an external runtime run is claimed", async () => {
    const [runId] = await seedQueuedRuns(1);
    const claimedAt = new Date("2026-07-14T12:30:00.000Z");
    await db
      .update(heartbeatRuns)
      .set({
        error: "provider capacity retry parked",
        errorCode: "rate_limit_exhausted",
        scheduledRetryAt: claimedAt,
        scheduledRetryAttempt: 2,
        scheduledRetryReason: "ccrotate_capacity",
      })
      .where(eq(heartbeatRuns.id, runId));

    const claim = await claimRunWithExternalRuntimeSlotPool(db, runId, claimedAt, 1);

    expect(claim?.run).toMatchObject({
      status: "running",
      error: null,
      errorCode: null,
      scheduledRetryAt: claimedAt,
      scheduledRetryAttempt: 2,
      scheduledRetryReason: "ccrotate_capacity",
    });
  });

  it("keeps two same-agent runs progressing through intentionally skewed launches", async () => {
    const [slowRunId, fastRunId] = await seedQueuedRuns(2);
    const claimedAt = new Date("2026-07-15T12:00:00.000Z");
    const [slowClaim, fastClaim] = await Promise.all([
      claimRunWithExternalRuntimeSlotPool(db, slowRunId, claimedAt, 2),
      claimRunWithExternalRuntimeSlotPool(db, fastRunId, claimedAt, 2),
    ]);

    expect(slowClaim).not.toBeNull();
    expect(fastClaim).not.toBeNull();
    expect(slowClaim!.reservation.slotId).not.toBe(fastClaim!.reservation.slotId);

    // Launch the second claimant first to preserve the pre-Job skew that used
    // to make the slower sibling look lost.
    await bindExternalRuntimeReservationIsolation(db, {
      runId: fastRunId,
      reservationId: fastClaim!.reservation.id,
      isolationMode: "run",
      isolationKey: `run:${fastRunId}`,
    });
    await markExternalRuntimeReservationLaunching(db, fastRunId);
    await recordExpectedExternalRuntimeJobName(db, { runId: fastRunId, jobName: "agent-fast" });
    await recordExternalRuntimeJobIdentity(db, {
      runId: fastRunId,
      jobName: "agent-fast",
      jobUid: "uid-fast",
    });

    const slowBeforeLaunch = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, slowRunId))
      .then((rows) => rows[0]);
    expect(slowBeforeLaunch).toMatchObject({ state: "reserved", releasedAt: null });

    await bindExternalRuntimeReservationIsolation(db, {
      runId: slowRunId,
      reservationId: slowClaim!.reservation.id,
      isolationMode: "run",
      isolationKey: `run:${slowRunId}`,
    });
    await markExternalRuntimeReservationLaunching(db, slowRunId);
    await recordExpectedExternalRuntimeJobName(db, { runId: slowRunId, jobName: "agent-slow" });
    await recordExternalRuntimeJobIdentity(db, {
      runId: slowRunId,
      jobName: "agent-slow",
      jobUid: "uid-slow",
    });

    const active = await db
      .select()
      .from(externalRuntimeReservations)
      .where(isNull(externalRuntimeReservations.releasedAt));
    expect(active).toHaveLength(2);
    expect(active.map((reservation) => reservation.state).sort()).toEqual(["launched", "launched"]);

    await releaseExternalRuntimeReservation(db, { runId: slowRunId, reason: "succeeded" });
    await releaseExternalRuntimeReservation(db, { runId: fastRunId, reason: "succeeded" });
    expect(await db
      .select()
      .from(externalRuntimeReservations)
      .where(isNull(externalRuntimeReservations.releasedAt))).toHaveLength(0);
  });

  it("contains pre-launch sibling failure and releases only the failed slot", async () => {
    const [failedRunId, healthyRunId] = await seedQueuedRuns(2);
    const failedClaim = await claimRunWithExternalRuntimeSlotPool(db, failedRunId, new Date(), 2);
    const healthyClaim = await claimRunWithExternalRuntimeSlotPool(db, healthyRunId, new Date(), 2);

    await bindExternalRuntimeReservationIsolation(db, {
      runId: healthyRunId,
      reservationId: healthyClaim!.reservation.id,
      isolationMode: "run",
      isolationKey: `run:${healthyRunId}`,
    });
    await markExternalRuntimeReservationLaunching(db, healthyRunId);
    await recordExpectedExternalRuntimeJobName(db, { runId: healthyRunId, jobName: "healthy-job" });
    await recordExternalRuntimeJobIdentity(db, {
      runId: healthyRunId,
      jobName: "healthy-job",
      jobUid: "healthy-uid",
    });

    await db
      .update(heartbeatRuns)
      .set({ status: "failed", errorCode: "launch_failed", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, failedRunId));

    const [failedReservation, healthyReservation] = await Promise.all([
      db.select().from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.id, failedClaim!.reservation.id))
        .then((rows) => rows[0]),
      db.select().from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.id, healthyClaim!.reservation.id))
        .then((rows) => rows[0]),
    ]);
    expect(failedReservation).toMatchObject({ state: "released", releaseReason: "launch_failed" });
    expect(healthyReservation).toMatchObject({ state: "launched", releasedAt: null });

    await releaseExternalRuntimeReservation(db, { runId: healthyRunId, reason: "succeeded" });
    expect(await db
      .select()
      .from(externalRuntimeReservations)
      .where(isNull(externalRuntimeReservations.releasedAt))).toHaveLength(0);
  });

  it("reattaches exact sibling Jobs idempotently and cleans up cancellation independently", async () => {
    const [cancelledRunId, healthyRunId] = await seedQueuedRuns(2);
    const cancelledClaim = await claimRunWithExternalRuntimeSlotPool(db, cancelledRunId, new Date(), 2);
    const healthyClaim = await claimRunWithExternalRuntimeSlotPool(db, healthyRunId, new Date(), 2);

    for (const [runId, claim, jobName, jobUid] of [
      [cancelledRunId, cancelledClaim!, "cancelled-job", "cancelled-uid"],
      [healthyRunId, healthyClaim!, "healthy-job", "healthy-uid"],
    ] as const) {
      await bindExternalRuntimeReservationIsolation(db, {
        runId,
        reservationId: claim.reservation.id,
        isolationMode: "run",
        isolationKey: `run:${runId}`,
      });
      await markExternalRuntimeReservationLaunching(db, runId);
      await recordExpectedExternalRuntimeJobName(db, { runId, jobName });
      await recordExternalRuntimeJobIdentity(db, { runId, jobName, jobUid });
    }

    // A restarted server observes the same identities again. Reattachment is
    // idempotent and cannot replace one sibling's Job with the other's UID.
    const reattached = await Promise.all([
      recordExternalRuntimeJobIdentity(db, {
        runId: cancelledRunId,
        jobName: "cancelled-job",
        jobUid: "cancelled-uid",
      }),
      recordExternalRuntimeJobIdentity(db, {
        runId: healthyRunId,
        jobName: "healthy-job",
        jobUid: "healthy-uid",
      }),
    ]);
    expect(reattached.map((reservation) => reservation?.id).sort()).toEqual(
      [cancelledClaim!.reservation.id, healthyClaim!.reservation.id].sort(),
    );

    await db
      .update(heartbeatRuns)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, cancelledRunId));
    expect(await db.select().from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, cancelledRunId))
      .then((rows) => rows[0])).toMatchObject({ state: "release_pending" });
    expect(await requireExternalRuntimeExecutionOwnership(db, {
      runId: healthyRunId,
      reservationId: healthyClaim!.reservation.id,
      jobName: "healthy-job",
      jobUid: "healthy-uid",
    })).toMatchObject({ state: "launched" });

    await releaseExternalRuntimeReservation(db, { runId: cancelledRunId, reason: "job_missing" });
    await releaseExternalRuntimeReservation(db, { runId: healthyRunId, reason: "succeeded" });
    expect(await db
      .select()
      .from(externalRuntimeReservations)
      .where(isNull(externalRuntimeReservations.releasedAt))).toHaveLength(0);
  });

  it("enforces RWX logical isolation, RWO writer fencing, and shared-mode serialization", async () => {
    const runIds = await seedQueuedRuns(6);
    const [rwxFirstRunId, rwxSecondRunId, rwoFirstRunId, rwoSecondRunId, sharedFirstRunId, sharedSecondRunId] = runIds;
    const claims = new Map<string, NonNullable<Awaited<ReturnType<typeof claimRunWithExternalRuntimeSlotPool>>>>();
    for (const runId of runIds) {
      const claim = await claimRunWithExternalRuntimeSlotPool(db, runId, new Date(), 6);
      expect(claim).not.toBeNull();
      claims.set(runId, claim!);
    }

    // RWX only makes the volume mountable by multiple Jobs. Mutable state is
    // still isolated by distinct run keys.
    for (const runId of [rwxFirstRunId, rwxSecondRunId]) {
      await expect(bindExternalRuntimeReservationIsolation(db, {
        runId,
        reservationId: claims.get(runId)!.reservation.id,
        isolationMode: "run",
        isolationKey: `run:${runId}`,
      })).resolves.toMatchObject({ isolationKey: `run:${runId}` });
    }

    const rwoKey = "workspace:rwo-backed-workspace";
    await bindExternalRuntimeReservationIsolation(db, {
      runId: rwoFirstRunId,
      reservationId: claims.get(rwoFirstRunId)!.reservation.id,
      isolationMode: "workspace",
      isolationKey: rwoKey,
    });
    await expect(bindExternalRuntimeReservationIsolation(db, {
      runId: rwoSecondRunId,
      reservationId: claims.get(rwoSecondRunId)!.reservation.id,
      isolationMode: "workspace",
      isolationKey: rwoKey,
    })).rejects.toMatchObject({ code: "external_runtime_isolation_conflict" });

    const sharedKey = `agent-shared:${agentId}`;
    await bindExternalRuntimeReservationIsolation(db, {
      runId: sharedFirstRunId,
      reservationId: claims.get(sharedFirstRunId)!.reservation.id,
      isolationMode: "shared",
      isolationKey: sharedKey,
    });
    await expect(bindExternalRuntimeReservationIsolation(db, {
      runId: sharedSecondRunId,
      reservationId: claims.get(sharedSecondRunId)!.reservation.id,
      isolationMode: "shared",
      isolationKey: sharedKey,
    })).rejects.toMatchObject({ code: "external_runtime_isolation_conflict" });

    for (const runId of claims.keys()) {
      await releaseExternalRuntimeReservation(db, { runId, reason: "scenario_cleanup" });
    }
    expect(await db
      .select()
      .from(externalRuntimeReservations)
      .where(isNull(externalRuntimeReservations.releasedAt))).toHaveLength(0);
  });

  it("rotates reservation identity when a deferred run retries", async () => {
    const [runId] = await seedQueuedRuns(1);
    const firstClaim = await claimRunWithExternalRuntimeSlotPool(db, runId, new Date(), 2);
    expect(firstClaim).not.toBeNull();
    await bindExternalRuntimeReservationIsolation(db, {
      runId,
      reservationId: firstClaim!.reservation.id,
      isolationMode: "shared",
      isolationKey: `agent-shared:${agentId}`,
    });
    await releaseExternalRuntimeReservation(db, { runId, reason: "external_runtime_isolation_conflict" });
    await db
      .update(heartbeatRuns)
      .set({ status: "queued", startedAt: null, updatedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId));

    const retryClaim = await claimRunWithExternalRuntimeSlotPool(db, runId, new Date(), 2);

    expect(retryClaim?.reservation).toMatchObject({
      state: "reserved",
      isolationMode: "pending",
      isolationKey: `pending:${runId}`,
      releasedAt: null,
      releaseReason: null,
    });
    expect(retryClaim?.reservation.id).not.toBe(firstClaim?.reservation.id);
    expect(retryClaim?.reservation.isolationBoundAt).not.toBeNull();
    expect(retryClaim?.run.status).toBe("running");
  });

  it("binds writer ownership idempotently for the same run and isolation key", async () => {
    const [runId] = await seedQueuedRuns(1);
    const claim = await claimRunWithExternalRuntimeSlot(db, runId, new Date("2026-07-14T00:00:00.000Z"));

    const first = await bindExternalRuntimeReservationIsolation(db, {
      runId,
      reservationId: claim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-1",
      now: new Date("2026-07-14T00:00:01.000Z"),
    });
    const retry = await bindExternalRuntimeReservationIsolation(db, {
      runId,
      reservationId: claim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-1",
      now: new Date("2026-07-14T00:00:02.000Z"),
    });

    expect(first).toMatchObject({
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-1",
      isolationBoundAt: new Date("2026-07-14T00:00:01.000Z"),
    });
    expect(retry.id).toBe(first.id);
    expect(retry.isolationBoundAt).toEqual(first.isolationBoundAt);
  });

  it("marks new claims pending until workspace identity is known", async () => {
    const [runId] = await seedQueuedRuns(1);
    const claim = await claimRunWithExternalRuntimeSlot(db, runId, new Date("2026-07-14T00:00:00.000Z"));

    expect(claim?.reservation).toMatchObject({
      isolationMode: "pending",
      isolationKey: `pending:${runId}`,
      isolationBoundAt: new Date("2026-07-14T00:00:00.000Z"),
    });
  });

  it("marks reservations inserted by a rolling-upgrade legacy server", async () => {
    const [runId] = await seedQueuedRuns(1);
    const reservation = await db
      .insert(externalRuntimeReservations)
      .values({
        companyId,
        agentId,
        runId,
        slotId: 0,
        state: "reserved",
      })
      .returning()
      .then((rows) => rows[0]);

    expect(reservation).toMatchObject({
      isolationMode: "legacy",
      isolationKey: `legacy:${runId}`,
    });
    expect(reservation.isolationBoundAt).not.toBeNull();
  });

  it("defers durable writers until rolling-upgrade legacy reservations drain", async () => {
    const [legacyRunId, newRunId] = await seedQueuedRuns(2);
    const legacyClaim = await claimRunWithExternalRuntimeSlot(db, legacyRunId, new Date(), 0);
    const newClaim = await claimRunWithExternalRuntimeSlot(db, newRunId, new Date(), 1);
    await db
      .update(externalRuntimeReservations)
      .set({
        isolationMode: "legacy",
        isolationKey: `legacy:${legacyRunId}`,
      })
      .where(eq(externalRuntimeReservations.id, legacyClaim!.reservation.id));

    await expect(bindExternalRuntimeReservationIsolation(db, {
      runId: newRunId,
      reservationId: newClaim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-1",
    })).rejects.toMatchObject({
      code: "external_runtime_isolation_conflict",
      conflictingRunId: legacyRunId,
    });

    await releaseExternalRuntimeReservation(db, { runId: legacyRunId, reason: "legacy_drained" });
    await expect(bindExternalRuntimeReservationIsolation(db, {
      runId: newRunId,
      reservationId: newClaim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-1",
    })).resolves.toMatchObject({ isolationMode: "workspace" });
  });

  it("atomically fences a rolling legacy insert against a durable bind", async () => {
    const [legacyRunId, newRunId] = await seedQueuedRuns(2);
    const newClaim = await claimRunWithExternalRuntimeSlot(db, newRunId, new Date(), 1);

    const results = await Promise.allSettled([
      db.insert(externalRuntimeReservations).values({
        companyId,
        agentId,
        runId: legacyRunId,
        slotId: 0,
        state: "reserved",
      }),
      bindExternalRuntimeReservationIsolation(db, {
        runId: newRunId,
        reservationId: newClaim!.reservation.id,
        isolationMode: "workspace",
        isolationKey: "workspace:workspace-race",
      }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("does not queue binds of other isolation keys behind a held key (BLO-52499)", async () => {
    const [otherRunId, sameRunId] = await seedQueuedRuns(2);
    const otherClaim = await claimRunWithExternalRuntimeSlot(db, otherRunId, new Date(), 0);
    const sameClaim = await claimRunWithExternalRuntimeSlot(db, sameRunId, new Date(), 1);
    const settledWithin = (promise: Promise<unknown>, ms: number) => Promise.race([
      promise.then(() => "settled", () => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("pending"), ms)),
    ]);

    // A binder of "workspace:held" stalled mid-transaction: the shape that
    // queued every bind in the fleet while the lock was global.
    let releaseHolder!: () => void;
    const released = new Promise<void>((resolve) => { releaseHolder = resolve; });
    let holderLocked!: () => void;
    const locked = new Promise<void>((resolve) => { holderLocked = resolve; });
    const holder = db.transaction(async (tx) => {
      await lockExternalRuntimeIsolationBinding(tx, "workspace:held");
      holderLocked();
      await released;
    });
    try {
      // Racing the holder: a setup failure fails the test instead of hanging it.
      await Promise.race([locked, holder]);
      const otherKeyBind = bindExternalRuntimeReservationIsolation(db, {
        runId: otherRunId,
        reservationId: otherClaim!.reservation.id,
        isolationMode: "workspace",
        isolationKey: "workspace:other",
      });
      expect(await settledWithin(otherKeyBind, 5_000)).toBe("settled");
      await expect(otherKeyBind).resolves.toMatchObject({ isolationKey: "workspace:other" });

      const sameKeyBind = bindExternalRuntimeReservationIsolation(db, {
        runId: sameRunId,
        reservationId: sameClaim!.reservation.id,
        isolationMode: "workspace",
        isolationKey: "workspace:held",
      });
      // Proof by lock state, not elapsed time: the bind is queued on an advisory lock.
      await vi.waitFor(async () => {
        const [row] = await db.execute<{ waiting: number }>(
          sql`select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted`,
        );
        expect(row?.waiting).toBe(1);
      }, { interval: 20, timeout: 5_000 });
      releaseHolder();
      await expect(sameKeyBind).resolves.toMatchObject({ isolationKey: "workspace:held" });
    } finally {
      releaseHolder();
      await holder;
    }
  });

  it("rejects a second active writer for the same workspace key with a typed conflict", async () => {
    const [firstRunId, secondRunId] = await seedQueuedRuns(2);
    const firstClaim = await claimRunWithExternalRuntimeSlot(db, firstRunId, new Date(), 0);
    const secondClaim = await claimRunWithExternalRuntimeSlot(db, secondRunId, new Date(), 1);
    expect(firstClaim).not.toBeNull();
    expect(secondClaim).not.toBeNull();

    await bindExternalRuntimeReservationIsolation(db, {
      runId: firstRunId,
      reservationId: firstClaim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: "workspace:shared-workspace",
    });

    let conflict: unknown;
    try {
      await bindExternalRuntimeReservationIsolation(db, {
        runId: secondRunId,
        reservationId: secondClaim!.reservation.id,
        isolationMode: "workspace",
        isolationKey: "workspace:shared-workspace",
      });
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(ExternalRuntimeIsolationConflictError);
    expect(conflict).toMatchObject({
      code: "external_runtime_isolation_conflict",
      runId: secondRunId,
      isolationKey: "workspace:shared-workspace",
      conflictingRunId: firstRunId,
    });
  });

  it("keeps the launching transition idempotent across realization and adapter dispatch", async () => {
    const [runId] = await seedQueuedRuns(1);
    const claim = await claimRunWithExternalRuntimeSlot(db, runId, new Date());
    await bindExternalRuntimeReservationIsolation(db, {
      runId,
      reservationId: claim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-1",
    });

    const realizing = await markExternalRuntimeReservationLaunching(db, runId);
    const dispatching = await markExternalRuntimeReservationLaunching(db, runId);

    expect(realizing?.state).toBe("launching");
    expect(dispatching?.id).toBe(realizing?.id);
  });

  it("rejects the same workspace key across different agents", async () => {
    const [firstRunId] = await seedQueuedRuns(1);
    const firstClaim = await claimRunWithExternalRuntimeSlot(db, firstRunId, new Date());
    const [secondRunId] = await seedQueuedRuns(1);
    const secondClaim = await claimRunWithExternalRuntimeSlot(db, secondRunId, new Date());
    const isolationKey = "workspace:globally-owned-workspace";

    await bindExternalRuntimeReservationIsolation(db, {
      runId: firstRunId,
      reservationId: firstClaim!.reservation.id,
      isolationMode: "workspace",
      isolationKey,
    });
    await expect(bindExternalRuntimeReservationIsolation(db, {
      runId: secondRunId,
      reservationId: secondClaim!.reservation.id,
      isolationMode: "workspace",
      isolationKey,
    })).rejects.toMatchObject({
      code: "external_runtime_isolation_conflict",
      conflictingRunId: firstRunId,
    });
  });

  it("allows one agent to own distinct run and workspace isolation keys", async () => {
    const [firstRunId, secondRunId] = await seedQueuedRuns(2);
    const firstClaim = await claimRunWithExternalRuntimeSlot(db, firstRunId, new Date(), 0);
    const secondClaim = await claimRunWithExternalRuntimeSlot(db, secondRunId, new Date(), 1);

    await expect(bindExternalRuntimeReservationIsolation(db, {
      runId: firstRunId,
      reservationId: firstClaim!.reservation.id,
      isolationMode: "run",
      isolationKey: `run:${firstRunId}`,
    })).resolves.toMatchObject({ isolationKey: `run:${firstRunId}` });
    await expect(bindExternalRuntimeReservationIsolation(db, {
      runId: secondRunId,
      reservationId: secondClaim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-2",
    })).resolves.toMatchObject({ isolationKey: "workspace:workspace-2" });
  });

  it("frees writer ownership when the reservation is released", async () => {
    const [firstRunId, secondRunId] = await seedQueuedRuns(2);
    const firstClaim = await claimRunWithExternalRuntimeSlot(db, firstRunId, new Date(), 0);
    const secondClaim = await claimRunWithExternalRuntimeSlot(db, secondRunId, new Date(), 1);
    const isolationKey = "workspace:reusable-workspace";

    await bindExternalRuntimeReservationIsolation(db, {
      runId: firstRunId,
      reservationId: firstClaim!.reservation.id,
      isolationMode: "workspace",
      isolationKey,
    });
    await releaseExternalRuntimeReservation(db, { runId: firstRunId, reason: "completed" });

    await expect(bindExternalRuntimeReservationIsolation(db, {
      runId: secondRunId,
      reservationId: secondClaim!.reservation.id,
      isolationMode: "workspace",
      isolationKey,
    })).resolves.toMatchObject({ runId: secondRunId, isolationKey });
  });

  it("rejects isolation key drift and released ownership", async () => {
    const [runId] = await seedQueuedRuns(1);
    const claim = await claimRunWithExternalRuntimeSlot(db, runId, new Date());
    await bindExternalRuntimeReservationIsolation(db, {
      runId,
      reservationId: claim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-1",
    });

    await expect(bindExternalRuntimeReservationIsolation(db, {
      runId,
      reservationId: claim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-2",
    })).rejects.toThrow(/binding drift/);

    // BLO-68875: a reattach keeps the binding the run already holds.
    await expect(bindExternalRuntimeReservationIsolation(db, {
      runId,
      reservationId: claim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-2",
      adoptPersistedBinding: true,
    })).resolves.toMatchObject({ isolationKey: "workspace:workspace-1" });

    await releaseExternalRuntimeReservation(db, { runId, reason: "cancelled" });
    await expect(bindExternalRuntimeReservationIsolation(db, {
      runId,
      reservationId: claim!.reservation.id,
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-1",
    })).rejects.toThrow(/no longer owns isolation binding/);
  });

  it("keeps launched capacity owned until its exact Job is terminal or missing", () => {
    const launched = {
      state: "release_pending",
      jobName: "agent-opencode-run-1",
      expectedJobName: "agent-opencode-run-1",
    } as const;
    expect(externalRuntimeReservationCanRelease(launched, null)).toBe(false);
    expect(externalRuntimeReservationCanRelease(launched, "active")).toBe(false);
    expect(externalRuntimeReservationCanRelease(launched, "succeeded")).toBe(true);
    expect(externalRuntimeReservationCanRelease(launched, "missing")).toBe(true);
    expect(externalRuntimeReservationCanRelease({
      state: "release_pending",
      jobName: null,
      expectedJobName: null,
    }, null)).toBe(false);
    expect(externalRuntimeReservationCanRelease({
      state: "release_pending",
      jobName: null,
      expectedJobName: null,
    }, null, true)).toBe(true);
  });

  it("persists launch identity idempotently and rejects a different Job", async () => {
    const [runId] = await seedQueuedRuns(1);
    await claimRunWithExternalRuntimeSlot(db, runId, new Date());
    await markExternalRuntimeReservationLaunching(db, runId);
    await recordExpectedExternalRuntimeJobName(db, {
      runId,
      jobName: "agent-opencode-run-1",
    });

    const first = await recordExternalRuntimeJobIdentity(db, {
      runId,
      jobName: "agent-opencode-run-1",
      jobUid: "uid-1",
    });
    expect(eventCount((await renderMetrics()).body, "launched")).toBe(1);
    __resetMetricsForTest();
    const retry = await recordExternalRuntimeJobIdentity(db, {
      runId,
      jobName: "agent-opencode-run-1",
      jobUid: "uid-1",
    });
    const missingUidObservation = await recordExternalRuntimeJobIdentity(db, {
      runId,
      jobName: "agent-opencode-run-1",
    });

    expect(first?.state).toBe("launched");
    expect(first?.expectedJobName).toBe("agent-opencode-run-1");
    expect(retry?.id).toBe(first?.id);
    expect(missingUidObservation?.jobUid).toBe("uid-1");
    expect(eventCount((await renderMetrics()).body, "launched")).toBe(0);
    const run = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    expect(run.externalRunId).toBe("agent-opencode-run-1");
    await expect(requireExternalRuntimeExecutionOwnership(db, {
      runId,
      reservationId: first!.id,
      jobName: "agent-opencode-run-1",
      jobUid: "uid-1",
    })).resolves.toMatchObject({ state: "launched", slotId: first!.slotId });
    await expect(requireExternalRuntimeExecutionOwnership(db, {
      runId,
      reservationId: first!.id,
      jobName: "agent-opencode-run-1",
      jobUid: "replacement-uid",
    })).rejects.toThrow(/no exact executable Job/);
    await expect(recordExternalRuntimeJobIdentity(db, {
      runId,
      jobName: "agent-opencode-run-2",
      jobUid: "uid-2",
    })).rejects.toThrow(/identity mismatch/);
  });

  it("does not re-book a launched event when a later observation fills the Job UID", async () => {
    const [runId] = await seedQueuedRuns(1);
    await claimRunWithExternalRuntimeSlot(db, runId, new Date());
    await markExternalRuntimeReservationLaunching(db, runId);
    await recordExpectedExternalRuntimeJobName(db, {
      runId,
      jobName: "agent-opencode-run-late-uid",
    });

    const initiallyObservedAt = new Date("2026-08-09T12:10:00.000Z");
    const initiallyObserved = await recordExternalRuntimeJobIdentity(db, {
      runId,
      jobName: "agent-opencode-run-late-uid",
      now: initiallyObservedAt,
    });
    expect(initiallyObserved).toMatchObject({ state: "launched", jobUid: null });
    expect(eventCount((await renderMetrics()).body, "launched")).toBe(1);
    const runBeforeEnrichment = await db
      .select({ updatedAt: heartbeatRuns.updatedAt })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);

    __resetMetricsForTest();
    const enriched = await recordExternalRuntimeJobIdentity(db, {
      runId,
      jobName: "agent-opencode-run-late-uid",
      jobUid: "uid-arrived-late",
      now: new Date("2026-08-09T12:15:00.000Z"),
    });

    expect(enriched).toMatchObject({ state: "launched", jobUid: "uid-arrived-late" });
    expect(eventCount((await renderMetrics()).body, "launched")).toBe(0);
    const runAfterEnrichment = await db
      .select({ updatedAt: heartbeatRuns.updatedAt })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    expect(runAfterEnrichment?.updatedAt).toEqual(runBeforeEnrichment?.updatedAt);
  });

  it("re-arms a launched reservation for a replacement Job", async () => {
    const [runId] = await seedQueuedRuns(1);
    const claim = await claimRunWithExternalRuntimeSlot(db, runId, new Date());
    await markExternalRuntimeReservationLaunching(db, runId);
    await recordExpectedExternalRuntimeJobName(db, {
      runId,
      jobName: "agent-opencode-run-1",
    });
    await recordExternalRuntimeJobIdentity(db, {
      runId,
      jobName: "agent-opencode-run-1",
      jobUid: "uid-1",
    });

    const rearmed = await rearmExternalRuntimeReservationForRetry(db, {
      runId,
      reservationId: claim!.reservation.id,
    });

    expect(rearmed).toMatchObject({
      state: "launching",
      expectedJobName: null,
      jobName: null,
      jobUid: null,
      launchedAt: null,
    });
    await recordExpectedExternalRuntimeJobName(db, {
      runId,
      jobName: "agent-opencode-run-2",
    });
    const replacement = await recordExternalRuntimeJobIdentity(db, {
      runId,
      jobName: "agent-opencode-run-2",
      jobUid: "uid-2",
    });
    expect(replacement).toMatchObject({
      state: "launched",
      expectedJobName: "agent-opencode-run-2",
      jobName: "agent-opencode-run-2",
      jobUid: "uid-2",
    });
  });

  it("serializes the re-arm behind a reaper holding the run row, and yields once the run is terminal (BLO-33019)", async () => {
    // The lifecycle reaper finalizes a run inside a transaction that locks the
    // heartbeat_runs row FOR UPDATE, re-reads this reservation, then CASes the
    // status. The re-arm has to take the same row lock and require the run to
    // still be running, so the two writes serialize: a re-arm racing a
    // finalization blocks, then observes `failed` and becomes a no-op instead
    // of pointing a replacement launch at a run that is already terminal.
    const [runId] = await seedQueuedRuns(1);
    const claim = await claimRunWithExternalRuntimeSlot(db, runId, new Date());
    await markExternalRuntimeReservationLaunching(db, runId);
    await recordExpectedExternalRuntimeJobName(db, { runId, jobName: "agent-opencode-terminal" });
    await recordExternalRuntimeJobIdentity(db, { runId, jobName: "agent-opencode-terminal", jobUid: "uid-t" });

    // The re-arm runs on its own pool connection and must stay parked until
    // the transaction below COMMITS -- so it is awaited after the transaction,
    // never inside it (awaiting inside would wait on a lock the transaction
    // itself holds).
    let pending!: ReturnType<typeof rearmExternalRuntimeReservationForRetry>;
    await db.transaction(async (tx) => {
      await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).for("update");
      pending = rearmExternalRuntimeReservationForRetry(db, { runId, reservationId: claim!.reservation.id });
      const raced = await Promise.race([
        pending.then(() => "resolved" as const),
        new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 400)),
      ]);
      expect(raced, "re-arm must wait for the run-row lock held by the finalizer").toBe("blocked");
      await tx.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    });
    const rearmed = await pending;

    expect(rearmed).toBeNull();
    const reservation = await getActiveExternalRuntimeReservation(db, runId);
    expect(reservation).toMatchObject({ jobName: "agent-opencode-terminal", jobUid: "uid-t" });
  });

  it("re-arms a retry when throttling happens before Job acknowledgment", async () => {
    const [runId] = await seedQueuedRuns(1);
    const claim = await claimRunWithExternalRuntimeSlot(db, runId, new Date());
    await markExternalRuntimeReservationLaunching(db, runId);
    await recordExpectedExternalRuntimeJobName(db, {
      runId,
      jobName: "agent-opencode-unacknowledged",
    });

    const rearmed = await rearmExternalRuntimeReservationForRetry(db, {
      runId,
      reservationId: claim!.reservation.id,
    });

    expect(rearmed).toMatchObject({
      state: "launching",
      expectedJobName: null,
      jobName: null,
      jobUid: null,
    });
  });

  it("rejects launch identity after the run has lost its reservation", async () => {
    const [runId] = await seedQueuedRuns(1);
    await claimRunWithExternalRuntimeSlot(db, runId, new Date());
    await markExternalRuntimeReservationLaunching(db, runId);
    await recordExpectedExternalRuntimeJobName(db, {
      runId,
      jobName: "agent-opencode-run-1",
    });
    await db
      .update(heartbeatRuns)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId));

    await expect(recordExternalRuntimeJobIdentity(db, {
      runId,
      jobName: "agent-opencode-run-1",
      jobUid: "uid-after-cancel",
    })).rejects.toThrow(/not launchable from release_pending/);
  });

  it("releases a not-yet-launched reservation for every terminal run status", async () => {
    const runIds = await seedQueuedRuns(4);
    const statuses = ["succeeded", "failed", "cancelled", "timed_out"] as const;

    for (const [index, status] of statuses.entries()) {
      const runId = runIds[index];
      expect(await claimRunWithExternalRuntimeSlot(db, runId, new Date())).not.toBeNull();
      await db
        .update(heartbeatRuns)
        .set({ status, finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, runId));
      const reservation = await db
        .select()
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.runId, runId))
        .then((rows) => rows[0]);
      expect(reservation.state).toBe("released");
      expect(reservation.releasedAt).not.toBeNull();
    }
  });

  it("releases only the failed run slot and allows the queued retry to reuse it", async () => {
    const [failedRunId, retryRunId] = await seedQueuedRuns(2);
    const firstClaim = await claimRunWithExternalRuntimeSlot(db, failedRunId, new Date());
    expect(firstClaim).not.toBeNull();
    await markExternalRuntimeReservationLaunching(db, failedRunId);

    await db
      .update(heartbeatRuns)
      .set({ status: "failed", errorCode: "adapter_failed", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, failedRunId));

    const released = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, failedRunId))
      .then((rows) => rows[0]);
    expect(released).toMatchObject({
      state: "release_pending",
      releaseReason: "adapter_failed",
    });
    expect(released.releasedAt).toBeNull();
    await expect(requireExternalRuntimeLaunchOwnership(db, {
      runId: failedRunId,
      reservationId: firstClaim!.reservation.id,
    })).rejects.toThrow(/no longer owns launch/);
    await expect(recordExpectedExternalRuntimeJobName(db, {
      runId: failedRunId,
      jobName: "late-job",
    })).rejects.toThrow(/no longer launchable/);

    expect(await claimRunWithExternalRuntimeSlot(db, retryRunId, new Date())).toBeNull();
    await releaseExternalRuntimeReservation(db, {
      runId: failedRunId,
      reason: "adapter_failed",
    });

    const retryClaim = await claimRunWithExternalRuntimeSlot(db, retryRunId, new Date());
    expect(retryClaim?.reservation.slotId).toBe(firstClaim?.reservation.slotId);
    const active = await db
      .select()
      .from(externalRuntimeReservations)
      .where(eq(externalRuntimeReservations.runId, retryRunId));
    expect(active).toHaveLength(1);
    expect(active[0].releasedAt).toBeNull();
  });

  it("drives the real meta.command dispatch path: valid metadata records the expected name, drifted metadata fails closed", async () => {
    // Exercises the exact chain heartbeat.ts's onAdapterMeta ->
    // onExternalRuntimeLaunched callbacks run, using the shared parser
    // instead of a re-typed regex, closing the gap flagged on PR #656 where
    // every test called recordExpectedExternalRuntimeJobName directly with a
    // hardcoded name and never proved the meta.command parse itself worked.
    // Two separate agents so both reservations can hold slot 0 concurrently.
    const [validRunId] = await seedQueuedRuns(1);
    const [driftedRunId] = await seedQueuedRuns(1);

    await claimRunWithExternalRuntimeSlot(db, validRunId, new Date());
    await markExternalRuntimeReservationLaunching(db, validRunId);
    const parsedValid = parseExpectedExternalRuntimeJobNameFromMetaCommand("kubectl job/agent-opencode-run-9");
    expect(parsedValid).toBe("agent-opencode-run-9");
    await recordExpectedExternalRuntimeJobName(db, { runId: validRunId, jobName: parsedValid! });
    const acked = await recordExternalRuntimeJobIdentity(db, {
      runId: validRunId,
      jobName: "agent-opencode-run-9",
      jobUid: "uid-valid",
    });
    expect(acked?.state).toBe("launched");
    expect(acked?.expectedJobName).toBe("agent-opencode-run-9");

    await claimRunWithExternalRuntimeSlot(db, driftedRunId, new Date());
    await markExternalRuntimeReservationLaunching(db, driftedRunId);
    // Drifted adapter metadata: reports the real invoked command instead of
    // the "kubectl job/<name>" sentinel, so nothing matches and no expected
    // name is ever persisted.
    const parsedDrifted = parseExpectedExternalRuntimeJobNameFromMetaCommand(
      "kubectl apply -f /tmp/agent-opencode-run-10.yaml",
    );
    expect(parsedDrifted).toBeNull();
    // The post-create identity ack must fail closed instead of silently
    // adopting an unexpected Job.
    await expect(
      recordExternalRuntimeJobIdentity(db, { runId: driftedRunId, jobName: "agent-opencode-run-10", jobUid: "uid-drifted" }),
    ).rejects.toThrow(/observed before an expected name was persisted/);
  });
});

describe("parseExpectedExternalRuntimeJobNameFromMetaCommand", () => {
  it("extracts the Job name from a well-formed kubectl job sentinel", () => {
    expect(parseExpectedExternalRuntimeJobNameFromMetaCommand("kubectl job/agent-opencode-run-1")).toBe(
      "agent-opencode-run-1",
    );
    expect(parseExpectedExternalRuntimeJobNameFromMetaCommand("kubectl job/a")).toBe("a");
  });

  it("rejects commands that don't match the exact sentinel format", () => {
    expect(parseExpectedExternalRuntimeJobNameFromMetaCommand("kubectl apply -f job.yaml")).toBeNull();
    expect(parseExpectedExternalRuntimeJobNameFromMetaCommand("kubectl Job/agent-run-1")).toBeNull();
    expect(parseExpectedExternalRuntimeJobNameFromMetaCommand("kubectl job/Agent-Run-1")).toBeNull();
    expect(parseExpectedExternalRuntimeJobNameFromMetaCommand("kubectl job/agent-run-1 ")).toBeNull();
    expect(parseExpectedExternalRuntimeJobNameFromMetaCommand(" kubectl job/agent-run-1")).toBeNull();
    expect(parseExpectedExternalRuntimeJobNameFromMetaCommand("kubectl job/-agent-run-1")).toBeNull();
    expect(parseExpectedExternalRuntimeJobNameFromMetaCommand("kubectl job/agent-run-1-")).toBeNull();
    expect(parseExpectedExternalRuntimeJobNameFromMetaCommand("kubectl job/agent/run-1")).toBeNull();
    expect(parseExpectedExternalRuntimeJobNameFromMetaCommand("kubectl job/")).toBeNull();
  });

  it("rejects a Job name longer than the 63-character Kubernetes label limit", () => {
    const tooLong = `agent-${"a".repeat(60)}`;
    expect(tooLong.length).toBeGreaterThan(63);
    expect(parseExpectedExternalRuntimeJobNameFromMetaCommand(`kubectl job/${tooLong}`)).toBeNull();
  });
});
