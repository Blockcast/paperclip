import { and, eq, isNull } from "drizzle-orm";
import type { Db, DbTransaction } from "@paperclipai/db";
import { branchRunClaims, externalRuntimeReservations, heartbeatRuns } from "@paperclipai/db";
import { TERMINAL_HEARTBEAT_RUN_STATUSES } from "./issues.js";
import { logger } from "../middleware/logger.js";

// BLO-21602: the issue-scoped run-ownership guard (issues.checkoutRunId /
// executionRunId) only ever compares a run against the ONE issue it is
// checked out on. Two runs of the same agent legitimately checked out on two
// *different* issues (e.g. a parent and its child) can both resolve to the
// same git branch/PR via a shared or inherited execution workspace, and
// neither ever collides with the other -- each independently commits and
// pushes, producing a divergent sibling commit. This module claims the
// branch itself as the contended resource, keyed by (companyId, branchKey),
// independent of which issue a run is checked out on.
//
// ⚠️ PEN-4764 — KNOWN GAP, MEASURED: this module only protects a branch the
// CONTROL PLANE knows about. Every place that ESTABLISHES a claim is gated on
// an execution-workspace branch name
// (`reusableExistingExecutionWorkspace.branchName` pre-realization, the
// computed branch while `realizeExecutionWorkspace` creates a git worktree,
// then `branchNameForInitialPersistence` at the re-key step). The renewal
// timer only extends a claim one of those already took, because it is gated on
// `activeBranchClaimKey`, which nothing else sets; a run that arms none of them
// renews nothing. A run
// whose issue has no execution workspace at all — `executionWorkspaceId:
// null`, the repo-less ephemeral-workspace shape that is every K8s run of a
// concurrency-enabled agent on `project_primary` — has no branch to key on at
// dispatch and therefore claims NOTHING. It then clones a repo ad hoc inside
// the agent process and pushes a branch this table never sees.
//
// So the "keyed by (companyId, branchKey), independent of which issue" framing
// above describes the KEY, not the coverage. The cross-issue hazard it was
// built for is still live for any seat that works without a managed workspace.
//
// Measured 2026-10-25 (Penstock `Devops` seat, maxConcurrentRuns 6):
//   * run `cc0893c3` — wake `issue_commented`, scoped to PEN-4555, holding
//     PEN-4555's `executionRunId`, preparing a docs fix on branch
//     `devops/pen-4555-prereqs-delivery-channel` of `Blockcast/magma`.
//   * run `3cbf5b49` — wake `github_pr_closed`, scoped to a DIFFERENT issue
//     (PEN-4707), which reacted to magma#2558 merging by pushing `92ded9ee` to
//     that same PEN-4555 branch at 20:08:23Z. Attributed via run timing; the
//     run logs were not read. `92ded9ee` itself cannot settle it — its trailer
//     is `Refs: PEN-4555, PEN-4707, ...` and its subject tags `(PEN-4555)`, so
//     the commit is consistent with either run having pushed it.
// Each held its own issue's lock and neither ever contended; the first signal
// was `cc0893c3`'s `git push` being rejected as behind. One CI burn (~30 check
// runs) was spent on the discarded head, one Ally review cycle was voided, and
// a `git push --force` to unstick it would have destroyed `92ded9ee`.
//
// Note the same-ISSUE case is NOT this gap and is already closed: a second
// dispatch for one issue is cancelled `duplicate_dispatch_suppressed`
// (verified on run `aed334df`, the second PEN-4555 wake in the same window).
// Fixing this one means claiming a branch the agent chooses AFTER dispatch,
// which no dispatch-time hook can observe — it needs an agent-side claim call
// or a push-time hook, and that design decision is open on PEN-4764.
//
// On that second option, to save the next reader the search: a pre-push hook
// ALREADY runs on every agent push — `runPrePushHook` in
// `packages/adapter-utils/src/github-git-egress-runtime.ts`, which is handed
// the exact `<local sha> <remote sha>` ref pairs a claim check would need, so
// it is the obvious candidate seam. It does NOT cover this case today: it
// scans only for credential-shaped material (PEN-3156) and checks nothing
// about branch ownership or contention. Its own THREAT MODEL also places it
// on an agent-writable surface, which makes it advisory rather than
// enforcement — so building the claim there bounds honest collisions like the
// one above, but would not stop a run that tampered with the hook.
export type BranchRunClaim = typeof branchRunClaims.$inferSelect;

const ACTIVE_BRANCH_CONSTRAINT = "branch_run_claims_active_branch_idx";
const DEFAULT_BRANCH_CLAIM_LEASE_MS = 30 * 60 * 1000;
type BranchClaimReadDb = Pick<Db | DbTransaction, "select">;

export class BranchClaimConflictError extends Error {
  readonly code = "branch_claim_conflict";

  constructor(
    readonly runId: string,
    readonly branchKey: string,
    readonly holderRunId: string | null,
    readonly holderIssueId: string | null,
  ) {
    super(
      `Run ${runId} cannot claim branch "${branchKey}"`
      + (holderRunId
        ? `; run ${holderRunId} (issue ${holderIssueId ?? "<unknown>"}) already holds it`
        : ""),
    );
    this.name = "BranchClaimConflictError";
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

/**
 * Canonicalizes a git remote URL to a `host/path` identity so the SSH
 * (`git@github.com:org/repo.git`), scp-like SSH with an explicit scheme
 * (`ssh://git@github.com/org/repo.git`), and HTTPS (`https://github.com/org/repo`)
 * forms of the *same* remote all collide on the same identity. Case-insensitive
 * and trims a trailing `.git`/slash. Falls back to a lowercase/trimmed copy of
 * the raw input for anything that doesn't match a recognized remote form,
 * rather than throwing -- an unrecognized value still needs a stable, if
 * narrower, identity.
 */
function canonicalizeGitRemoteIdentity(repoUrl: string): string {
  const trimmed = repoUrl.trim();
  if (!trimmed) return "unknown";

  const stripPath = (path: string) =>
    path
      .replace(/^\/+/, "")
      .replace(/\.git\/?$/, "")
      .replace(/\/+$/, "")
      .toLowerCase();

  // scp-like SSH syntax has no "://", e.g. `git@github.com:org/repo.git`.
  if (!trimmed.includes("://")) {
    const scpMatch = trimmed.match(/^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/);
    if (scpMatch) {
      const [, host, path] = scpMatch;
      return `${host.toLowerCase()}/${stripPath(path)}`;
    }
  } else {
    // Schemed forms: https://, http://, ssh://, git://, git+ssh://, ...
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname) {
        return `${parsed.hostname.toLowerCase()}/${stripPath(parsed.pathname)}`;
      }
    } catch {
      // fall through to the opaque fallback below
    }
  }

  return trimmed
    .toLowerCase()
    .replace(/\.git\/?$/, "")
    .replace(/\/+$/, "");
}

/**
 * Normalizes a repo + branch pair into the key branch_run_claims enforces
 * uniqueness on, so `git@github.com:Org/repo.git`, `ssh://git@github.com/Org/repo`,
 * and `https://github.com/Org/repo/` all collide on the same branch.
 */
export function computeBranchClaimKey(input: { repoUrl: string | null; branchName: string }): string {
  const normalizedRepo = input.repoUrl ? canonicalizeGitRemoteIdentity(input.repoUrl) : "unknown";
  return `${normalizedRepo}#${input.branchName}`;
}

async function getHeartbeatRunState(
  db: BranchClaimReadDb,
  runId: string,
): Promise<"live" | "missing" | "terminal"> {
  const run = await db
    .select({ status: heartbeatRuns.status })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, runId))
    .then((rows) => rows[0] ?? null);
  if (!run) return "missing";
  return TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status) ? "terminal" : "live";
}

/**
 * BLO-21602 (Ally round-3, Important #2): a terminal run STATUS does not mean
 * the worker is gone. `cancelled` / `timed_out` / `interrupted` are imposed
 * from outside, so the row goes terminal while the local process or K8s Job
 * is still alive and can still write to the branch. Handing the branch to a
 * sibling at that moment reproduces the divergent-commit hazard this table
 * exists to prevent.
 *
 * The trustworthy "worker is actually gone" signal already maintained by this
 * codebase is the run's external runtime reservation: the reconciler in
 * heartbeat.ts only releases one after verifying by exact Job name + uid that
 * the Job is genuinely gone or finished, and explicitly skips any reservation
 * whose Job is still active (BLO-18995). So an unreleased reservation means
 * "may still be running" and its absence means "quiesced".
 *
 * Runs with no reservation at all (in-process adapters) are treated as
 * quiesced -- there is no external Job to outlive the row.
 */
async function isHolderRunQuiesced(db: BranchClaimReadDb, runId: string): Promise<boolean> {
  const reservation = await db
    .select({ id: externalRuntimeReservations.id })
    .from(externalRuntimeReservations)
    .where(and(
      eq(externalRuntimeReservations.runId, runId),
      isNull(externalRuntimeReservations.releasedAt),
    ))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return reservation === null;
}

export async function acquireBranchRunClaim(
  db: Db,
  input: {
    companyId: string;
    branchKey: string;
    executionWorkspaceId: string | null;
    issueId: string;
    runId: string;
    agentId: string;
    now?: Date;
    leaseMs?: number;
  },
): Promise<BranchRunClaim> {
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + (input.leaseMs ?? DEFAULT_BRANCH_CLAIM_LEASE_MS));

  try {
    return await db.transaction(async (tx) => {
      const existing = await tx
        .select()
        .from(branchRunClaims)
        .where(and(
          eq(branchRunClaims.companyId, input.companyId),
          eq(branchRunClaims.branchKey, input.branchKey),
          isNull(branchRunClaims.releasedAt),
        ))
        .for("update")
        .then((rows) => rows[0] ?? null);

      if (existing) {
        if (existing.heartbeatRunId === input.runId) {
          return tx
            .update(branchRunClaims)
            .set({
              executionWorkspaceId: input.executionWorkspaceId ?? existing.executionWorkspaceId,
              expiresAt,
              lastRenewedAt: now,
              updatedAt: now,
            })
            .where(eq(branchRunClaims.id, existing.id))
            .returning()
            .then((rows) => rows[0]!);
        }

        const holderState = await getHeartbeatRunState(tx, existing.heartbeatRunId);
        if (holderState === "live") {
          throw new BranchClaimConflictError(input.runId, input.branchKey, existing.heartbeatRunId, existing.issueId);
        }

        // BLO-21602 (Ally round-3, Important #2): the holder's row is
        // terminal, but if it got there by external imposition
        // (cancelled / timed_out / interrupted) the trigger only stamped
        // releasePendingAt -- its worker may still be alive and writing to
        // this branch. Superseding here would hand the branch to this run
        // mid-write, which is the divergent-commit hazard itself.
        //
        // Hold the branch until either the holder is quiesced (its external
        // runtime reservation is gone -- see isHolderRunQuiesced) or its
        // lease expires. A terminal run renews nothing, so the lease is a
        // hard upper bound and the branch cannot deadlock behind a worker
        // that never reports. The refused challenger is deferred back to
        // `queued` with backoff by deferRunForBranchClaimConflict, so it
        // simply retries after the grace window.
        const leaseExpired = existing.expiresAt.getTime() <= now.getTime();
        if (existing.releasePendingAt && !leaseExpired) {
          if (!(await isHolderRunQuiesced(tx, existing.heartbeatRunId))) {
            throw new BranchClaimConflictError(
              input.runId,
              input.branchKey,
              existing.heartbeatRunId,
              existing.issueId,
            );
          }
        }

        await tx
          .update(branchRunClaims)
          .set({
            releasedAt: now,
            releaseReason: holderState === "missing"
              ? "holder_run_missing"
              : existing.releasePendingAt
                ? (leaseExpired ? "holder_release_pending_lease_expired" : "holder_quiesced")
                : "holder_run_terminal",
            updatedAt: now,
          })
          .where(and(eq(branchRunClaims.id, existing.id), isNull(branchRunClaims.releasedAt)));

        logger.warn(
          {
            branchKey: input.branchKey,
            supersededRunId: existing.heartbeatRunId,
            supersededIssueId: existing.issueId,
            claimingRunId: input.runId,
            claimingIssueId: input.issueId,
            holderState,
            holderReleasePendingAt: existing.releasePendingAt?.toISOString() ?? null,
            previousExpiresAt: existing.expiresAt.toISOString(),
          },
          "Superseded a stale branch run claim",
        );
      }

      return tx
        .insert(branchRunClaims)
        .values({
          companyId: input.companyId,
          branchKey: input.branchKey,
          executionWorkspaceId: input.executionWorkspaceId,
          issueId: input.issueId,
          heartbeatRunId: input.runId,
          agentId: input.agentId,
          acquiredAt: now,
          expiresAt,
          lastRenewedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .then((rows) => rows[0]!);
    });
  } catch (error) {
    if (error instanceof BranchClaimConflictError) throw error;
    if (!isConstraintConflict(error, ACTIVE_BRANCH_CONSTRAINT)) throw error;
    const conflicting = await db
      .select()
      .from(branchRunClaims)
      .where(and(
        eq(branchRunClaims.companyId, input.companyId),
        eq(branchRunClaims.branchKey, input.branchKey),
        isNull(branchRunClaims.releasedAt),
      ))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    throw new BranchClaimConflictError(
      input.runId,
      input.branchKey,
      conflicting?.heartbeatRunId ?? null,
      conflicting?.issueId ?? null,
    );
  }
}

export async function releaseBranchRunClaim(
  db: Db,
  input: { runId: string; reason: string; now?: Date },
): Promise<BranchRunClaim | null> {
  const now = input.now ?? new Date();
  return db
    .update(branchRunClaims)
    .set({
      releasedAt: now,
      releaseReason: input.reason,
      updatedAt: now,
    })
    .where(and(eq(branchRunClaims.heartbeatRunId, input.runId), isNull(branchRunClaims.releasedAt)))
    .returning()
    .then((rows) => rows[0] ?? null);
}

/**
 * Releases only the claim this run holds on ONE specific branch key, leaving
 * any other claim it holds intact. Used when a run acquires its branch claim
 * before the execution workspace is realized (from the durable
 * `execution_workspaces.branch_name`) and realization then resolves a
 * different branch: the run takes the new key first, then drops the
 * provisional one here, so it is never simultaneously the recorded holder of
 * two branches and never leaves the provisional key claimed after moving off
 * it. Unlike `releaseBranchRunClaim`, which is the end-of-run sweep, this is
 * deliberately narrow.
 */
export async function releaseBranchRunClaimForKey(
  db: Db,
  input: { runId: string; branchKey: string; reason: string; now?: Date },
): Promise<BranchRunClaim | null> {
  const now = input.now ?? new Date();
  return db
    .update(branchRunClaims)
    .set({
      releasedAt: now,
      releaseReason: input.reason,
      updatedAt: now,
    })
    .where(and(
      eq(branchRunClaims.heartbeatRunId, input.runId),
      eq(branchRunClaims.branchKey, input.branchKey),
      isNull(branchRunClaims.releasedAt),
    ))
    .returning()
    .then((rows) => rows[0] ?? null);
}

export async function getActiveBranchRunClaimForRun(db: Db, runId: string): Promise<BranchRunClaim | null> {
  return db
    .select()
    .from(branchRunClaims)
    .where(and(eq(branchRunClaims.heartbeatRunId, runId), isNull(branchRunClaims.releasedAt)))
    .then((rows) => rows[0] ?? null);
}
