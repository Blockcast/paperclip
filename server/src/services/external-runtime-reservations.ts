import { randomUUID } from "node:crypto";
import { and, asc, eq, isNotNull, isNull, lt, ne, notExists, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { externalRuntimeReservations, heartbeatRuns, worktreeClaims } from "@paperclipai/db";
import {
  recordExternalRuntimeReservationEvent,
  setExternalRuntimeReservationMetrics,
} from "./metrics.js";
import { logger } from "../middleware/logger.js";
import { canClaimPrReviewTask } from "./pr-review-dispatch-lock.js";
import {
  K8S_ISOLATION_RETRY_AT_CONTEXT_KEY,
  K8S_ISOLATION_WAIT_KEY_CONTEXT_KEY,
} from "./dispatch-readiness.js";

const DEFAULT_EXTERNAL_RUNTIME_SLOT_ID = 0;

export type ExternalRuntimeReservation = typeof externalRuntimeReservations.$inferSelect;
export type ExternalRuntimeIsolationMode = "shared" | "run" | "workspace";

const ACTIVE_RUNTIME_SLOT_CONSTRAINT = "external_runtime_reservations_active_slot_idx";
const ACTIVE_ISOLATION_WRITER_CONSTRAINT = "external_runtime_reservations_active_isolation_writer_idx";
// BLO-48769: a queued waiter only holds its place while it is still retrying.
// Deferral re-stamps the retry time at most 5 min apart, so a waiter whose stamp
// is older than this has stopped contending (paused, budget-blocked, cancelled
// upstream) and must not hold the key idle for younger runs.
const ISOLATION_WAITER_LIVENESS_MS = 10 * 60_000;

function liveIsolationWaiters(isolationKey: string, now: Date) {
  return and(
    eq(heartbeatRuns.status, "queued"),
    sql`${heartbeatRuns.contextSnapshot} ->> ${K8S_ISOLATION_WAIT_KEY_CONTEXT_KEY} = ${isolationKey}`,
    // Postgres does not order predicate evaluation, so the cast can see any
    // queued row; guard it so one malformed stamp cannot fail every bind.
    sql`(CASE WHEN (${heartbeatRuns.contextSnapshot} ->> ${K8S_ISOLATION_RETRY_AT_CONTEXT_KEY}) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' THEN (${heartbeatRuns.contextSnapshot} ->> ${K8S_ISOLATION_RETRY_AT_CONTEXT_KEY})::timestamptz END) > ${new Date(now.getTime() - ISOLATION_WAITER_LIVENESS_MS).toISOString()}::timestamptz`,
  );
}

/**
 * PEN-5684: which of this module's three refusals raised the conflict.
 *
 * Carried as a field rather than inferred downstream from `conflictingRunId`,
 * because that id cannot distinguish them -- all three populate it, and
 * `elder_waiter` names a run that holds NOTHING (it is merely older and still
 * contending). Reading "there is a conflicting run id" as "the tree is busy"
 * is the specific inversion this field exists to prevent: under `elder_waiter`
 * the tree is frequently free and the cycle was spent on seniority, not on
 * contention.
 */
export type ExternalRuntimeIsolationConflictCause =
  /** Another live run owns the single-writer index for this key. */
  | "active_writer"
  /** An OLDER live waiter is queued on this key, so this run yields (BLO-48769). */
  | "elder_waiter"
  /** An unreleased pre-migration `legacy` reservation blocks every keyed bind. */
  | "legacy_writer";

export class ExternalRuntimeIsolationConflictError extends Error {
  readonly code = "external_runtime_isolation_conflict";

  constructor(
    readonly runId: string,
    readonly isolationKey: string,
    readonly conflictingRunId: string | null,
    readonly conflictCause: ExternalRuntimeIsolationConflictCause = "active_writer",
  ) {
    super(
      `External runtime run ${runId} cannot acquire writer ownership for ${isolationKey}`
      + (conflictingRunId ? `; active run ${conflictingRunId} already owns it` : "")
      + ` (cause: ${conflictCause})`,
    );
    this.name = "ExternalRuntimeIsolationConflictError";
  }
}

/**
 * BLO-28865: a `launched` reservation whose incoming Job name disagrees with
 * the one already stamped on it. Split out from the generic "no longer
 * launchable" error because it is a materially different condition with a
 * different operator response.
 *
 * Generic non-launchable means the reservation moved on (released, re-armed,
 * raced) -- the run lost, and retrying is the answer. A name MISMATCH means
 * the reservation is intact and correct and the *caller* changed identity
 * underneath it: an adapter-type change re-prefixes the Job name
 * (`agent-opencode-*` -> `ac-*`), so every launch for that agent throws while
 * the unreleased row keeps holding the slot. Retrying never clears it.
 *
 * Carrying the ids as fields rather than only interpolating them into a
 * message means the mismatch is greppable and can be counted separately -- the
 * pre-BLO-28865 code swallowed both conditions into one string, which is why
 * the wedge was diagnosed by a human reading logs instead of by a metric.
 */
export class ExternalRuntimeJobNameMismatchError extends Error {
  readonly code = "external_runtime_job_name_mismatch";

  constructor(
    readonly runId: string,
    readonly reservationId: string,
    readonly expectedJobName: string | null,
    readonly receivedJobName: string,
  ) {
    super(
      `External runtime reservation ${reservationId} for run ${runId} is launched under a different Job name: `
      + `expected ${expectedJobName ?? "<none>"}, received ${receivedJobName}. `
      + "This is the adapter-type-change strand shape (BLO-28865): the reservation still holds the "
      + "pre-change Job identity, so it cannot be re-armed without leaking that Job.",
    );
    this.name = "ExternalRuntimeJobNameMismatchError";
  }
}

function isConstraintConflict(error: unknown, expectedConstraint: string): boolean {
  let current: unknown = error;
  for (let depth = 0; current && depth < 6; depth += 1) {
    if (typeof current !== "object") return false;
    const candidate = current as {
      code?: unknown;
      constraint?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    const constraint = candidate.constraint ?? candidate.constraint_name;
    if (candidate.code === "23505" && constraint === expectedConstraint) return true;
    current = candidate.cause;
  }
  return false;
}

export function externalRuntimeReservationCanRelease(
  reservation: Pick<ExternalRuntimeReservation, "state" | "jobName" | "expectedJobName">,
  observedJobPhase: "active" | "succeeded" | "failed" | "missing" | null,
  unidentifiedLaunchFinished = false,
): boolean {
  if (reservation.jobName || reservation.expectedJobName) {
    return observedJobPhase !== null && observedJobPhase !== "active";
  }
  return reservation.state === "reserved"
    || reservation.state === "launching"
    || (reservation.state === "release_pending" && unidentifiedLaunchFinished);
}

export async function refreshExternalRuntimeReservationMetrics(db: Db, now = new Date()): Promise<void> {
  const [snapshot] = await db
    .select({
      active: sql<number>`count(*)`,
      oldestReservedAt: sql<Date | null>`min(${externalRuntimeReservations.reservedAt})`,
    })
    .from(externalRuntimeReservations)
    .where(isNull(externalRuntimeReservations.releasedAt));
  const oldestMs = snapshot?.oldestReservedAt
    ? new Date(snapshot.oldestReservedAt).getTime()
    : now.getTime();
  setExternalRuntimeReservationMetrics({
    active: Number(snapshot?.active ?? 0),
    oldestAgeSeconds: Math.max(0, (now.getTime() - oldestMs) / 1000),
  });
}

function refreshExternalRuntimeReservationMetricsBestEffort(
  db: Db,
  now: Date,
  operation: string,
) {
  void refreshExternalRuntimeReservationMetrics(db, now).catch((err) => {
    logger.warn({ err, operation }, "failed to refresh external-runtime reservation metrics");
  });
}

type ExternalRuntimeClaim = {
  run: typeof heartbeatRuns.$inferSelect;
  reservation: ExternalRuntimeReservation;
};

/**
 * Why an external-lifecycle claim did not take the run (PEN-5316).
 *
 * These three were a single `null` before, and they are not the same finding —
 * they sit on opposite sides of the question PEN-5316 was filed to settle, and
 * they merge on exactly the seats it was filed about (`claude_k8s` and
 * `opencode_k8s` are the external-lifecycle adapters, and the two busiest seats
 * run `claude_k8s`).
 *
 * - `task_held` — an exclusive PR-review task key is held by another run. The
 *   row stays `queued` and `isDispatchRankReady` does not screen this, so the
 *   claimable-age gauge keeps aging a row the claim path will never take.
 * - `run_not_queued` — the row left `queued` under this pass. A lost race for
 *   work that WAS claimable, same meaning as the non-external CAS loss.
 * - `slots_exhausted` — every slot in the pool was already taken. The global
 *   external pool, not the per-seat ceiling, is the binding constraint.
 */
export type ExternalRuntimeClaimRefusal = "task_held" | "run_not_queued" | "slots_exhausted";

type ExternalRuntimeClaimOutcome = {
  claimed: ExternalRuntimeClaim | null;
  taskBlocked: boolean;
  /**
   * Null when `claimed` is set. `slots_exhausted` here means "this slot was
   * taken" — only the pool caller, which knows whether any slot remained, can
   * promote that to the pool-level verdict.
   */
  refusal: ExternalRuntimeClaimRefusal | null;
};

async function claimRunWithExternalRuntimeSlotOutcome(
  db: Db,
  runId: string,
  claimedAt: Date,
  slotId = DEFAULT_EXTERNAL_RUNTIME_SLOT_ID,
  options: { exclusivePrReviewTaskKey?: string } = {},
): Promise<ExternalRuntimeClaimOutcome> {
  let outcome: ExternalRuntimeClaimOutcome;
  try {
    outcome = await db.transaction(async (tx) => {
      if (
        options.exclusivePrReviewTaskKey &&
        !(await canClaimPrReviewTask(tx, options.exclusivePrReviewTaskKey))
      ) {
        return { claimed: null, taskBlocked: true, refusal: "task_held" };
      }
      const run = await tx
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (!run || run.status !== "queued") {
        // The row left `queued` under us. Not a capacity limit: a lost race
        // for work that was claimable, so it reads the same as the
        // non-external CAS loss and must not be filed under the pool.
        return { claimed: null, taskBlocked: false, refusal: "run_not_queued" };
      }

      let reservation = await tx
        .select()
        .from(externalRuntimeReservations)
        .where(eq(externalRuntimeReservations.runId, run.id))
        .then((rows) => rows[0] ?? null);

      if (reservation?.releasedAt) {
        reservation = await tx
          .update(externalRuntimeReservations)
          .set({
            id: randomUUID(),
            slotId,
            state: "reserved",
            expectedJobName: null,
            jobName: null,
            jobUid: null,
            isolationMode: "pending",
            isolationKey: `pending:${run.id}`,
            isolationBoundAt: claimedAt,
            reservedAt: claimedAt,
            launchingAt: null,
            launchedAt: null,
            releasedAt: null,
            releaseReason: null,
            createdAt: claimedAt,
            updatedAt: claimedAt,
          })
          .where(and(
            eq(externalRuntimeReservations.id, reservation.id),
            isNotNull(externalRuntimeReservations.releasedAt),
          ))
          .returning()
          .then((rows) => rows[0] ?? null);
      } else if (!reservation) {
        reservation = await tx
          .insert(externalRuntimeReservations)
          .values({
            companyId: run.companyId,
            agentId: run.agentId,
            runId: run.id,
            slotId,
            state: "reserved",
            isolationMode: "pending",
            isolationKey: `pending:${run.id}`,
            isolationBoundAt: claimedAt,
            reservedAt: claimedAt,
            createdAt: claimedAt,
            updatedAt: claimedAt,
          })
          .onConflictDoNothing()
          .returning()
          .then((rows) => rows[0] ?? null);
      }
      // The slot row was taken by a concurrent claim (onConflictDoNothing, or
      // the released-reservation update lost its race). This slot is busy.
      if (!reservation) return { claimed: null, taskBlocked: false, refusal: "slots_exhausted" };

      const updatedRun = await tx
        .update(heartbeatRuns)
        .set({
          status: "running",
          error: null,
          errorCode: null,
          startedAt: run.startedAt ?? claimedAt,
          updatedAt: claimedAt,
        })
        .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "queued")))
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!updatedRun) {
        throw new Error(`External runtime reservation ${reservation.id} could not claim queued run ${run.id}`);
      }
      return { claimed: { run: updatedRun, reservation }, taskBlocked: false, refusal: null };
    });
  } catch (error) {
    if (!isConstraintConflict(error, ACTIVE_RUNTIME_SLOT_CONSTRAINT)) throw error;
    // The active-slot uniqueness constraint fired: this slot is occupied.
    outcome = { claimed: null, taskBlocked: false, refusal: "slots_exhausted" };
  }

  return outcome;
}

/**
 * Emit one claim event per dispatch attempt instead of per slot probe.
 *
 * A pool claim probes slots until it finds a free one. A probe that encounters
 * an occupied slot is an internal step of that one dispatch attempt, not a
 * separate contention event. Recording here keeps the metric aligned with the
 * externally visible claim result and avoids one aggregate refresh per probe.
 */
function recordExternalRuntimeClaimAttempt(db: Db, claimedAt: Date, claimed: boolean) {
  recordExternalRuntimeReservationEvent(claimed ? "reserved" : "contended");
  refreshExternalRuntimeReservationMetricsBestEffort(db, claimedAt, "claim");
}

export async function claimRunWithExternalRuntimeSlot(
  db: Db,
  runId: string,
  claimedAt: Date,
  slotId = DEFAULT_EXTERNAL_RUNTIME_SLOT_ID,
  options: { exclusivePrReviewTaskKey?: string } = {},
): Promise<ExternalRuntimeClaim | null> {
  const outcome = await claimRunWithExternalRuntimeSlotOutcome(
    db,
    runId,
    claimedAt,
    slotId,
    options,
  );
  recordExternalRuntimeClaimAttempt(db, claimedAt, Boolean(outcome.claimed));
  return outcome.claimed;
}

export async function claimRunWithExternalRuntimeSlotPool(
  db: Db,
  runId: string,
  claimedAt: Date,
  maxSlots: number,
  options: {
    exclusivePrReviewTaskKey?: string;
    /**
     * PEN-5316: name WHY the pool refused, so the caller's refusal arm can
     * separate the three populations this `null` used to merge. Reporting
     * only — the return value and the loop below are unchanged.
     */
    onRefusal?: (refusal: ExternalRuntimeClaimRefusal) => void;
  } = {},
) {
  const slotCount = Math.max(1, Math.floor(maxSlots));
  // Remembered rather than returned early: a `run_not_queued` outcome makes
  // every remaining slot pointless, but bailing on it would change dispatch
  // behavior. This change is observational, so the loop keeps its exact shape
  // and the reason is promoted after it.
  let sawRunNotQueued = false;
  for (let slotId = 0; slotId < slotCount; slotId += 1) {
    const outcome = await claimRunWithExternalRuntimeSlotOutcome(
      db,
      runId,
      claimedAt,
      slotId,
      options,
    );
    if (outcome.claimed) {
      recordExternalRuntimeClaimAttempt(db, claimedAt, true);
      return outcome.claimed;
    }
    if (outcome.refusal === "run_not_queued") sawRunNotQueued = true;
    if (outcome.taskBlocked) {
      recordExternalRuntimeClaimAttempt(db, claimedAt, false);
      options.onRefusal?.("task_held");
      return null;
    }
  }
  recordExternalRuntimeClaimAttempt(db, claimedAt, false);
  // A row that left the queue outranks "every slot busy": the pool never had a
  // chance to be the constraint, so attributing it to pool capacity would
  // manufacture evidence for the wrong fork.
  options.onRefusal?.(sawRunNotQueued ? "run_not_queued" : "slots_exhausted");
  return null;
}

export async function getActiveExternalRuntimeReservation(
  // Accepts a transaction too: the lifecycle finalizer re-reads the
  // reservation under the run-row lock it already holds (BLO-33019).
  db: Pick<Db, "select">,
  runId: string,
): Promise<ExternalRuntimeReservation | null> {
  return db
    .select()
    .from(externalRuntimeReservations)
    .where(and(
      eq(externalRuntimeReservations.runId, runId),
      isNull(externalRuntimeReservations.releasedAt),
    ))
    .then((rows) => rows[0] ?? null);
}

/**
 * PEN-5684: does this key name a resource only THIS run can ever bind?
 *
 * The single axis every shared-key rule in this module must test. Each of the
 * three -- the per-key advisory lock, the BLO-48769 elder-waiter yield, and the
 * release-side wake -- used to ask `isolationMode !== "run"` instead, which was
 * a sound proxy only until BLO-31443 split `reservationKey` (the SHARED tree a
 * run writes, and what is bound here) from `isolationKey` (the run's private
 * filesystem identity, which still names the mode). After that split a mode-
 * `run` bind can carry a shared `workspace-tree:` key, and all three rules
 * silently stopped applying to it.
 *
 * Stated once, on purpose: the first fix moved only the yield, which left the
 * release-side wake mode-gated and so made the elder yield without anything
 * waking it -- the same axis error, one call site over.
 *
 * The three per-run shapes are enumerated rather than prefix-matched because a
 * prefix test would also swallow a hypothetical shared key that happened to
 * start with one of these words.
 */
function isRunUniqueIsolationKey(isolationKey: string, runId: string): boolean {
  return isolationKey === `run:${runId}`
    || isolationKey === `pending:${runId}`
    || isolationKey === `legacy:${runId}`;
}

/**
 * Serializes a SHARED-KEY isolation bind against the two things it races, and
 * nothing else. "Shared-key" rather than "non-`run`": see
 * `isRunUniqueIsolationKey`.
 *
 * - Other binds of the same key: an exclusive lock on the key keeps the
 *   check-then-act below (writer drift, the elder-waiter rule of BLO-48769)
 *   atomic per key, as the unique writer index alone cannot.
 * - Rolling-upgrade legacy inserts: the 0131 trigger takes 748293011
 *   exclusively, so binders hold it shared. Binders never exclude each other
 *   on it.
 *
 * This used to be one exclusive 748293011 for every bind, which queued every
 * shared/workspace bind in the fleet behind whichever holder was slowest --
 * each waiter pinning a pooled connection (BLO-52499).
 */
export async function lockExternalRuntimeIsolationBinding(
  tx: Pick<Db, "execute">,
  isolationKey: string,
): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(748293011)`);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:external-runtime-isolation:${isolationKey}`}, 0))`,
  );
}

export async function bindExternalRuntimeReservationIsolation(
  db: Db,
  input: {
    runId: string;
    reservationId: string;
    isolationMode: ExternalRuntimeIsolationMode;
    isolationKey: string;
    /**
     * BLO-68875: a reattach re-runs setup for a run whose Job is already live, and
     * recomputes the reservation key from the issue as it is NOW -- once the first
     * pass has attached an execution workspace to the issue that is `workspace:<id>`,
     * not the `workspace-tree:<key>` the run bound. The run already owns its binding,
     * so a differing key is not drift to fail on; keep what it holds.
     */
    adoptPersistedBinding?: boolean;
    now?: Date;
  },
): Promise<ExternalRuntimeReservation> {
  const now = input.now ?? new Date();
  try {
    return await db.transaction(async (tx) => {
      // PEN-5684: keyed on the KEY, not the mode. A mode-`run` tree-scoped bind
      // races other binds of that tree exactly as a mode-`workspace` one does,
      // and the docblock above promises this lock makes the elder-waiter rule
      // below atomic per key -- a promise that was false for this population
      // while the gate tested the mode.
      if (!isRunUniqueIsolationKey(input.isolationKey, input.runId)) {
        await lockExternalRuntimeIsolationBinding(tx, input.isolationKey);
      }
      const existing = await tx
        .select()
        .from(externalRuntimeReservations)
        .where(and(
          eq(externalRuntimeReservations.id, input.reservationId),
          eq(externalRuntimeReservations.runId, input.runId),
          isNull(externalRuntimeReservations.releasedAt),
        ))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (!existing) {
        throw new Error(`External runtime reservation no longer owns isolation binding for run ${input.runId}`);
      }
      if (existing.state === "release_pending" || existing.state === "released") {
        throw new Error(`External runtime reservation for run ${input.runId} is no longer active`);
      }
      const pendingIsolationKey = `pending:${input.runId}`;
      // BLO-21256: `replaceableBinding` is the ONLY gate standing between the
      // legacyWriter check / UPDATE below (which can throw
      // ExternalRuntimeIsolationConflictError) and a reservation that has
      // already been bound to a real isolationMode. That matters because Job
      // identity (expectedJobName/jobName) is never stamped onto a
      // reservation until AFTER a bind call for it has succeeded without
      // throwing (see markExternalRuntimeReservationLaunching /
      // recordExpectedExternalRuntimeJobName / recordExternalRuntimeJobIdentity
      // callers in heartbeat.ts) -- so by the time a run's own k8s Job can
      // exist, `replaceableBinding` is already false for it, and this
      // function can only no-op or throw the plain drift Error below, never
      // the conflict error. deferRunForK8sIsolationConflict() in heartbeat.ts
      // relies on this to avoid stranding a live Job when it reacts to
      // ExternalRuntimeIsolationConflictError. Do not loosen this gate (e.g.
      // to retry the legacyWriter/UPDATE path for an already-bound
      // reservation) without re-proving that invariant --
      // heartbeat-external-runtime-retry.test.ts pins it.
      const replaceableBinding =
        (existing.isolationMode === "pending" && existing.isolationKey === pendingIsolationKey) ||
        (existing.isolationMode === "legacy" && existing.isolationKey === `legacy:${input.runId}`);
      if (!replaceableBinding && (existing.isolationKey || existing.isolationMode)) {
        if (existing.isolationKey === input.isolationKey && existing.isolationMode === input.isolationMode) {
          return existing;
        }
        if (input.adoptPersistedBinding) {
          // Expected successor is workspace-tree:<key> -> workspace:<id>; warn only on any other drift.
          const expectedSuccessor = existing.isolationKey?.startsWith("workspace-tree:") === true
            && input.isolationKey.startsWith("workspace:");
          logger[expectedSuccessor ? "debug" : "warn"]({
            runId: input.runId,
            persisted: `${existing.isolationMode}/${existing.isolationKey}`,
            received: `${input.isolationMode}/${input.isolationKey}`,
          }, "reattach adopted a persisted isolation binding that differs from the recomputed one");
          return existing;
        }
        throw new Error(
          `External runtime isolation binding drift for run ${input.runId}: `
          + `persisted ${existing.isolationMode ?? "<none>"}/${existing.isolationKey ?? "<none>"}, `
          + `received ${input.isolationMode}/${input.isolationKey}`,
        );
      }
      // PEN-5684: `isolationMode` is the WRONG AXIS to ask "can another run bind
      // this key too?", and reading it as that proxy silently disabled the
      // fairness yield below for the entire shared-checkout population.
      //
      // BLO-31443 split the two keys apart: `isolationMode`/`isolationKey` name
      // the run's PRIVATE filesystem identity, while the key actually bound here
      // is `reservationKey` (see the call site in heartbeat.ts, which passes
      // `k8sIsolationIdentity.reservationKey` as `input.isolationKey`), and
      // `withTreeScopedReservationKey` substitutes a SHARED
      // `workspace-tree:<treeKey>` into it while leaving the mode untouched. So
      // mode `run` no longer implies a run-unique key: an agent at effective
      // concurrency > 1 running `project_primary` takes the `run` branch of
      // `resolveK8sRunIsolationIdentity` and binds
      // `workspace-tree:project-primary:<pwid>` -- the one shared checkout every
      // seat contends for. Gating on the mode skipped the elder check for
      // exactly those runs.
      //
      // Measured: `paperclip_k8s_isolation_conflict_deferrals_total` carried
      // `elder_waiter` on 143 of 238 `workspace`-shape cycles and 0 of 539
      // `workspace-tree:project-primary` cycles (2026-11-06) -- not rare, an
      // absent series. That is the shape whose attempt tail runs to ~55 while
      // the shape with the yield stops dead at 21, and it is where attempt 48
      // on Cto (11-02) and 28 on Devops (11-05) came from.
      //
      // This is BLO-19422's defect shape repeated: `agent-shared` was likewise
      // judged "already stricter" on the AGENT axis while carrying no tree
      // scope at all. Test the key, not the mode.
      const bindsRunUniqueKey = isRunUniqueIsolationKey(input.isolationKey, input.runId);
      // The `legacy_writer` screen is deliberately LEFT on the mode test. It is
      // an unconditional block on every keyed bind rather than a per-key
      // comparison, so widening it would newly refuse the whole mode-`run`
      // population the moment one unreleased pre-migration reservation existed
      // -- a much larger blast radius than the defect being fixed here, and a
      // separate decision. `legacy` rows are pre-migration and expected to be
      // absent; if that ever stops being true this asymmetry is the thing to
      // revisit.
      if (input.isolationMode !== "run") {
        const legacyWriter = await tx
          .select({ runId: externalRuntimeReservations.runId })
          .from(externalRuntimeReservations)
          .where(and(
            eq(externalRuntimeReservations.isolationMode, "legacy"),
            isNull(externalRuntimeReservations.releasedAt),
            ne(externalRuntimeReservations.runId, input.runId),
          ))
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (legacyWriter) {
          throw new ExternalRuntimeIsolationConflictError(
            input.runId,
            input.isolationKey,
            legacyWriter.runId,
            "legacy_writer",
          );
        }
      }
      // BLO-48769: the writer goes to the oldest live waiter on this key, not
      // to whichever run reaches bind first after a release (usually the
      // releasing agent's own next run, or a waiter on a shorter backoff).
      // A younger run yields by taking the normal conflict/defer path.
      //
      // PEN-5684: keyed on `bindsRunUniqueKey`, not on the mode -- see above.
      // A genuinely run-unique key can have no other waiter by construction, so
      // skipping it there is an optimisation; skipping it for a tree-scoped
      // mode-`run` bind was the defect.
      if (!bindsRunUniqueKey) {
        const self = await tx
          .select({ createdAt: heartbeatRuns.createdAt })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, input.runId))
          .then((rows) => rows[0] ?? null);
        if (self) {
          const elder = await tx
            .select({ id: heartbeatRuns.id })
            .from(heartbeatRuns)
            .where(and(
              liveIsolationWaiters(input.isolationKey, now),
              ne(heartbeatRuns.id, input.runId),
              or(
                lt(heartbeatRuns.createdAt, self.createdAt),
                and(eq(heartbeatRuns.createdAt, self.createdAt), lt(heartbeatRuns.id, input.runId)),
              ),
            ))
            .limit(1)
            .then((rows) => rows[0] ?? null);
          if (elder) {
            throw new ExternalRuntimeIsolationConflictError(
              input.runId,
              input.isolationKey,
              elder.id,
              "elder_waiter",
            );
          }
        }
      }

      const reservation = await tx
        .update(externalRuntimeReservations)
        .set({
          isolationMode: input.isolationMode,
          isolationKey: input.isolationKey,
          isolationBoundAt: now,
          updatedAt: now,
        })
        .where(and(
          eq(externalRuntimeReservations.id, input.reservationId),
          eq(externalRuntimeReservations.runId, input.runId),
          isNull(externalRuntimeReservations.releasedAt),
          or(
            and(
              eq(externalRuntimeReservations.isolationMode, "pending"),
              eq(externalRuntimeReservations.isolationKey, pendingIsolationKey),
            ),
            and(
              eq(externalRuntimeReservations.isolationMode, "legacy"),
              eq(externalRuntimeReservations.isolationKey, `legacy:${input.runId}`),
            ),
          ),
          or(
            eq(externalRuntimeReservations.state, "reserved"),
            eq(externalRuntimeReservations.state, "launching"),
            eq(externalRuntimeReservations.state, "launched"),
          ),
        ))
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!reservation) {
        throw new Error(`External runtime reservation no longer owns isolation binding for run ${input.runId}`);
      }
      return reservation;
    });
  } catch (error) {
    if (!isConstraintConflict(error, ACTIVE_ISOLATION_WRITER_CONSTRAINT)) throw error;
    const conflicting = await db
      .select({ runId: externalRuntimeReservations.runId })
      .from(externalRuntimeReservations)
      .where(and(
        eq(externalRuntimeReservations.isolationKey, input.isolationKey),
        isNull(externalRuntimeReservations.releasedAt),
        ne(externalRuntimeReservations.runId, input.runId),
      ))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    throw new ExternalRuntimeIsolationConflictError(
      input.runId,
      input.isolationKey,
      conflicting?.runId ?? null,
      "active_writer",
    );
  }
}

export async function markExternalRuntimeReservationLaunching(
  db: Db,
  runId: string,
  now = new Date(),
): Promise<ExternalRuntimeReservation | null> {
  const reservation = await db
    .update(externalRuntimeReservations)
    .set({
      state: "launching",
      launchingAt: sql`coalesce(${externalRuntimeReservations.launchingAt}, ${now.toISOString()}::timestamptz)`,
      updatedAt: now,
    })
    .where(and(
      eq(externalRuntimeReservations.runId, runId),
      isNull(externalRuntimeReservations.releasedAt),
      eq(externalRuntimeReservations.state, "reserved"),
    ))
    .returning()
    .then((rows) => rows[0] ?? null);
  if (reservation) {
    recordExternalRuntimeReservationEvent("launching");
    return reservation;
  }
  const active = await getActiveExternalRuntimeReservation(db, runId);
  return active?.state === "launching" ? active : null;
}

export async function rearmExternalRuntimeReservationForRetry(
  db: Db,
  input: { runId: string; reservationId: string; now?: Date },
): Promise<ExternalRuntimeReservation | null> {
  const now = input.now ?? new Date();
  const reservation = await db
    .update(externalRuntimeReservations)
    .set({
      state: "launching",
      expectedJobName: null,
      jobName: null,
      jobUid: null,
      launchingAt: now,
      launchedAt: null,
      updatedAt: now,
    })
    .where(and(
      eq(externalRuntimeReservations.id, input.reservationId),
      eq(externalRuntimeReservations.runId, input.runId),
      isNull(externalRuntimeReservations.releasedAt),
      or(
        eq(externalRuntimeReservations.state, "launching"),
        eq(externalRuntimeReservations.state, "launched"),
      ),
      // BLO-33019: the lifecycle reaper finalizes a run with a status CAS on
      // heartbeat_runs and re-reads this reservation under the run row's lock
      // right before that write. Taking the same lock here, and requiring the
      // run to still be running, serializes the two: whichever commits first
      // wins and the other is a no-op, instead of a re-armed reservation
      // pointing a replacement launch at a run that is already `failed`.
      sql`${externalRuntimeReservations.runId} in (
        select ${heartbeatRuns.id} from ${heartbeatRuns}
        where ${heartbeatRuns.id} = ${input.runId} and ${heartbeatRuns.status} = 'running'
        for update
      )`,
    ))
    .returning()
    .then((rows) => rows[0] ?? null);
  if (reservation) recordExternalRuntimeReservationEvent("launching");
  return reservation;
}

export async function requireExternalRuntimeLaunchOwnership(
  db: Db,
  input: { runId: string; reservationId: string },
): Promise<ExternalRuntimeReservation> {
  const reservation = await getActiveExternalRuntimeReservation(db, input.runId);
  if (reservation?.id !== input.reservationId || reservation.state !== "launching") {
    throw new Error(`External runtime reservation no longer owns launch for run ${input.runId}`);
  }
  return reservation;
}

export async function requireExternalRuntimeExecutionOwnership(
  db: Db,
  input: {
    runId: string;
    reservationId: string;
    jobName?: string | null;
    jobUid?: string | null;
  },
): Promise<ExternalRuntimeReservation> {
  const reservation = await getActiveExternalRuntimeReservation(db, input.runId);
  if (reservation?.id !== input.reservationId) {
    throw new Error(`External runtime reservation no longer owns execution for run ${input.runId}`);
  }
  if (reservation.state === "launching") return reservation;
  if (
    reservation.state === "launched"
    && reservation.jobName
    && reservation.jobUid
    && reservation.jobName === input.jobName
    && reservation.jobUid === input.jobUid
  ) {
    return reservation;
  }
  throw new Error(`External runtime reservation has no exact executable Job for run ${input.runId}`);
}

export async function releaseExternalRuntimeReservation(
  db: Db,
  input: { runId: string; reason: string; now?: Date },
): Promise<ExternalRuntimeReservation | null> {
  const now = input.now ?? new Date();
  const reservation = await db
    .update(externalRuntimeReservations)
    .set({
      state: "released",
      releasedAt: now,
      releaseReason: sql`coalesce(${externalRuntimeReservations.releaseReason}, ${input.reason})`,
      updatedAt: now,
    })
    .where(and(
      eq(externalRuntimeReservations.runId, input.runId),
      isNull(externalRuntimeReservations.releasedAt),
    ))
    .returning()
    .then((rows) => rows[0] ?? null);
  if (reservation) {
    // A run that ended kept its worktree claims for this reservation, and the collector
    // never visits a shared directory to drop them.
    await db
      .delete(worktreeClaims)
      .where(and(
        eq(worktreeClaims.heartbeatRunId, input.runId),
        notExists(db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.status, "running")))),
      ))
      .catch((error) => {
        logger.warn({ error, runId: input.runId }, "failed to release worktree claims with the reservation");
      });
    recordExternalRuntimeReservationEvent("released");
    refreshExternalRuntimeReservationMetricsBestEffort(db, now, "release");
    // PEN-5684: the acquire side and the release side MUST test the same axis.
    // While this was mode-gated and the yield was not, a released mode-`run`
    // tree writer woke nobody: every younger contender yielded to the elder,
    // and the elder then waited out its own backoff (up to ~5 min) on a tree
    // that was already free. That is precisely the dead time BLO-48769's wake
    // exists to remove, re-introduced on the hottest key shape.
    //
    // `pending:`/`legacy:` keys are per-run by construction, so they stay
    // excluded here exactly as they were under the old mode test -- no waiter
    // can be stamped with one, and the predicate saves the pointless lookup.
    if (
      reservation.isolationKey
      && !isRunUniqueIsolationKey(reservation.isolationKey, reservation.runId)
    ) {
      await wakeOldestIsolationWaiter(db, reservation.isolationKey, now).catch((error) => {
        logger.warn({ error, isolationKey: reservation.isolationKey }, "failed to wake oldest isolation waiter");
      });
    }
  }
  return reservation;
}

// BLO-48769: a released writer would otherwise sit idle until the oldest
// waiter's backoff (up to 5 min) expires, since younger contenders now yield to
// it. Pull that one waiter's retry stamp forward to now so the next dispatch
// pass admits it.
async function wakeOldestIsolationWaiter(db: Db, isolationKey: string, now: Date) {
  const oldest = await db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(liveIsolationWaiters(isolationKey, now))
    .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (!oldest) return;
  await db
    .update(heartbeatRuns)
    .set({
      contextSnapshot: sql`jsonb_set(${heartbeatRuns.contextSnapshot}, ${`{${K8S_ISOLATION_RETRY_AT_CONTEXT_KEY}}`}::text[], to_jsonb(${now.toISOString()}::text))`,
    })
    .where(and(eq(heartbeatRuns.id, oldest.id), eq(heartbeatRuns.status, "queued")));
}

export async function recordExpectedExternalRuntimeJobName(
  db: Db,
  input: {
    runId: string;
    jobName: string;
    reservationId?: string;
    slotId?: number;
    now?: Date;
  },
): Promise<ExternalRuntimeReservation | null> {
  const now = input.now ?? new Date();
  const reservation = await db
    .update(externalRuntimeReservations)
    .set({ expectedJobName: input.jobName, updatedAt: now })
    .where(and(
      eq(externalRuntimeReservations.runId, input.runId),
      isNull(externalRuntimeReservations.releasedAt),
      input.reservationId ? eq(externalRuntimeReservations.id, input.reservationId) : sql`true`,
      input.slotId !== undefined ? eq(externalRuntimeReservations.slotId, input.slotId) : sql`true`,
      or(
        and(
          eq(externalRuntimeReservations.state, "launching"),
          or(
            isNull(externalRuntimeReservations.expectedJobName),
            eq(externalRuntimeReservations.expectedJobName, input.jobName),
          ),
        ),
        and(
          eq(externalRuntimeReservations.state, "launched"),
          eq(externalRuntimeReservations.expectedJobName, input.jobName),
          eq(externalRuntimeReservations.jobName, input.jobName),
          isNotNull(externalRuntimeReservations.jobUid),
        ),
      ),
    ))
    .returning()
    .then((rows) => rows[0] ?? null);
  if (reservation) return reservation;

  const active = await getActiveExternalRuntimeReservation(db, input.runId);
  if (active) {
    // BLO-28865: name the mismatch instead of folding it into the generic
    // message. `launched` + a differing expectedJobName is the adapter-type
    // strand: the reservation is healthy, the incoming identity is not. It
    // gets its own error type and its own metric event so it is separable from
    // "this reservation moved on", which is retryable and routine.
    if (
      active.state === "launched"
      && active.expectedJobName !== null
      && active.expectedJobName !== input.jobName
    ) {
      recordExternalRuntimeReservationEvent("name_mismatch");
      logger.error(
        {
          runId: input.runId,
          reservationId: active.id,
          reservationState: active.state,
          expectedJobName: active.expectedJobName,
          receivedJobName: input.jobName,
        },
        "external-runtime reservation launched under a different Job name (adapter-type strand)",
      );
      throw new ExternalRuntimeJobNameMismatchError(
        input.runId,
        active.id,
        active.expectedJobName,
        input.jobName,
      );
    }
    throw new Error(
      `External runtime reservation for run ${input.runId} is no longer launchable: `
      + `state ${active.state}, expected ${active.expectedJobName ?? "<none>"}, received ${input.jobName}`,
    );
  }
  return null;
}

/**
 * The identity matched, but the reservation began releasing (its Job finished)
 * between the caller's unlocked read and this stamp's locked re-read. Typed so
 * the heartbeat reaper can tell this benign finalize race from a real mismatch.
 */
export class ExternalRuntimeReservationReleasePendingError extends Error {
  constructor(runId: string) {
    super(`External runtime reservation for run ${runId} is not launchable from release_pending`);
    this.name = "ExternalRuntimeReservationReleasePendingError";
  }
}

/**
 * Stamps the observed Job name/UID onto the run's active reservation. This is
 * the "did we win or lose the create/stamp race" checkpoint: `createNamespacedJob`
 * happens in an external adapter package (outside this repo) and can succeed
 * even after the reservation gating it has been released -- reaped as
 * `process_lost` (pre-adapter, unstamped) or reclaimed by a fresh dispatch of
 * the same run id. A `null` return means EXACTLY that: no active
 * (`releasedAt IS NULL`) reservation existed for this run when the stamp
 * arrived. The caller MUST treat the reported Job as orphaned and delete it by
 * its exact observed name/UID (+ run/agent-id labels) -- never by reservation
 * state, which is by definition gone in this branch. Any other disagreement
 * (missing expectedJobName, identity mismatch, wrong state) throws instead of
 * returning null, since those indicate a real bug rather than a benign race.
 */
export async function recordExternalRuntimeJobIdentity(
  db: Db,
  input: {
    runId: string;
    jobName: string;
    jobUid?: string | null;
    reservationId?: string;
    slotId?: number;
    now?: Date;
  },
): Promise<ExternalRuntimeReservation | null> {
  const now = input.now ?? new Date();
  const outcome = await db.transaction(async (tx) => {
    const existing = await tx
      .select()
      .from(externalRuntimeReservations)
      .where(and(
        eq(externalRuntimeReservations.runId, input.runId),
        isNull(externalRuntimeReservations.releasedAt),
      ))
      .for("update")
      .then((rows) => rows[0] ?? null);
    if (!existing) return null;
    if (!existing.expectedJobName) {
      throw new Error(`External runtime Job identity observed before an expected name was persisted for run ${input.runId}`);
    }
    if (
      (input.reservationId && existing.id !== input.reservationId)
      || (input.slotId !== undefined && existing.slotId !== input.slotId)
      || existing.expectedJobName !== input.jobName
      || (existing.jobName && existing.jobName !== input.jobName)
      || (input.jobUid && existing.jobUid && existing.jobUid !== input.jobUid)
    ) {
      throw new Error(
        `External runtime Job identity mismatch for run ${input.runId}: `
        + `persisted reservation ${existing.id}/slot ${existing.slotId}/`
        + `${existing.jobName ?? existing.expectedJobName}/${existing.jobUid ?? "<none>"}, `
        + `received ${input.jobName}/${input.jobUid ?? "<none>"}`,
      );
    }
    if (existing.state === "launched" && existing.jobName && (!input.jobUid || existing.jobUid === input.jobUid)) {
      await tx
        .update(heartbeatRuns)
        .set({ externalRunId: input.jobName, updatedAt: now })
        .where(and(
          eq(heartbeatRuns.id, input.runId),
          eq(heartbeatRuns.status, "running"),
          sql`${heartbeatRuns.externalRunId} IS DISTINCT FROM ${input.jobName}`,
        ));
      return { reservation: existing, transitioned: false };
    }
    if (existing.state === "release_pending") {
      throw new ExternalRuntimeReservationReleasePendingError(input.runId);
    }
    if (existing.state !== "launching" && existing.state !== "launched") {
      throw new Error(`External runtime reservation for run ${input.runId} is not launchable from ${existing.state}`);
    }

    const updated = await tx
      .update(externalRuntimeReservations)
      .set({
        state: "launched",
        jobName: input.jobName,
        jobUid: sql`coalesce(${externalRuntimeReservations.jobUid}, ${input.jobUid ?? null})`,
        launchedAt: sql`coalesce(${externalRuntimeReservations.launchedAt}, ${now.toISOString()}::timestamptz)`,
        updatedAt: now,
      })
      .where(eq(externalRuntimeReservations.id, existing.id))
      .returning()
      .then((rows) => rows[0] ?? null);
    if (!updated) return null;
    await tx
      .update(heartbeatRuns)
      .set({ externalRunId: input.jobName, updatedAt: now })
      .where(and(
        eq(heartbeatRuns.id, input.runId),
        eq(heartbeatRuns.status, "running"),
        sql`${heartbeatRuns.externalRunId} IS DISTINCT FROM ${input.jobName}`,
      ));
    return { reservation: updated, transitioned: existing.state !== "launched" };
  });

  if (outcome?.transitioned) {
    recordExternalRuntimeReservationEvent("launched");
    refreshExternalRuntimeReservationMetricsBestEffort(db, now, "launch");
  }
  return outcome?.reservation ?? null;
}
