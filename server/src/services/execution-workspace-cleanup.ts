import path from "node:path";
import type { Db } from "@paperclipai/db";
import { branchRunClaims, companies, executionWorkspaces, issues, projectWorkspaces } from "@paperclipai/db";
import { and, asc, eq, gt, isNull, lte, ne, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { logger } from "../middleware/logger.js";
import {
  recordExecutionWorkspaceCollectorPass,
  type ExecutionWorkspaceCleanupReason,
  type ExecutionWorkspaceCollectorStopReason,
} from "./metrics.js";
import { computeBranchClaimKey } from "./branch-run-claims.js";
import {
  cleanupExecutionWorkspaceArtifacts,
  inspectWorktreeReclaimSafety,
  isReclaimFsWedgedDir,
  reclaimFsOutstandingCount,
  RECLAIM_FS_OUTSTANDING_LIMIT,
  type WorktreeReclaimSafety,
} from "./workspace-runtime.js";

/**
 * Execution-workspace collector (BLO-22984).
 *
 * Before this existed, `cleanup_eligible_at` was written and read as a field
 * but was not a query predicate anywhere in the server, and the only code that
 * removed a worktree from disk ran from a persist-rollback `catch` and from an
 * operator PATCH. Nothing collected a worktree at the end of a run, so the
 * registry grew monotonically — 366 registrations and 128 ownership locks by
 * 2026-09-20, none of the lock-holding runs alive.
 *
 * The design is deliberately one predicate with two producers:
 *
 *   1. `executeRun`'s teardown stamps `cleanupEligibleAt` when a run goes
 *      terminal, and workspace realization clears it again on reuse. A
 *      run-scoped workspace is never reused, so it is collected one grace
 *      window after its run; a per-issue workspace keeps having its stamp
 *      cleared and is collected only once genuinely idle.
 *   2. `stampIdleLegacyWorkspaces` below backfills rows that predate (1),
 *      which is what makes the pre-existing population reclaimable by the
 *      same mechanism rather than by a one-off script.
 *
 * Reclamation is fail-closed: `inspectWorktreeReclaimSafety` must *prove* a
 * tree holds no uncommitted change and no unpushed commit, and anything it
 * cannot read is skipped rather than removed.
 */

/** How long after a run ends its workspace stays reclaimable-but-not-yet-collected. */
export const EXECUTION_WORKSPACE_IDLE_GRACE_MS = readDurationEnv(
  "PAPERCLIP_EXECUTION_WORKSPACE_IDLE_GRACE_MS",
  24 * 60 * 60 * 1000,
);

/** Rows with no stamp at all are treated as eligible once idle this long. */
export const EXECUTION_WORKSPACE_LEGACY_IDLE_MS = readDurationEnv(
  "PAPERCLIP_EXECUTION_WORKSPACE_LEGACY_IDLE_MS",
  7 * 24 * 60 * 60 * 1000,
);

/**
 * Floor on `lastUsedAt` before anything is collected, independent of the stamp.
 * The stamp is only written after a run reaches a terminal status and is
 * cleared again at realization, so a live run cannot normally be selected —
 * this closes the residual window where a terminal write and the next
 * realization straddle a sweep.
 */
const EXECUTION_WORKSPACE_MIN_IDLE_MS = 10 * 60 * 1000;

/**
 * The one retain reason that is not a `WorktreeReclaimSafety` verdict: the
 * removal itself did not report success, so there is no proof to classify.
 * Named here so the suffix-collision test can enumerate the full input domain
 * of `encodeRetainedReason` without hardcoding it.
 */
export const UNCLEANED_RETAIN_REASON = "uncleaned";

/**
 * Why a proven-removal check needs two inputs, not one.
 *
 * `cleanupExecutionWorkspaceArtifacts` reports `cleaned`, but computes it as
 * `!(await directoryExists(path))`, and `directoryExists` is
 * `stat().catch(() => false)` (workspace-runtime.ts:3416). So EACCES / EIO /
 * ESTALE — and a path that exists but is not a directory — all read as
 * "removed". That is the same stat-collapse `inspectWorktreeReclaimSafety`
 * refuses to make before removal, arriving after it, and it ends in the same
 * place: archiving nulls `cleanupEligibleAt`, `selectEligible` requires that
 * stamp to be non-null, so the row is never reconsidered and the tree leaks
 * permanently while the sweep logs a success. ESTALE is a routine transient on
 * the network mount these trees live on, and the stat runs immediately after a
 * `git worktree remove` has rewritten the parent directory.
 *
 * Returns the `retained_*` reason to defer under, or null to archive. Deferring
 * a tree that *was* removed is free — the next window stats it, gets ENOENT and
 * archives it — so this is fail-closed in the cheap direction.
 */
export function classifyRemovalProof(
  cleaned: boolean,
  proofReason: WorktreeReclaimSafety["reason"] | null,
): WorktreeReclaimSafety["reason"] | typeof UNCLEANED_RETAIN_REASON | null {
  if (!cleaned) return UNCLEANED_RETAIN_REASON;
  if (proofReason && proofReason !== "missing") return proofReason;
  return null;
}

/**
 * How run-attribution survives a deferral (PEN-3692, found by Ally on this PR).
 *
 * `cleanup_reason` carries WHY a row became eligible, and deferring overwrites
 * it with the retain reason. Those are two different facts, and the naive write
 * destroys the first: a `run_ended` row deferred once reads back `retained_dirty`
 * forever, because `stampIdleLegacyWorkspaces` only rewrites rows whose
 * `cleanupEligibleAt` is null and a deferred row's is set. It would then be
 * labelled `idle_backfill` on every subsequent pass — and `dirty`/`unpushed` is
 * exactly the state a FAILED run leaves its tree in, so the loss lands squarely
 * on the population this row exists to measure, and only ever in the direction
 * that understates it. A tree deferred for ten windows and then collected would
 * contribute one pass of `run_ended` and ten of `idle_backfill`.
 *
 * So the origin is preserved as a SUFFIX. Ally suggested a `run_ended_retained_`
 * prefix; that would silently break the `cleanup_reason like 'retained_%'` census
 * documented at the defer site, which is the other consumer of this column, since
 * a run-origin retain would no longer match it. A suffix keeps every retained row
 * under the `retained_` prefix and keeps idle-origin values byte-identical to
 * what they were before this change.
 *
 * `decodeRunAttribution` takes the STORED string and `encodeRetainedReason` takes
 * the DECODED origin, so re-deferring an already-suffixed row re-derives the same
 * value rather than stacking suffixes. No safety reason (`dirty`, `unpushed`,
 * `unverifiable`, `uncleaned`, …) ends in either suffix, so the split is unambiguous.
 *
 * A null `cleanup_reason` on an ELIGIBLE row is a third origin, not a synonym for
 * `idle_backfill` (Ally, review of 50628a4). The backfill stamps its own reason and
 * run teardown stamps `run_ended`, so a stamped row with no reason means some writer
 * made it collectable without recording why — today only the operator PATCH, since
 * the heartbeat writer that did it is fixed in this commit. It gets its own suffix
 * for the same reason `run_ended` does: without one, the first deferral would silently
 * relabel it `idle_backfill`, which is the collapse this whole mechanism exists to
 * prevent, one origin over. Only `idle_backfill` stays unsuffixed, so the dominant
 * population's stored values remain byte-identical to what they were before.
 */
const RUN_ATTRIBUTED_RETAIN_SUFFIX = "_run_ended";
const UNATTRIBUTED_RETAIN_SUFFIX = "_unknown";

/**
 * Both origin suffixes, exported so the collision test iterates the real values
 * rather than a mirror of them. The split is only unambiguous while no retain
 * reason ENDS in one of these; that held by inspection when the suffixes were
 * chosen, and `execution-workspace-retain-suffix-collision.test.ts` is what
 * keeps it holding when someone adds a reason.
 */
export const RETAIN_ORIGIN_SUFFIXES = [
  RUN_ATTRIBUTED_RETAIN_SUFFIX,
  UNATTRIBUTED_RETAIN_SUFFIX,
] as const;

/**
 * The origins that can actually round-trip through the suffix encoding.
 *
 * `not_applicable` is excluded deliberately (Ally, review of d55f513): it is
 * the metric's "this series is not a collection" filler, never a stored
 * `cleanup_reason`, and it is the ONE input that would break the round trip —
 * `encodeRetainedReason` emits it bare and `decodeRunAttribution` reads a bare
 * value back as `idle_backfill`. No caller passes it today, since the only
 * producer of an origin is `decodeRunAttribution`, which cannot return it.
 * Narrowing here keeps that true by construction rather than by inspection.
 */
export type RunAttributionOrigin = Exclude<ExecutionWorkspaceCleanupReason, "not_applicable">;

export function encodeRetainedReason(
  reason: string,
  origin: RunAttributionOrigin,
): string {
  if (origin === "run_ended") return `retained_${reason}${RUN_ATTRIBUTED_RETAIN_SUFFIX}`;
  if (origin === "unknown") return `retained_${reason}${UNATTRIBUTED_RETAIN_SUFFIX}`;
  return `retained_${reason}`;
}

export function decodeRunAttribution(
  storedCleanupReason: string | null,
): RunAttributionOrigin {
  if (storedCleanupReason === null) return "unknown";
  if (storedCleanupReason === "run_ended") return "run_ended";
  if (storedCleanupReason.endsWith(RUN_ATTRIBUTED_RETAIN_SUFFIX)) return "run_ended";
  if (storedCleanupReason.endsWith(UNATTRIBUTED_RETAIN_SUFFIX)) return "unknown";
  return "idle_backfill";
}

function readDurationEnv(name: string, fallback: number): number {
  const raw = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export type ExecutionWorkspaceCleanupResult = {
  /** Rows the backfill newly made eligible this pass. */
  stamped: number;
  /** Eligible rows examined this pass. */
  scanned: number;
  /** Rows whose artifacts were removed and whose row was archived. */
  collected: number;
  /** Eligible rows deliberately left alone (dirty, unpushed, unverifiable). */
  skipped: number;
  failed: number;
};

export function executionWorkspaceCleanupService(db: Db) {
  /**
   * Make long-idle unstamped rows eligible.
   *
   * `archived` is excluded on purpose: the workspace-validation quarantine path
   * archives a row with an explicitly null `cleanupEligibleAt` and a
   * `cleanupReason`, i.e. it is preserved evidence, and backfilling it here
   * would silently discard the artifact somebody archived it to keep.
   */
  async function stampIdleLegacyWorkspaces(now: Date): Promise<number> {
    const idleBefore = new Date(now.getTime() - EXECUTION_WORKSPACE_LEGACY_IDLE_MS);
    const stamped = await db
      .update(executionWorkspaces)
      .set({
        cleanupEligibleAt: now,
        cleanupReason: "idle_backfill",
        updatedAt: now,
      })
      .where(and(
        isNull(executionWorkspaces.cleanupEligibleAt),
        eq(executionWorkspaces.providerType, "git_worktree"),
        ne(executionWorkspaces.status, "archived"),
        lte(executionWorkspaces.lastUsedAt, idleBefore),
      ))
      .returning({ id: executionWorkspaces.id });
    return stamped.length;
  }

  async function selectEligible(now: Date, limit: number, companyId?: string) {
    return db
      .select({
        id: executionWorkspaces.id,
        companyId: executionWorkspaces.companyId,
        cwd: executionWorkspaces.cwd,
        providerType: executionWorkspaces.providerType,
        providerRef: executionWorkspaces.providerRef,
        branchName: executionWorkspaces.branchName,
        repoUrl: executionWorkspaces.repoUrl,
        baseRef: executionWorkspaces.baseRef,
        projectId: executionWorkspaces.projectId,
        projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
        sourceIssueId: executionWorkspaces.sourceIssueId,
        metadata: executionWorkspaces.metadata,
        cleanupEligibleAt: executionWorkspaces.cleanupEligibleAt,
        // PEN-3692: the run-attribution split. Ally's review of d729b09 called
        // this "a column selectEligible already reads" — it was not; only
        // `cleanupEligibleAt` was. Added here so the collector can label its
        // teardowns by WHY the row became eligible, which is the only place
        // run-attributable removal is distinguishable from idle reclamation.
        cleanupReason: executionWorkspaces.cleanupReason,
        projectWorkspaceCwd: projectWorkspaces.cwd,
      })
      .from(executionWorkspaces)
      // Non-active companies are out of scope on purpose: a suspended or
      // deleted company's artifacts are evidence until someone decides
      // otherwise, and that decision is not this sweep's to make.
      .innerJoin(companies, and(
        eq(companies.id, executionWorkspaces.companyId),
        eq(companies.status, "active"),
      ))
      .leftJoin(projectWorkspaces, eq(projectWorkspaces.id, executionWorkspaces.projectWorkspaceId))
      .where(and(
        sql`${executionWorkspaces.cleanupEligibleAt} is not null`,
        lte(executionWorkspaces.cleanupEligibleAt, now),
        // Scoped to linked git worktrees. A shared `local_fs` row points at the
        // project's own checkout, which is not this collector's to archive.
        eq(executionWorkspaces.providerType, "git_worktree"),
        // The same evidence rule the backfill applies, applied to the other
        // producer. `stampIdleLegacyWorkspaces` refuses to stamp an archived
        // row so quarantine artifacts survive; without this, any row archived
        // elsewhere while still carrying a stamp would be collected anyway —
        // the same evidence destroyed through a different door. No such writer
        // exists today, so this keeps the two producers honest rather than
        // closing a live path.
        ne(executionWorkspaces.status, "archived"),
        lte(executionWorkspaces.lastUsedAt, new Date(now.getTime() - EXECUTION_WORKSPACE_MIN_IDLE_MS)),
        companyId ? eq(executionWorkspaces.companyId, companyId) : undefined,
      ))
      .orderBy(asc(executionWorkspaces.cleanupEligibleAt), asc(executionWorkspaces.id))
      .limit(limit);
  }

  /**
   * One sweep: backfill, then collect everything already eligible.
   *
   * Safe to run concurrently with itself only in the sense that a double
   * `git worktree remove` of the same path is idempotent; it is not designed
   * for fan-out. The scheduler in index.ts single-flights it across ticks via
   * `executionWorkspaceCollectorInFlight` (a pass can outlive the interval),
   * so overlapping passes do not occur from that caller.
   */
  async function reconcileExecutionWorkspaceCleanup(opts?: {
    companyId?: string;
    limit?: number;
    now?: Date;
  }): Promise<ExecutionWorkspaceCleanupResult> {
    const now = opts?.now ?? new Date();
    const limit = opts?.limit ?? 50;

    // Ending a pass on the first abandoned fs call bounds one window, not the
    // process: the trees are colocated, so the next window would pick a sibling
    // on the same wedged mount and hold a second threadpool thread, and four
    // such windows retire the default pool for every other fs/dns/crypto
    // consumer in the server. Individual candidates under a wedged directory
    // are skipped below; this is only the backstop for a spread of wedged
    // directories. Each entry clears when its syscall finally answers, so
    // neither needs a timer or a manual reset.
    const outstandingAtEntry = reclaimFsOutstandingCount();
    if (outstandingAtEntry >= RECLAIM_FS_OUTSTANDING_LIMIT) {
      logger.warn(
        { outstanding: outstandingAtEntry, limit: RECLAIM_FS_OUTSTANDING_LIMIT },
        "reconcileExecutionWorkspaceCleanup: abandoned filesystem calls still hold threadpool threads; skipping this pass",
      );
      const skippedResult = { stamped: 0, scanned: 0, collected: 0, skipped: 0, failed: 0 };
      // PEN-3692: a skipped pass is still recorded — this is the wedged-mount
      // regime the census exists to explain, and an absent record here reads
      // exactly like a dead worker.
      recordExecutionWorkspaceCollectorPass(skippedResult, { stopReason: "skipped_saturated" });
      return skippedResult;
    }

    let stamped = 0;
    try {
      // Unbounded on purpose: stamping is one cheap UPDATE, and the collection
      // loop below is what is rate-limited. Making the whole backlog eligible
      // at once lets it drain at `limit` per tick instead of `limit` per tick
      // *after* a second pass has stamped it.
      stamped = await stampIdleLegacyWorkspaces(now);
    } catch (err) {
      logger.warn({ err }, "reconcileExecutionWorkspaceCleanup: idle backfill failed");
    }

    const candidates = await selectEligible(now, limit, opts?.companyId).catch((err) => {
      // Non-throwing contract: this sweep is one link in the periodic recovery
      // chain, and a rejection here skips every downstream pass for the tick —
      // including the BLO-21995 replay that is the only path back for a review
      // request that lost its webhook lock. Disk reclamation must not be able
      // to starve wake recovery.
      logger.warn({ err }, "reconcileExecutionWorkspaceCleanup: eligible-candidate query failed");
      return [] as Awaited<ReturnType<typeof selectEligible>>;
    });
    let collected = 0;
    let skipped = 0;
    let failed = 0;
    const timedOutRegistries = new Set<string>();

    /**
     * `selectEligible`'s rule, re-stated at every write. A pass can run for hours
     * after it selected its rows, and a run that takes a workspace up again clears
     * the stamp.
     */
    const stillEligible = (id: string) => and(
      eq(executionWorkspaces.id, id),
      lte(executionWorkspaces.cleanupEligibleAt, now),
      ne(executionWorkspaces.status, "archived"),
    );

    /**
     * Also no live branch claim: a run that takes up an existing row for an issue
     * claims the branch before it touches the worktree, and clears the stamp only
     * afterwards. Looked up by branch, not by row: two rows can share one worktree,
     * and the ownership check accepts a lock on this row's branch whichever row the
     * run is on. Bounded by the lease, because the claim of a cancelled run stays
     * unreleased until another run wants it.
     *
     * Not every run takes that early claim: one that creates a new row claims only
     * after the worktree is ready, and one with no issue never claims. A run without
     * a claim is seen only by its row, through `usedByAnotherRow`.
     *
     * shortcut: a run that neither check matches is missed. Known cases:
     * - It has the worktree but has not written its new row yet.
     * - It only resumes a saved session in that directory, so it has no worktree row.
     * - It has no claim, and its row got a stamp when another run on that row ended.
     * - It has no claim, and its row spells the path another way (a symlinked parent).
     * - Its claim is on another branch or repo URL than this row's, and its own row
     *   still has an old stamp.
     * - It arrives while `git worktree remove` is already running.
     * One claim on the worktree, taken by every run and by the collector, would cover
     * them all. That is a schema change (`branch_run_claims` requires a run and an
     * issue): a row lock cannot span a removal, which may take minutes against a 30s
     * statement timeout.
     */
    const stillIdle = (candidate: (typeof candidates)[number]) => and(
      stillEligible(candidate.id),
      notExists(db
        .select({ id: branchRunClaims.id })
        .from(branchRunClaims)
        .where(and(
          eq(branchRunClaims.companyId, candidate.companyId),
          eq(branchRunClaims.branchKey, computeBranchClaimKey({
            repoUrl: candidate.repoUrl,
            branchName: candidate.branchName ?? "",
          })),
          isNull(branchRunClaims.releasedAt),
          gt(branchRunClaims.expiresAt, new Date()),
        ))),
    );

    /**
     * Another row in use on the same worktree. In use means no stamp (this row has
     * one): a run end and the backfill both set it, so two idle rows cannot keep each
     * other forever. Asked only before the removal: once the worktree is gone, this
     * row is done.
     */
    const otherRow = alias(executionWorkspaces, "other_row");
    const usedByAnotherRow = (candidate: (typeof candidates)[number]) => db
      .select({ id: otherRow.id })
      .from(otherRow)
      .where(and(
        eq(otherRow.companyId, candidate.companyId),
        eq(otherRow.providerRef, candidate.providerRef ?? candidate.cwd ?? ""),
        ne(otherRow.status, "archived"),
        isNull(otherRow.cleanupEligibleAt),
      ));

    /**
     * Push the stamp out by one grace window rather than clearing it: a tree
     * that is unreclaimable today is usually collectable once its work is
     * pushed or its lock is released, and clearing would drop it back to the
     * backfill's much longer idle window.
     *
     * Retained rows stay visible — each logs every window, and
     * `cleanup_reason like 'retained_%'` is a one-query census of the subset
     * the collector is choosing not to reclaim. That census is why the
     * run-attribution origin is encoded as a suffix rather than a prefix; see
     * `encodeRetainedReason`. Split the census by origin with
     * `cleanup_reason like 'retained\_%\_run\_ended'` if you need it.
     *
     * `stillEligible` carries the evidence rule of the other two writers,
     * `ne(status, 'archived')`. This writer deliberately
     * does not set `status`, so without it a defer landing after an archive
     * leaves the row `archived` while carrying `retained_*` — a tree that was
     * provably removed, recorded in the census above as one the collector chose
     * to keep. `selectEligible` excludes archived rows, so nothing leaks; what
     * degrades is the census itself, which is this collector's own
     * observability deliverable.
     *
     * The caller-side latch should keep two passes from overlapping in the
     * first place. This is the same rule stated at the write, so the census
     * cannot be corrupted by any future writer that reaches this path from
     * somewhere the latch does not cover.
     */
    const deferCandidate = async (
      id: string,
      reason: string,
      origin: RunAttributionOrigin,
    ) => {
      await db
        .update(executionWorkspaces)
        .set({
          cleanupEligibleAt: new Date(now.getTime() + EXECUTION_WORKSPACE_IDLE_GRACE_MS),
          cleanupReason: encodeRetainedReason(reason, origin),
          updatedAt: now,
        })
        .where(stillEligible(id));
    };

    let scanned = 0;
    let stopReason: ExecutionWorkspaceCollectorStopReason = "complete";
    for (const candidate of candidates) {
      // The gate above bounds where a pass *starts*; this bounds where it ends.
      // Sampling it only at entry let one pass outrun the threadpool: the
      // targeted break below fires on the directory this pass probed, but a
      // candidate under a different parent is still probed normally, and the
      // cleanup-side stat (`workspace-runtime.ts`, after the inspector already
      // succeeded) defers and continues rather than breaking. Re-reading here
      // makes the ceiling in `RECLAIM_FS_OUTSTANDING_LIMIT` hold within a pass
      // and not just across them. Breaking before `scanned` leaves the rest
      // untouched for the next window.
      //
      // Process-global on purpose, where the targeted break below is
      // deliberately not: that break asks "did *this* pass wedge", which a
      // shared count answers wrongly, while this asks "is the pool exhausted",
      // and the pool is process-wide — so a concurrent teardown's held threads
      // are exactly what it must count. The cost is that the warning cannot
      // tell an operator whose holds these are; split `own`/`total` if that
      // distinction ever has to be actioned.
      const outstanding = reclaimFsOutstandingCount();
      if (outstanding >= RECLAIM_FS_OUTSTANDING_LIMIT) {
        logger.warn(
          { outstanding, limit: RECLAIM_FS_OUTSTANDING_LIMIT, scanned },
          "reconcileExecutionWorkspaceCleanup: abandoned filesystem calls hold the threadpool; ending this pass",
        );
        stopReason = "ended_saturated";
        break;
      }
      scanned += 1;
      const worktreePath = candidate.providerRef ?? candidate.cwd;
      // PEN-3692 run attribution. Only `run_ended` is run-attributable; a named
      // non-run reason (today `idle_backfill`, and anything added later) is
      // reclamation of the pre-existing population, and NO reason at all is
      // `unknown` rather than either — see `decodeRunAttribution`. Mapped to the
      // bounded enum rather than passed through, so a new DB value cannot widen
      // cardinality. Reads through a prior deferral's retain reason, which is
      // not the same as reading the column directly.
      const candidateCleanupReason = decodeRunAttribution(candidate.cleanupReason);
      // A sibling of a tree whose stat was abandoned is on the same wedged
      // mount, so probing it would hold a second thread to learn the same
      // thing. The hold clears when that syscall answers.
      if (worktreePath && isReclaimFsWedgedDir(path.dirname(path.resolve(worktreePath)))) {
        await deferCandidate(candidate.id, "unverifiable", candidateCleanupReason);
        skipped += 1;
        continue;
      }
      try {
        if (candidate.providerType === "git_worktree" && worktreePath) {
          const safety = await inspectWorktreeReclaimSafety(worktreePath, { trigger: "collector", cleanupReason: candidateCleanupReason });
          if (!safety.safe) {
            await deferCandidate(candidate.id, safety.reason, candidateCleanupReason);
            skipped += 1;
            logger.info(
              {
                executionWorkspaceId: candidate.id,
                worktreePath,
                reason: safety.reason,
                detail: safety.detail,
              },
              "reconcileExecutionWorkspaceCleanup: retained worktree with unreclaimable state",
            );
            // The probe we just made hit its deadline: the call is abandoned,
            // not cancelled, so it holds a libuv threadpool thread until the
            // syscall finally answers. End the pass rather than probe every
            // colocated sibling behind it — one abandoned thread each, to
            // learn the same thing about the same mount. They are left
            // untouched by *this* pass; next window the directory pre-check
            // above defers them by one grace window without a probe, which is
            // one cheap UPDATE rather than a held thread.
            //
            // Keyed on the directory this candidate just probed, not on a
            // process-wide expiry count: `withReclaimFsDeadline` is shared with
            // the run-teardown and operator-PATCH callers of
            // `cleanupExecutionWorkspaceArtifacts`, so a count would let an
            // unrelated concurrent teardown end this pass and be logged as the
            // collector's own wedge.
            if (isReclaimFsWedgedDir(path.dirname(path.resolve(worktreePath)))) {
              stopReason = "ended_wedged";
              break;
            }
            continue;
          }
        }

        const cleanup = await cleanupExecutionWorkspaceArtifacts({
          trigger: "collector",
          cleanupReason: candidateCleanupReason,
          timedOutRegistries,
          isStillIdle: async () => {
            const rows = await db
              .select({ id: executionWorkspaces.id })
              .from(executionWorkspaces)
              .where(and(stillIdle(candidate), notExists(usedByAnotherRow(candidate))));
            return rows.length > 0;
          },
          workspace: {
            id: candidate.id,
            cwd: candidate.cwd,
            providerType: candidate.providerType,
            providerRef: candidate.providerRef,
            branchName: candidate.branchName,
            repoUrl: candidate.repoUrl,
            baseRef: candidate.baseRef,
            projectId: candidate.projectId,
            projectWorkspaceId: candidate.projectWorkspaceId,
            sourceIssueId: candidate.sourceIssueId,
            metadata: candidate.metadata ?? null,
          },
          projectWorkspace: candidate.projectWorkspaceCwd
            ? { cwd: candidate.projectWorkspaceCwd, cleanupCommand: null }
            : null,
        });

        // Removal is not all-or-nothing and does not throw: an unowned or
        // foreign-owned registration is *declined* (BLO-19607) and an
        // unreadable registry is a warning, both leaving the tree on disk with
        // `cleaned: false`. Archiving on that path would null the stamp, which
        // `selectEligible` requires, so the row could never be reconsidered —
        // turning a recoverable leak into a permanent one and logging it as a
        // success. Archive only on a proven removal, and see
        // `classifyRemovalProof` for why `cleaned` alone is not that proof.
        //
        // Kept collector-local rather than changing `cleaned` itself, so the
        // persist-rollback and operator-PATCH callers of
        // `cleanupExecutionWorkspaceArtifacts` keep their existing contract.
        const removalProof = cleanup.cleaned && worktreePath
          ? await inspectWorktreeReclaimSafety(worktreePath, { trigger: "collector", cleanupReason: candidateCleanupReason })
          : null;
        const retainReason = classifyRemovalProof(cleanup.cleaned, removalProof?.reason ?? null);
        if (retainReason) {
          await deferCandidate(candidate.id, retainReason, candidateCleanupReason);
          skipped += 1;
          logger.warn(
            {
              executionWorkspaceId: candidate.id,
              worktreePath,
              reason: retainReason,
              detail: removalProof?.detail ?? null,
              warnings: cleanup.warnings,
            },
            "reconcileExecutionWorkspaceCleanup: retained worktree still present after cleanup",
          );
          continue;
        }

        const archived = await db
          .update(executionWorkspaces)
          .set({
            status: "archived",
            closedAt: now,
            cleanupEligibleAt: null,
            cleanupReason: "collected",
            updatedAt: now,
          })
          .where(stillIdle(candidate))
          .returning({ id: executionWorkspaces.id });
        if (archived.length === 0) {
          skipped += 1;
          logger.warn(
            { executionWorkspaceId: candidate.id, worktreePath },
            "reconcileExecutionWorkspaceCleanup: a run took the workspace up during its removal; left the row to the run",
          );
          continue;
        }

        // BLO-42036: drop the now-dangling pointer from every issue bound to
        // this row. `isClosedIsolatedExecutionWorkspace` refuses comments,
        // agent patches and checkout on any issue whose linked workspace is
        // closed, and the only route that can re-point the binding is the
        // issue PATCH — which that same guard refuses for an agent. So a
        // collected workspace used to make its source issue permanently
        // unwritable by its own assignee, with no agent-reachable remedy; a
        // `critical` alert row was born unwritable 53 minutes after its
        // worktree was collected and carried no record of the incident it
        // fired for.
        //
        // Safe precisely here and nowhere else on the close paths: reaching
        // this statement means `inspectWorktreeReclaimSafety` PROVED the tree
        // held no uncommitted change and no unpushed commit and that it is
        // gone from disk, so the binding points at nothing recoverable. The
        // operator-archive and `cleanup_failed` paths keep their binding, and
        // keep the guard, because there the directory may still hold work.
        // `executionWorkspaces.sourceIssueId` is the durable reverse link, so
        // history survives the unbind.
        //
        // Mirrors the `shared_workspace` unbind the operator archive already
        // performs in `routes/execution-workspaces.ts`.
        await db
          .update(issues)
          .set({ executionWorkspaceId: null, updatedAt: now })
          .where(
            and(
              eq(issues.companyId, candidate.companyId),
              eq(issues.executionWorkspaceId, candidate.id),
            ),
          );
        collected += 1;
        logger.info(
          {
            executionWorkspaceId: candidate.id,
            worktreePath,
            warnings: cleanup.warnings,
          },
          "reconcileExecutionWorkspaceCleanup: collected execution workspace",
        );
      } catch (err) {
        failed += 1;
        logger.warn(
          { err, executionWorkspaceId: candidate.id, worktreePath },
          "reconcileExecutionWorkspaceCleanup: collection failed",
        );
      }
    }

    const result = { stamped, scanned, collected, skipped, failed };
    // PEN-3692: recorded here rather than at the `index.ts` call site so the
    // census cannot be lost by a future caller that forgets, and so it sits
    // next to the `return` any new field would also have to pass through.
    recordExecutionWorkspaceCollectorPass(result, { stopReason });
    return result;
  }

  return { reconcileExecutionWorkspaceCleanup, stampIdleLegacyWorkspaces };
}
