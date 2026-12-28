import { and, eq, inArray, isNull, lte, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { routineRuns, routineTriggers } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";

// A leaf on purpose: issue-tree-control cannot import routines.ts, which reaches it back through issues.ts.

export function nextResultText(status: string, issueId?: string | null) {
  if (status === "issue_created" && issueId) return `Created execution issue ${issueId}`;
  if (status === "coalesced") return "Coalesced into an existing live execution issue";
  if (status === "skipped_paused") return "Skipped because the project is paused";
  if (status === "skipped") return "Skipped because a live execution issue already exists";
  if (status === "completed") return "Execution issue completed";
  // PEN-5281: `blocked` on this fleet is usually a temporary wait on a
  // dependency, not a failed firing. The run row still goes `failed` (it did
  // before this issue too), but the trigger is the carrier-health surface, and
  // reporting a waiting routine as failed there is the same habituation risk
  // that made the stale "Execution failed" expensive in the first place.
  if (status === "blocked") return "Execution issue blocked";
  if (status === "cancelled") return "Execution issue cancelled";
  if (status === "failed") return "Execution failed";
  return status;
}

// `issues.originRunId` is free text (plugins write their own) and a uuid column rejects anything
// else. `isUuidLike` trims before it matches, so bind the trimmed value: Postgres rejects a padded uuid.
export function routineRunIdFrom(originRunId: string | null) {
  const id = originRunId?.trim();
  return id && isUuidLike(id) ? id : null;
}

// PEN-5281: carry a run's late-arriving terminal status back onto its
// trigger, so `lastResult` reports what the execution issue actually did
// rather than whatever the dispatch attempt last wrote there.
//
// This writes `lastResult` and NOTHING else, deliberately. It is a correction
// to a fire that is already recorded, not a new fire, so every "when did this
// last run" column has to be left alone: `lastFiredAt`, `nextRunAt`,
// `lastEnqueuedAt`, and -- the one that is easy to miss -- the ROUTINE row's
// `lastTriggeredAt`. That is why this does not go through
// `updateRoutineTouchedState`, which always writes `routines.lastTriggeredAt`
// unconditionally (`:1443`). A newer fire on the same routine can come from a
// path this trigger knows nothing about -- a manual or API run, which carries
// `triggerId: null` but still advances `lastTriggeredAt`, or a second trigger
// on the routine -- so routing a correction through that helper would rewind
// the routine to an older fire and make a live routine read as if it had not
// run since. That is this very defect, one table over (Ally review, #3276).
//
// The newest-fire test is the UPDATE's own predicate rather than a preceding
// SELECT: check-then-act would still lose to a fire landing in between, and
// this costs one round trip instead of two.
export async function syncTriggerResultForFinalizedRun(
  executor: Db,
  run: typeof routineRuns.$inferSelect,
  status: string,
) {
  if (!run.triggerId) return;
  await executor
    .update(routineTriggers)
    .set({ lastResult: nextResultText(status), updatedAt: new Date() })
    .where(and(
      eq(routineTriggers.id, run.triggerId),
      or(
        isNull(routineTriggers.lastFiredAt),
        lte(routineTriggers.lastFiredAt, run.triggeredAt),
      ),
    ));
}

// For direct `issues` cancels, which bypass `syncRunStatusForIssue`. Call it in the cancel's transaction.
export async function closeRoutineRunsForCancelledIssues(
  executor: Db,
  companyId: string,
  originRunIds: (string | null)[],
  now: Date,
) {
  const runIds = originRunIds.map(routineRunIdFrom).filter((id): id is string => id !== null);
  if (runIds.length === 0) return;
  const closed = await executor
    .update(routineRuns)
    .set({
      status: "failed",
      failureReason: "Execution issue moved to cancelled",
      completedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(routineRuns.companyId, companyId),
        inArray(routineRuns.id, runIds),
        // Never rewrite an outcome the fire already recorded.
        eq(routineRuns.status, "issue_created"),
      ),
    )
    .returning();
  for (const run of closed) {
    await syncTriggerResultForFinalizedRun(executor, run, "cancelled");
  }
}
