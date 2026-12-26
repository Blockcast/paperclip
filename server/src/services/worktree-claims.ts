import fs from "node:fs/promises";
import { and, eq, gt, inArray, isNull, lte, ne, notExists, or, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "@paperclipai/db";
import { externalRuntimeReservations, heartbeatRuns, worktreeClaims } from "@paperclipai/db";
import { BranchClaimConflictError } from "./branch-run-claims.js";
import { resolveWorktreeClaimPath, WORKTREE_CLAIM_PATH_NOT_READ } from "./workspace-runtime.js";

/** Longer than the list and removal timeouts together, so only a crashed collector lets it lapse. */
export const WORKTREE_COLLECTOR_LEASE_MS = 30 * 60 * 1000;

/** A run that cannot claim its worktree yet. A subclass, so it is deferred like any claim conflict. */
export class WorktreeClaimConflictError extends BranchClaimConflictError {
  /** `unreadable`: the path cannot be used. No lease ends that, so the caller has to stop retrying at some point. */
  constructor(
    runId: string,
    readonly worktreePath: string,
    readonly unreadable = false,
    reason = unreadable ? "it is missing, not a directory, or unreadable" : "the collector is removing or has removed it",
  ) {
    super(runId, worktreePath, null, null);
    this.message = `Run ${runId} cannot use worktree "${worktreePath}" yet: ${reason}`;
    this.name = "WorktreeClaimConflictError";
  }
}

/** One lock per company: a claim also covers what is under its path, so two different paths can conflict. */
async function withClaimLock<T>(db: Db, companyId: string, fn: (tx: DbTransaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`worktree_claim:${companyId}`}))`);
    return fn(tx);
  });
}

/** The claim is on `root` or inside it. */
const claimWithin = (root: string) => sql`starts_with(${worktreeClaims.worktreePath} || '/', ${`${root}/`})`;
/** The claim is on `dir` or a parent of it. */
const claimCovers = (dir: string) => sql`starts_with(${`${dir}/`}, ${worktreeClaims.worktreePath} || '/')`;

/** A run that ended can still have a live K8s Job: an unreleased reservation says so (BLO-21602). */
const noLiveRuntime = (db: Db | DbTransaction) => notExists(
  db.select({ id: externalRuntimeReservations.id })
    .from(externalRuntimeReservations)
    .where(and(
      eq(externalRuntimeReservations.runId, worktreeClaims.heartbeatRunId),
      isNull(externalRuntimeReservations.releasedAt),
    )),
);

/** A run takes this before it touches a directory. Runs do not exclude each other. */
export async function claimWorktreeForRun(
  db: Db,
  input: { companyId: string; runId: string; worktreePath: string; mustExist?: boolean },
): Promise<void> {
  const realPath = await resolveWorktreeClaimPath(input.worktreePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === WORKTREE_CLAIM_PATH_NOT_READ) {
      throw new WorktreeClaimConflictError(input.runId, input.worktreePath, false, "the filesystem beside it is stalled");
    }
    throw new WorktreeClaimConflictError(input.runId, input.worktreePath, true);
  });
  await withClaimLock(db, input.companyId, async (tx) => {
    const [collector] = await tx
      .select({ id: worktreeClaims.id })
      .from(worktreeClaims)
      .where(and(
        eq(worktreeClaims.companyId, input.companyId),
        claimCovers(realPath),
        isNull(worktreeClaims.heartbeatRunId),
        gt(worktreeClaims.expiresAt, new Date()),
      ))
      .limit(1);
    if (collector) throw new WorktreeClaimConflictError(input.runId, realPath);
    await tx.insert(worktreeClaims).values({
      companyId: input.companyId,
      worktreePath: realPath,
      heartbeatRunId: input.runId,
    });
  });
  // The collector can have removed it since the run resolved it. Checked under the claim, so it stays.
  if (input.mustExist && !(await fs.stat(realPath).then((stats) => stats.isDirectory(), () => false))) {
    throw new WorktreeClaimConflictError(input.runId, realPath, true);
  }
}

/** Returns the claim id, or null when the worktree has to be kept: in use, or its real path cannot be read. */
export async function claimWorktreeForCollector(
  db: Db,
  input: { companyId: string; worktreePath: string },
): Promise<string | null> {
  const realPath = await resolveWorktreeClaimPath(input.worktreePath).catch(() => null);
  if (realPath === null) return null;
  return withClaimLock(db, input.companyId, async (tx) => {
    const onTree = and(eq(worktreeClaims.companyId, input.companyId), claimWithin(realPath));
    await tx.delete(worktreeClaims).where(and(
      onTree,
      or(
        and(isNull(worktreeClaims.heartbeatRunId), lte(worktreeClaims.expiresAt, new Date())),
        and(
          inArray(
            worktreeClaims.heartbeatRunId,
            tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(ne(heartbeatRuns.status, "running")),
          ),
          noLiveRuntime(tx),
        ),
      ),
    ));
    const [held] = await tx.select({ id: worktreeClaims.id }).from(worktreeClaims).where(onTree).limit(1);
    if (held) return null;
    const [claim] = await tx
      .insert(worktreeClaims)
      .values({
        companyId: input.companyId,
        worktreePath: realPath,
        expiresAt: new Date(Date.now() + WORKTREE_COLLECTOR_LEASE_MS),
      })
      .returning({ id: worktreeClaims.id });
    return claim!.id;
  });
}

export async function releaseWorktreeClaim(db: Db, claimId: string): Promise<void> {
  await db.delete(worktreeClaims).where(eq(worktreeClaims.id, claimId));
}

/** Keeps the claims while the run's K8s Job may be alive; the collector drops them after that. */
export async function releaseWorktreeClaimsForRun(db: Db, runId: string): Promise<void> {
  await db.delete(worktreeClaims).where(and(eq(worktreeClaims.heartbeatRunId, runId), noLiveRuntime(db)));
}
