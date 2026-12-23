import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { issueComments, issueCommentEffects, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";

/**
 * Durable effect ledger for the post-insert pipeline of an idempotent issue
 * comment. See `packages/db/src/schema/issue_comment_effects.ts` for why this
 * exists; in short, an accepted keyed comment must always leave behind
 * retryable work rather than a silently-incomplete side-effect pipeline, and
 * concurrent same-key requests must not both run that pipeline.
 *
 * Ownership model: every effect row is claimed by CAS with a lease. Exactly one
 * caller — a request handler or the reconciler — wins a given claim, so an
 * effect executes once even when two same-key requests overlap. A claim whose
 * lease expires (process died mid-effect) is reclaimable, which is what makes
 * crash recovery eventual rather than manual.
 */

export const COMMENT_EFFECT_KINDS = [
  "references_sync",
  "comment_activity",
  "interaction_expiry",
  "recovery_revalidation",
  "wake",
  "watchdog_evaluation",
  "run_activity",
] as const;

export type CommentEffectKind = (typeof COMMENT_EFFECT_KINDS)[number];

export type CommentEffectRow = typeof issueCommentEffects.$inferSelect;

export interface CommentEffectIntent {
  readonly effectKind: CommentEffectKind;
  /** Deterministic identity within the comment. Re-enqueueing is a no-op. */
  readonly effectKey: string;
  readonly payload: Record<string, unknown>;
}

/** Starts the error of a wake that waits on a pause or budget block rather than a fault. */
export const WAKE_HELD_PREFIX = "Wake held: ";

/** How long a claim is held before another worker may reclaim it. */
export const DEFAULT_CLAIM_LEASE_MS = 60_000;
/** Attempts after which an effect uses the slower exhausted-retry backoff. */
export const MAX_EFFECT_ATTEMPTS = 10;

/** First retry delay for a failed effect. Later normal failures back off exponentially. */
export const EFFECT_RETRY_BASE_DELAY_MS = 1_000;
/** Cap for normal exponential retries before the exhausted backoff applies. */
export const EFFECT_RETRY_MAX_DELAY_MS = 60_000;

/**
 * Durable cooling-off period after repeated failures. `failed` remains
 * reclaimable after this delay; it is deliberately not a terminal state.
 */
export const EFFECT_EXHAUSTED_RETRY_DELAY_MS = 5 * 60_000;

export function getEffectRetryDelayMs(attempts: number): number {
  if (attempts >= MAX_EFFECT_ATTEMPTS) return EFFECT_EXHAUSTED_RETRY_DELAY_MS;
  return Math.min(
    EFFECT_RETRY_MAX_DELAY_MS,
    EFFECT_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1),
  );
}

/**
 * Persist the deterministic effect intents for a comment.
 *
 * MUST be called inside the same transaction that inserts the comment: that
 * atomicity is the whole point, so there is no window where an accepted comment
 * has no durable record of the work it still owes.
 *
 * Conflicts on `(comment_id, effect_key)` are ignored so a replay that
 * re-derives the same intent set does not duplicate rows.
 */
export async function enqueueCommentEffects(
  tx: Db,
  input: {
    companyId: string;
    issueId: string;
    commentId: string;
    effects: readonly CommentEffectIntent[];
  },
): Promise<void> {
  if (input.effects.length === 0) return;
  await tx
    .insert(issueCommentEffects)
    .values(
      input.effects.map((effect) => ({
        companyId: input.companyId,
        issueId: input.issueId,
        commentId: input.commentId,
        effectKind: effect.effectKind,
        effectKey: effect.effectKey,
        payload: effect.payload,
      })),
    )
    .onConflictDoNothing({
      target: [issueCommentEffects.commentId, issueCommentEffects.effectKey],
    });
}

/** Effects still owed by a comment, in deterministic execution order. */
export async function listUnfinishedEffects(db: Db, commentId: string): Promise<CommentEffectRow[]> {
  return db
    .select()
    .from(issueCommentEffects)
    .where(
      and(
        eq(issueCommentEffects.commentId, commentId),
        ne(issueCommentEffects.status, "processed"),
      ),
    )
    .orderBy(asc(issueCommentEffects.seq));
}

export async function hasCommentEffects(db: Db, commentId: string): Promise<boolean> {
  const rows = await db
    .select({ id: issueCommentEffects.id })
    .from(issueCommentEffects)
    .where(eq(issueCommentEffects.commentId, commentId))
    .limit(1);
  return rows.length > 0;
}

/**
 * Take exclusive ownership of one effect.
 *
 * The CAS predicate accepts a due `queued` or `failed` row, or `processing`
 * with an expired lease (its previous owner died). Returns null when another
 * live claim holds the row — or when a failure is still in durable backoff —
 * so the caller must then skip it rather than run it. That is what stops two
 * concurrent same-key requests from double-executing.
 *
 * Both the stamped lease and the expiry predicate come from database `now()`,
 * never from this process's clock. Mixing the two is not cosmetic: with the
 * local clock running ahead, a replica evaluates `claimExpiresAt < now` against
 * a *future* instant and reclaims a lease another replica is still holding,
 * running the same non-idempotent sink concurrently; running behind, it defers
 * recovery of a genuinely dead owner. Because every lease is written and read
 * in database time, the comparison is skew-free no matter how many replicas
 * race here.
 */
export async function claimEffect(
  db: Db,
  effectId: string,
  leaseMs: number = DEFAULT_CLAIM_LEASE_MS,
): Promise<CommentEffectRow | null> {
  const claimToken = randomUUID();
  const rows = await db
    .update(issueCommentEffects)
    .set({
      status: "processing",
      claimToken,
      claimedAt: sql`now()`,
      claimExpiresAt: sql`now() + make_interval(secs => ${leaseMs / 1000})`,
      attempts: sql`${issueCommentEffects.attempts} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(issueCommentEffects.id, effectId),
        or(
          and(
            inArray(issueCommentEffects.status, ["queued", "failed"]),
            lte(issueCommentEffects.nextAttemptAt, sql`now()`),
          ),
          and(
            eq(issueCommentEffects.status, "processing"),
            lt(issueCommentEffects.claimExpiresAt, sql`now()`),
          ),
        ),
      ),
    )
    .returning();
  return rows[0] ?? null;
}

/**
 * Extend our lease on an in-flight effect.
 *
 * A sink that legitimately runs longer than one lease would otherwise be
 * reclaimed and executed a second time concurrently. Renewal keeps a *healthy*
 * slow worker's claim alive; a dead worker stops renewing and is still reclaimed
 * on schedule, so crash recovery is unaffected.
 *
 * The new expiry is computed from `now()` on the database rather than from this
 * process's clock: the lease is compared against database time by every other
 * reader, so deriving it from a skewed local clock is what would make a renewal
 * silently short (or never-expiring).
 *
 * Returns false when the claim token no longer matches — we have already lost
 * ownership and must stop touching the row.
 */
export async function renewEffectLease(
  db: Db,
  effectId: string,
  claimToken: string,
  leaseMs: number = DEFAULT_CLAIM_LEASE_MS,
): Promise<boolean> {
  const rows = await db
    .update(issueCommentEffects)
    .set({
      claimExpiresAt: sql`now() + make_interval(secs => ${leaseMs / 1000})`,
      updatedAt: sql`now()`,
    })
    .where(and(
      eq(issueCommentEffects.id, effectId),
      eq(issueCommentEffects.status, "processing"),
      eq(issueCommentEffects.claimToken, claimToken),
    ))
    .returning({ id: issueCommentEffects.id });
  return rows.length > 0;
}

/**
 * Record an effect as done, optionally publishing a result for later effects.
 *
 * Returns false when the CAS matched nothing, i.e. our lease expired and another
 * worker reclaimed the row. The caller MUST treat that as lost ownership and
 * stop: continuing to later effects would run them alongside the new owner.
 */
export async function completeEffect(
  db: Db,
  effect: Pick<CommentEffectRow, "id" | "claimToken">,
  result?: Record<string, unknown> | null,
): Promise<boolean> {
  const claimToken = effect.claimToken;
  if (!claimToken) throw new Error("Cannot complete an unclaimed comment effect");
  const now = new Date();
  const rows = await db
    .update(issueCommentEffects)
    .set({
      status: "processed",
      processedAt: now,
      updatedAt: now,
      claimExpiresAt: null,
      claimToken: null,
      lastError: null,
      ...(result === undefined ? {} : { result }),
    })
    .where(and(
      eq(issueCommentEffects.id, effect.id),
      eq(issueCommentEffects.status, "processing"),
      eq(issueCommentEffects.claimToken, claimToken),
    ))
    .returning({ id: issueCommentEffects.id });
  return rows.length > 0;
}

/**
 * Release a failed claim into durable retry backoff. Repeated failures use the
 * `failed` state and a longer delay, but every failure remains reclaimable:
 * treating an unexecuted effect as settled would lose the side effect forever.
 *
 * Returns false when we had already lost ownership, so the caller does not
 * report a retry it did not actually schedule.
 */
export async function releaseEffect(
  db: Db,
  effect: CommentEffectRow,
  err: unknown,
): Promise<boolean> {
  const claimToken = effect.claimToken;
  if (!claimToken) throw new Error("Cannot release an unclaimed comment effect");
  const exhausted = effect.attempts >= MAX_EFFECT_ATTEMPTS;
  const retryDelayMs = getEffectRetryDelayMs(effect.attempts);
  const rows = await db
    .update(issueCommentEffects)
    .set({
      status: exhausted ? "failed" : "queued",
      lastError: String(err),
      nextAttemptAt: sql`now() + make_interval(secs => ${retryDelayMs / 1000})`,
      claimExpiresAt: null,
      claimToken: null,
      updatedAt: sql`now()`,
    })
    .where(and(
      eq(issueCommentEffects.id, effect.id),
      eq(issueCommentEffects.status, "processing"),
      eq(issueCommentEffects.claimToken, claimToken),
    ))
    .returning({ id: issueCommentEffects.id });
  return rows.length > 0;
}

/** Read a sibling effect's published result (e.g. the reference diff). */
export async function getEffectResult(
  db: Db,
  commentId: string,
  effectKey: string,
): Promise<{ status: string; result: Record<string, unknown> | null } | null> {
  const rows = await db
    .select({ status: issueCommentEffects.status, result: issueCommentEffects.result })
    .from(issueCommentEffects)
    .where(
      and(
        eq(issueCommentEffects.commentId, commentId),
        eq(issueCommentEffects.effectKey, effectKey),
      ),
    );
  return rows[0] ?? null;
}

/**
 * Mark the comment processed iff every one of its effects is `processed`.
 * `failed` is a retry backoff state, not settlement: it represents a side effect
 * that still has not happened and must keep the idempotent comment visibly
 * unfinished until a later reclaim completes it.
 */
export async function markCommentProcessedIfSettled(db: Db, commentId: string): Promise<boolean> {
  const outstanding = await db
    .select({ id: issueCommentEffects.id })
    .from(issueCommentEffects)
    .where(
      and(
        eq(issueCommentEffects.commentId, commentId),
        ne(issueCommentEffects.status, "processed"),
      ),
    )
    .limit(1);
  if (outstanding.length > 0) return false;

  const stamped = await db
    .update(issueComments)
    .set({ idempotencyProcessedAt: new Date() })
    .where(
      and(
        eq(issueComments.id, commentId),
        isNull(issueComments.idempotencyProcessedAt),
        isNull(issueComments.deletedAt),
      ),
    )
    .returning({ id: issueComments.id });

  return stamped.length > 0 || outstanding.length === 0;
}

let warnedInvalidCommentId = false;

/**
 * `comment_id` is `uuid NOT NULL`, so a row without a string id can only be a
 * misattributed driver response (BLO-46428: a desynced postgres.js connection
 * delivered another query's rows). Passing it on made every 1 s reconciler pass
 * throw `UNDEFINED_VALUE` building the follow-up query, which is itself what
 * desyncs a pipelining connection. Drop it, and say so once per process.
 */
function validCommentIds(rows: Array<{ commentId: unknown }>): string[] {
  const ids = rows
    .map((row) => row.commentId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (ids.length !== rows.length && !warnedInvalidCommentId) {
    warnedInvalidCommentId = true;
    logger.error(
      { dropped: rows.length - ids.length },
      "issue-comment-effects: dropped rows with no comment id (driver response misattributed?)",
    );
  }
  return ids;
}

/**
 * Comments whose effects are still outstanding and are due for another attempt
 * — i.e. a due `queued` or `failed` row, or `processing` past its lease. This
 * is the reconciler's work list; it is what turns a crashed request and a
 * repeated dispatch failure into eventual completion.
 *
 * The lease predicate uses database `now()`, matching `claimEffect`: a
 * reconciler on a fast-running clock would otherwise hand itself work whose
 * lease is still live, then lose the claim CAS and burn the attempt.
 */
export async function listCommentsWithResumableEffects(
  db: Db,
  limit: number,
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ commentId: issueCommentEffects.commentId })
    .from(issueCommentEffects)
    .where(
      or(
        and(
          inArray(issueCommentEffects.status, ["queued", "failed"]),
          lte(issueCommentEffects.nextAttemptAt, sql`now()`),
        ),
        and(
          eq(issueCommentEffects.status, "processing"),
          lt(issueCommentEffects.claimExpiresAt, sql`now()`),
        ),
      ),
    )
    .limit(limit);
  return validCommentIds(rows);
}

/**
 * Startup reclaim for rows stranded `processing` with no lease recorded at all.
 * A NULL `claim_expires_at` cannot be compared against `now()`, so such a row
 * would never be picked up by the expiry predicate above.
 */
export async function resetLeaselessProcessing(db: Db): Promise<number> {
  const rows = await db
    .update(issueCommentEffects)
    .set({
      status: "queued",
      claimToken: null,
      claimExpiresAt: null,
      nextAttemptAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(issueCommentEffects.status, "processing"),
        isNull(issueCommentEffects.claimExpiresAt),
      ),
    )
    .returning({ id: issueCommentEffects.id });
  return rows.length;
}

/** True when the comment has at least one effect that never settled. */
export async function hasUnsettledEffects(db: Db, commentId: string): Promise<boolean> {
  const rows = await db
    .select({ id: issueCommentEffects.id })
    .from(issueCommentEffects)
    .where(
      and(
        eq(issueCommentEffects.commentId, commentId),
        ne(issueCommentEffects.status, "processed"),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Comments whose effects all completed but whose `idempotency_processed_at`
 * was never stamped.
 *
 * Reachable whenever the final `completeEffect` commits but the separate stamp
 * UPDATE does not: the process dies between the two, the stamp throws, the
 * commit reply is lost, or the driver misreads a response (BLO-46428). No row is
 * left `queued` or lease-expired, so the resumable-work query above cannot see
 * the comment. Nothing is owed meanwhile -- every sink has run, and a same-key
 * replay finds no unfinished effects and stamps the comment itself -- but a
 * comment nobody replays would stay unstamped forever without this sweep.
 *
 * The plan reads every effect row and probes `issue_comments` once per
 * effect-bearing comment, so it costs O(ledger) however empty the result is;
 * the reconciler runs it on its own slow cadence (BLO-52498).
 *
 * That cost is NOT made index-independent here, and deliberately so. No index
 * can start this query from "effect rows whose comment is unstamped" -- the
 * selective predicate lives in the other table -- and the obvious inversion is
 * worse: a partial index on `issue_comments (id) where idempotency_processed_at
 * is null` covers every comment ever written on the inline path, a set larger
 * than the ledger and growing faster.
 *
 * What bounds it instead is `pruneSettledCommentEffects`. With retention
 * running, the ledger holds only unsettled rows, settled-but-unstamped rows
 * (this query's own answer), rows inside the retention window, and the
 * soft-deleted residue named on that function. The scan is then O(retention
 * window x comment throughput), independent of total history -- which is the
 * property wanted, obtained from retention rather than from an index.
 *
 * Explicit acceptability bound, so this is a number and not a shrug: at the
 * measured ceiling of ~3.8k comments/24h x 6-9 effect rows, a 24 h window is
 * ~23k-34k rows. A seq scan of that is single-digit milliseconds once a minute.
 * This plan stops being acceptable around 10^6 rows, where the scan reaches
 * roughly a second and starts to rival the 1 s reconciler tick; reaching that
 * under a 24 h window would take a ~30x rise in comment rate. If the ledger is
 * ever observed above 10^6 with retention running, the residue classes are the
 * cause and this query needs the reshape, not a longer cadence.
 */
export async function listSettledUnprocessedComments(
  db: Db,
  limit: number,
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ commentId: issueCommentEffects.commentId })
    .from(issueCommentEffects)
    .innerJoin(issueComments, eq(issueComments.id, issueCommentEffects.commentId))
    .where(
      and(
        isNull(issueComments.idempotencyProcessedAt),
        isNull(issueComments.deletedAt),
        sql`not exists (
          select 1 from ${issueCommentEffects} inner_effects
          where inner_effects.comment_id = ${issueCommentEffects.commentId}
            and inner_effects.status <> 'processed'
        )`,
      ),
    )
    .limit(limit);
  return validCommentIds(rows);
}

/**
 * Run every effect a comment still owes, in order, under a renewed lease.
 *
 * Returns false when the pipeline was not carried to settlement by *this* call —
 * either another worker holds a claim, or ours expired mid-flight. That is not an
 * error: the winning worker (or the reconciler) finishes the chain.
 */
export async function processCommentEffects(
  db: Db,
  commentId: string,
  execute: (effect: CommentEffectRow) => Promise<Record<string, unknown> | null | void>,
  leaseMs: number = DEFAULT_CLAIM_LEASE_MS,
): Promise<boolean> {
  const effects = await listUnfinishedEffects(db, commentId);
  let wakeFailure: { err: unknown } | null = null;
  // A wake that cannot run yet never holds the effects behind it (BLO-64841); every
  // other effect stops here to keep order. The one exception is the watchdog, which
  // counts wake requests: it waits for an earlier wake that may still create one.
  let wakeOutstanding = false;
  for (const effect of effects) {
    const claimed = await claimEffect(db, effect.id, leaseMs);
    // Someone else owns this effect. Stopping here (rather than skipping ahead)
    // is what preserves execution order: later effects may read this one's result.
    if (!claimed) {
      if (effect.effectKind !== "wake") return false;
      // Re-read: another worker may have claimed it since the listing above.
      const [current] = await db
        .select({ status: issueCommentEffects.status, lastError: issueCommentEffects.lastError })
        .from(issueCommentEffects)
        .where(eq(issueCommentEffects.id, effect.id));
      wakeOutstanding ||= current?.status === "processing" || !current?.lastError?.includes(WAKE_HELD_PREFIX);
      continue;
    }
    const claimToken = claimed.claimToken;
    if (!claimToken) return false;
    // Released into backoff, not just skipped, so the reconciler does not reselect it every pass.
    if (claimed.effectKind === "watchdog_evaluation" && wakeOutstanding) {
      await releaseEffect(db, claimed, new Error("Waiting on an earlier wake"));
      continue;
    }

    // Renew well inside the lease so one slow renewal round-trip cannot let it
    // lapse. `lostOwnership` latches: once reclaimed we must not complete.
    let lostOwnership = false;
    const renewalTimer = setInterval(() => {
      void renewEffectLease(db, claimed.id, claimToken, leaseMs)
        .then((stillOwned) => {
          if (!stillOwned) lostOwnership = true;
        })
        .catch((err) =>
          logger.warn({ err, effectId: claimed.id }, "issue-comment-effects: lease renewal failed"));
    }, Math.max(1_000, Math.floor(leaseMs / 3)));
    renewalTimer.unref?.();

    try {
      const result = await execute(claimed);
      if (lostOwnership) return false;
      // The CAS is the authority, not `lostOwnership`: a reclaim can land between
      // the last renewal and here, and only the write can tell us.
      if (!await completeEffect(db, claimed, result ?? null)) return false;
    } catch (err) {
      await releaseEffect(db, claimed, err);
      if (claimed.effectKind !== "wake") throw err;
      wakeOutstanding ||= !String(err).includes(WAKE_HELD_PREFIX);
      wakeFailure ??= { err };
    } finally {
      clearInterval(renewalTimer);
    }
  }
  if (wakeFailure) throw wakeFailure.err;
  return markCommentProcessedIfSettled(db, commentId);
}

/**
 * How long a fully-settled, stamped comment's effect rows are kept before
 * `pruneSettledCommentEffects` may remove them.
 *
 * This window is operator headroom, not a correctness requirement. A
 * `processed` row's one remaining job is to be the dedup tombstone that makes
 * `enqueueCommentEffects`' `onConflictDoNothing` a no-op on replay — and once
 * the comment is stamped, the replay that would need it is unreachable: the
 * route returns at `routes/issues.ts` (`existingComment.idempotencyProcessedAt`
 * -> 200 `deduplicated`) before it can reach the enqueue. So the rows are dead
 * weight the moment the stamp lands; a day of them is kept only so an incident
 * has something to read.
 */
export const SETTLED_COMMENT_EFFECT_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Delete the effect rows of comments that are fully settled AND stamped.
 *
 * `issue_comment_effects` had no retention of any kind: a `processed` row lived
 * as long as its comment, and comments are soft-deleted, so the `ON DELETE
 * cascade` mostly never fires. That is a storage problem second and a latency
 * problem first — `listSettledUnprocessedComments` has no index that can start
 * from "effect rows whose comment is unstamped", so it reads the ledger and
 * probes `issue_comments` once per effect-bearing comment, costing O(ledger)
 * however empty the result is (BLO-52498 bought cadence, not complexity).
 * Bounding the ledger is what bounds that scan.
 *
 * The predicate deletes a row only when BOTH hold, and is deliberately no wider:
 *
 *  - its comment carries `idempotency_processed_at`, and
 *  - every sibling row of that comment is `processed`.
 *
 * `failed` is a retry backoff state, not settlement, so an aged `failed` row is
 * never eligible at any age — "delete old failures" would silently drop an
 * effect that is still owed, which is the exact failure this table exists to
 * prevent. `queued` and `processing` are likewise never eligible.
 *
 * Deletion is all-or-nothing per comment. `routes/issues.ts` re-enqueues a
 * replay's intents only when `hasCommentEffects` is false, so a comment left
 * holding a partial row set would be neither replayable nor complete. Selecting
 * by `comment_id` and deleting every row of the chosen comments keeps that
 * invariant; the `limit` bounds comments, not rows.
 *
 * Safety under concurrency: a row can only be added by `enqueueCommentEffects`,
 * which a stamped comment's replay cannot reach. Were one to commit between
 * this statement's snapshot and its delete, it is outside the snapshot and
 * survives — the comment is then unstamped-with-work, which the resumable query
 * already handles. Nothing is lost in either interleaving.
 *
 * NOT covered, and it is the residue that matters: a soft-deleted comment is
 * never stamped (`markCommentProcessedIfSettled` requires `deleted_at IS NULL`),
 * so its rows can never satisfy this predicate at any age, while the FK cascade
 * needs a hard delete that does not happen. Those rows are un-prunable here by
 * construction and are still scanned by every sweep. Widening this predicate to
 * reach them is not in scope and must not be done casually: a soft-deleted
 * comment can still hold `queued` work. See PEN-5681.
 */
export async function pruneSettledCommentEffects(
  db: Db,
  limit: number,
  retentionMs: number = SETTLED_COMMENT_EFFECT_RETENTION_MS,
): Promise<number> {
  const rows = await db
    .delete(issueCommentEffects)
    .where(
      inArray(
        issueCommentEffects.commentId,
        sql`(
          select candidate.comment_id
          from ${issueCommentEffects} candidate
          inner join ${issueComments} c on c.id = candidate.comment_id
          where c.idempotency_processed_at is not null
            and c.idempotency_processed_at < now() - ${sql.raw(`interval '${Math.max(0, Math.floor(retentionMs / 1000))} seconds'`)}
            and not exists (
              select 1 from ${issueCommentEffects} sibling
              where sibling.comment_id = candidate.comment_id
                and sibling.status <> 'processed'
            )
          group by candidate.comment_id
          limit ${limit}
        )`,
      ),
    )
    .returning({ id: issueCommentEffects.id });
  return rows.length;
}

export function startIssueCommentEffectReconciler(
  db: Db,
  process: (commentId: string) => Promise<unknown>,
  intervalMs: number = 1_000,
  // The settlement sweep only writes bookkeeping, so a minute of latency costs
  // nothing; run every pass, it was the largest consumer of DB time (BLO-52498).
  sweepIntervalMs: number = 60_000,
  // Retention only deletes rows that are already dead weight, so it is the
  // coldest work here; an hour of staleness costs a fraction of a day's ledger.
  pruneIntervalMs: number = 3_600_000,
): () => Promise<void> {
  let pass: Promise<void> = Promise.resolve();
  let polling = false;
  let stopped = false;
  // The first pass sweeps, so a restart still settles whatever stranded while it was down.
  let lastSweepAt = Number.NEGATIVE_INFINITY;
  // Retention does NOT run on the first pass. The sweep above is what rescues a
  // settled-but-unstamped comment, and an unstamped comment is not prunable, so
  // pruning before the first sweep could only ever delete rows the sweep did not
  // need -- but deferring it keeps restart cost on the recovery path, not here.
  let lastPruneAt = performance.now();
  void resetLeaselessProcessing(db).catch((err) =>
    logger.warn({ err }, "issue-comment-effects: stale-processing reset failed"));
  const timer = setInterval(() => {
    if (polling || stopped) return;
    polling = true;
    pass = (async () => {
      const resumable = await listCommentsWithResumableEffects(db, 50);
      for (const commentId of resumable) {
        if (stopped) break;
        await process(commentId).catch((err) =>
          logger.warn({ err, commentId }, "issue-comment-effects: reconciliation failed"));
      }
      // Comments whose effects all settled but that nobody stamped processed.
      // Settlement only, no sink re-execution. Timed before the query, so a
      // failing sweep retries an interval later rather than on every pass.
      if (stopped || performance.now() - lastSweepAt < sweepIntervalMs) return;
      lastSweepAt = performance.now();
      const stranded = await listSettledUnprocessedComments(db, 50);
      for (const commentId of stranded) {
        if (stopped) break;
        await markCommentProcessedIfSettled(db, commentId).catch((err) =>
          logger.warn({ err, commentId }, "issue-comment-effects: settlement sweep failed"));
      }
      // Retention. Runs after the sweep, never before: the sweep is what turns a
      // settled-but-unstamped comment into a stamped one, and only a stamped
      // comment is prunable, so this order prunes a comment the same pass it
      // becomes eligible instead of an interval later.
      if (stopped || performance.now() - lastPruneAt < pruneIntervalMs) return;
      lastPruneAt = performance.now();
      const pruned = await pruneSettledCommentEffects(db, 500);
      if (pruned > 0) {
        logger.info({ pruned }, "issue-comment-effects: pruned settled effect rows");
      }
    })()
      .catch((err) => logger.warn({ err }, "issue-comment-effects: reconciliation pass failed"))
      .finally(() => {
        polling = false;
      });
  }, intervalMs);
  timer.unref?.();
  // Awaitable so shutdown drains an in-flight pass instead of abandoning claims
  // to lease expiry, which would replay work the pass had already done.
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pass.catch(() => {});
  };
}
