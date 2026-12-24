import { and, eq, gt, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "@paperclipai/db";
import { heartbeatRuns, worktreeClaims } from "@paperclipai/db";
import { BranchClaimConflictError } from "./branch-run-claims.js";
import { resolvePathForWorktreeComparison } from "./workspace-runtime.js";

/** Longer than the list and removal timeouts together, so only a crashed collector lets it lapse. */
export const WORKTREE_COLLECTOR_LEASE_MS = 30 * 60 * 1000;

/** A run met the collector's claim. A subclass, so the run is deferred like any claim conflict. */
export class WorktreeClaimConflictError extends BranchClaimConflictError {
  constructor(runId: string, worktreePath: string) {
    super(runId, worktreePath, null, null);
    this.message = `Run ${runId} cannot use worktree "${worktreePath}" while the collector is removing it`;
    this.name = "WorktreeClaimConflictError";
  }
}

/** Serializes check-then-insert per real path. */
async function withPathLock<T>(
  db: Db,
  companyId: string,
  worktreePath: string,
  fn: (tx: DbTransaction, realPath: string) => Promise<T>,
): Promise<T> {
  const realPath = await resolvePathForWorktreeComparison(worktreePath);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`worktree_claim:${companyId}:${realPath}`}))`);
    return fn(tx, realPath);
  });
}

const onPath = (companyId: string, realPath: string) =>
  and(eq(worktreeClaims.companyId, companyId), eq(worktreeClaims.worktreePath, realPath));

/** A run takes this before it touches a directory. Runs do not exclude each other. */
export async function claimWorktreeForRun(
  db: Db,
  input: { companyId: string; runId: string; worktreePath: string },
): Promise<void> {
  await withPathLock(db, input.companyId, input.worktreePath, async (tx, realPath) => {
    const [collector] = await tx
      .select({ id: worktreeClaims.id })
      .from(worktreeClaims)
      .where(and(
        onPath(input.companyId, realPath),
        isNull(worktreeClaims.heartbeatRunId),
        gt(worktreeClaims.expiresAt, new Date()),
      ));
    if (collector) throw new WorktreeClaimConflictError(input.runId, realPath);
    await tx.insert(worktreeClaims).values({
      companyId: input.companyId,
      worktreePath: realPath,
      heartbeatRunId: input.runId,
    });
  });
}

/** Returns the claim id, or null while a running run (or another collector) holds the path. */
export async function claimWorktreeForCollector(
  db: Db,
  input: { companyId: string; worktreePath: string },
): Promise<string | null> {
  return withPathLock(db, input.companyId, input.worktreePath, async (tx, realPath) => {
    await tx.delete(worktreeClaims).where(and(
      onPath(input.companyId, realPath),
      or(
        and(isNull(worktreeClaims.heartbeatRunId), lte(worktreeClaims.expiresAt, new Date())),
        inArray(
          worktreeClaims.heartbeatRunId,
          tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(ne(heartbeatRuns.status, "running")),
        ),
      ),
    ));
    const [held] = await tx
      .select({ id: worktreeClaims.id })
      .from(worktreeClaims)
      .where(onPath(input.companyId, realPath))
      .limit(1);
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

export async function releaseWorktreeClaimsForRun(db: Db, runId: string): Promise<void> {
  await db.delete(worktreeClaims).where(eq(worktreeClaims.heartbeatRunId, runId));
}
