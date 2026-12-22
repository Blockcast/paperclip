import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, issueRelations, issues, type Db, type DbTransaction } from "@paperclipai/db";
import { TERMINAL_HEARTBEAT_RUN_STATUS_VALUES } from "./issue-execution-lock.js";
import { buildIssueMonitorEligibilityClear } from "./issue-execution-policy.js";
import { logIssueMonitorClearedUndeliverable, type ActivityPublish } from "./activity-log.js";
import { externalWaitDescriptionCandidate, externalWaitFromDescription } from "./external-wait-declaration.js";

type DbOrTransaction = Db | DbTransaction;

/**
 * PEN-6577 — opt in to deferred publication of the monitor-clear activity
 * events this module logs.
 *
 * These entry points take `Db | DbTransaction`, so they cannot know whether
 * there is a commit to wait for, and they cannot see it if there is. Pass an
 * array from a TRANSACTIONAL caller and drain it after the transaction
 * commits; the live events are then withheld until the activity rows they
 * describe are visible, and a rollback drops them with the rows.
 *
 * Omitting it keeps publication inline. That is correct on a plain pool handle
 * and is the previous behaviour everywhere else, so adopting this is per-caller
 * and never loses an event — the failure mode of returning the publishes and
 * letting a caller forget to run them.
 */
export type RestoreCheckoutPromotionOptions = {
  deferredPublishes?: ActivityPublish[];
};

/**
 * The issue columns that jointly identify the current execution owner.
 *
 * Recovery observations carry this snapshot across a few awaits.  Consumers
 * must compare all three fields after taking the issue ownership lock; a
 * partial comparison can accept an adopter that changed only one half of the
 * execution lock pair.
 */
export type IssueLockOwnerState = {
  executionRunId: string | null;
  checkoutRunId: string | null;
  assigneeAgentId: string | null;
};

export function issueLockOwnerStateMatches(
  expected: IssueLockOwnerState,
  actual: IssueLockOwnerState,
): boolean {
  return expected.executionRunId === actual.executionRunId &&
    expected.checkoutRunId === actual.checkoutRunId &&
    expected.assigneeAgentId === actual.assigneeAgentId;
}

/**
 * Serialize every mutation that can transfer an issue's execution ownership.
 *
 * The recovery sweep and checkout adoption both perform several reads and
 * writes on pooled connections. A row lock alone cannot coordinate those
 * paths: recovery deliberately keeps its transaction open while its dependent
 * side effects use other connections. Keep this key in one helper so both
 * paths acquire the same transaction-scoped lock before taking the issue row
 * lock or making an ownership decision.
 */
export async function lockIssueOwnership(
  dbOrTx: Pick<DbOrTransaction, "execute">,
  companyId: string,
  issueId: string,
): Promise<void> {
  await dbOrTx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${companyId} || ':' || ${issueId}, 0))`,
  );
}

/**
 * Clear every issue-ownership column that still points at a terminalizing run.
 *
 * Each column is guarded independently so a stale finalizer cannot erase a
 * newer execution claim. The checkout column must be released alongside the
 * execution lock: restoring the queue-tier status while leaving a terminal
 * checkout owner behind makes the restored issue impossible to check out.
 */
export async function releaseIssueRunOwnership(
  dbOrTx: DbOrTransaction,
  target: { issueId: string; companyId: string; runId: string; updatedAt?: Date },
): Promise<boolean> {
  const released = await dbOrTx
    .update(issues)
    .set({
      checkoutRunId: sql<string | null>`case
        when ${issues.checkoutRunId} = ${target.runId} then null
        else ${issues.checkoutRunId}
      end`,
      executionRunId: sql<string | null>`case
        when ${issues.executionRunId} = ${target.runId} then null
        else ${issues.executionRunId}
      end`,
      executionAgentNameKey: sql<string | null>`case
        when ${issues.executionRunId} = ${target.runId} then null
        else ${issues.executionAgentNameKey}
      end`,
      executionLockedAt: sql<Date | null>`case
        when ${issues.executionRunId} = ${target.runId} then null
        else ${issues.executionLockedAt}
      end`,
      updatedAt: target.updatedAt ?? new Date(),
    })
    .where(
      and(
        eq(issues.id, target.issueId),
        eq(issues.companyId, target.companyId),
        or(eq(issues.checkoutRunId, target.runId), eq(issues.executionRunId, target.runId)),
      ),
    )
    .returning({ id: issues.id });

  return released.length > 0;
}

/**
 * BLO-29554 — a row parked on a monitor the run deliberately armed.
 *
 * These are the per-issue columns `tickDueIssueMonitors` dispatches on, minus
 * the due-time check: while this holds, the only thing about the *row* standing
 * between it and its wake is the `in_progress` status the restore is about to
 * take away.
 *
 * It is deliberately not the dispatcher's whole predicate. `tickDueIssueMonitors`
 * also joins `companies` and requires `status = 'active'`, and that condition is
 * excluded here on purpose, because the two predicates are answering different
 * questions. The dispatcher asks "can this fire *now*"; this guard asks "is the
 * scheduled work still worth keeping". Company status is the one input where
 * those diverge: `paused` and `archived` are both reversible administrative
 * states — `routes/companies.ts` handles `paused → active` and
 * `archived → active` explicitly, un-pausing the agents it parked — so a
 * non-active company means "not yet", not "never".
 *
 * Folding company status in would therefore make teardown during a pause restore
 * the row and let {@link reconcileRestoredMonitors} clear the monitor as
 * `invalid_status`, destroying the armed wake permanently. Reactivating the
 * company could not bring it back. That is precisely the loss this fix exists to
 * prevent, triggered by a routine admin action instead of a run ending. Holding
 * the promotion instead costs a stale-looking `in_progress` in a company where
 * nothing dispatches at all — inert while it stays non-active, and correct the
 * moment it comes back, because the monitor is still there to fire and the
 * preserved marker still lands the demotion at the end of the run it wakes.
 */
const holdsDispatchableMonitor = sql`(
  ${issues.monitorNextCheckAt} is not null
  and ${issues.assigneeAgentId} is not null
  and ${issues.assigneeUserId} is null
)`;

/**
 * The guard shared by both restore entry points: a checkout promotion may only be
 * undone while nothing else has a claim on the row.
 *
 * Kept as one expression so the single-issue and batch variants can never drift
 * apart — a divergence here would show up as an issue demoted out from under a
 * live run, which is the failure mode this whole guard exists to prevent.
 *
 * An armed monitor is one of those claims (BLO-29554). Checkout promotes a
 * queue-tier row to `in_progress`, a run parks the issue on a timed re-check and
 * arms a monitor against that status, and teardown used to restore the
 * queue-tier status underneath it. BLO-28900 made the outcome visible by
 * clearing the stranded monitor, which stops the row *lying* about being
 * scheduled — but the scheduled work is still lost, and losing it is the actual
 * cost: on BLO-30563 it was two nights of a nightly CronJob log that only exists
 * inside a retention window of hours.
 *
 * So keep the promotion rather than tidy up the corpse. While a dispatchable
 * monitor is armed, `in_progress` is not a stale checkout artifact — it is the
 * state the monitor needs in order to fire. The restore marker is deliberately
 * left in place, so the demotion still happens at the end of whichever run the
 * monitor wakes: deferred, not cancelled, and `in_progress` does not decay back
 * into the high-water mark BLO-20649 removed.
 */
const restorableCheckoutPromotion = and(
  eq(issues.status, "in_progress"),
  isNotNull(issues.checkoutRestoreStatus),
  sql`not ${holdsDispatchableMonitor}`,
  // `x IN (NULL)` is NULL rather than true, so a row with both lock columns
  // already cleared correctly matches NOT EXISTS and is restored.
  sql`not exists (
    select 1 from ${heartbeatRuns}
    where ${heartbeatRuns.id} in (${issues.checkoutRunId}, ${issues.executionRunId})
      and ${heartbeatRuns.status} not in ${sql.raw(
        `(${TERMINAL_HEARTBEAT_RUN_STATUS_VALUES.map((s) => `'${s}'`).join(", ")})`,
      )}
  )`,
);

/**
 * Does this row have a blocker that can still reach `done`?
 *
 * `issue_relations` stores "X is blocked by Y" as `type = 'blocks'` with
 * `issue_id = Y` and `related_issue_id = X`, so a row's own blockers are the
 * edges pointing *at* it. A blocker counts as resolved only when it is `done`
 * (`plugin-host-services.ts` filters `status !== "done"`), which is what
 * `issue_blockers_resolved_sweep` waits for before waking the dependent.
 */
const hasPendingBlocker = sql`exists (
  select 1
  from ${issueRelations}
  join ${issues} as blocker on blocker.id = ${issueRelations.issueId}
  where ${issueRelations.relatedIssueId} = ${issues.id}
    and ${issueRelations.companyId} = ${issues.companyId}
    and ${issueRelations.type} = 'blocks'
    and blocker.status not in ('done', 'cancelled')
)`;

/**
 * A `cancelled` blocker never reaches `done`, so it can never resolve.
 *
 * The resolved sweep fires on the transition to "every blocker done"; one
 * cancelled edge means that condition is unreachable, so the dependent waits
 * forever. A cancelled edge is therefore worse than no edge — it looks like a
 * live dependency on every triage surface.
 */
const hasCancelledBlocker = sql`exists (
  select 1
  from ${issueRelations}
  join ${issues} as blocker on blocker.id = ${issueRelations.issueId}
  where ${issueRelations.relatedIssueId} = ${issues.id}
    and ${issueRelations.companyId} = ${issues.companyId}
    and ${issueRelations.type} = 'blocks'
    and blocker.status = 'cancelled'
)`;

/**
 * BLO-33144 — the status to restore to, which is NOT always the recorded marker.
 *
 * `checkout` accepts `blocked` in `expectedStatuses`, so a row that was
 * `blocked` when a run picked it up records `blocked` as its restore marker. The
 * recovery path also *writes* `blocked` on a stranded row ("moving it to
 * `blocked` so it is visible for intervention"), and a later checkout of that
 * row records `blocked` in turn — so the marker is minted far more often than
 * genuine dependency-blocking would suggest.
 *
 * Restoring `blocked` verbatim is only safe when a blocker edge will actually
 * wake the row. The heartbeat skips `blocked`, so `blocked` with no resolvable
 * edge has no wake path at all: not a slow queue, a one-way ratchet that is
 * indistinguishable from a correctly-blocked row on every triage surface, so
 * nobody comes looking (BLO-27553). Measured on the 2026-09-10 cohort this
 * drain exists for: **141 of 141** rows whose marker was `blocked` had zero
 * blocker edges. A verbatim restore would have converted 141 visible rows —
 * rows that mint recovery actions and productivity reviews precisely *because*
 * they are loud — into 141 silent permanent strands. That is a worse state than
 * the bug, reached by something that looks like cleanup.
 *
 * So `blocked` is restored only when the row has at least one pending blocker
 * and no cancelled one; otherwise the row lands in `todo`, which keeps it in
 * `inbox-lite` and re-dispatchable. Every other marker restores verbatim.
 *
 * ---
 *
 * PEN-6587 — a declared external wait is the fourth arm, and it is why the `blocked`
 * marker is no longer the whole question.
 *
 * Kept in the SAME block as the BLO-33144 rationale above deliberately. JSDoc attaches
 * the nearest preceding block and only that one, so splitting these into two adjacent
 * JSDoc blocks silently orphans whichever ends up higher — and the one that would be
 * orphaned here is the 141-of-141 argument this arm is careful not to reopen. If a
 * fifth arm ever lands, extend this block rather than prefixing another one (PEN-6593).
 *
 * The 141-of-141 measurement above is sound and is not reopened: when it was taken, a
 * zero-blocker `blocked` row really was indistinguishable from a strand, so draining it
 * to `todo` was the only reading available. What has moved since is that such a row CAN
 * now say why it is waiting. A `doc/execution-semantics.md` two-line declaration names a
 * human and a concrete action (BLO-30445), and the stranded-blocked reconciler already
 * honours it — it is the one `blocked` row whose wake path is a person rather than an
 * edge, so "no edge" stops implying "no wake path" for exactly this population.
 *
 * Without this arm the two protections cancel out. The reconciler and the re-checker
 * both leave a declared wait alone, and this drain then flips it to `todo` on the next
 * checkout release — and a checkout is taken at DISPATCH, so the demotion is armed
 * before the woken run can read anything and cannot be declined by being careful.
 * Worse, it is invisible: the restore writes no activity row, so the audit instrument
 * that enumerated the other two actors cannot see this one by construction.
 *
 * Deliberately placed AFTER the blocker arms, so nothing about edge handling changes.
 * A declared row carrying a CANCELLED edge still lands here rather than on arm 2, which
 * is correct: the edge can never resolve, but the declared human still can, so the wake
 * path exists and the row is not a strand. An undeclared zero-blocker row is untouched
 * and still lands in `todo`.
 */
function checkoutRestoreTargetStatus(declaredExternalWaitIds: readonly string[]) {
  // No declaration in this batch is the overwhelmingly common case, and the arm is then
  // omitted entirely rather than emitted as a tautologically-false `in ()` — the
  // statement is then byte-for-byte the three-arm form that shipped before PEN-6587.
  const declaredArm =
    declaredExternalWaitIds.length > 0
      ? sql`when ${inArray(issues.id, [...declaredExternalWaitIds])} then 'blocked' `
      : sql``;
  return sql`case
    when ${issues.checkoutRestoreStatus} <> 'blocked' then ${issues.checkoutRestoreStatus}
    when ${hasPendingBlocker} and not ${hasCancelledBlocker} then 'blocked'
    ${declaredArm}else 'todo'
  end`;
}

/**
 * The ids in scope that carry an external-wait declaration, resolved in TS because the
 * predicate is a regex over the description and the restore is a SQL `UPDATE`.
 *
 * Resolved by calling {@link externalWaitFromDescription} rather than by restating it as
 * a Postgres `~*` match. A second definition is the failure this avoids: the predicate is
 * already read at four sites and has been corrected once for whitespace handling alone
 * (BLO-28618),
 * so a SQL copy would be a fifth spelling nothing keeps in step — and the first divergence
 * shows up as a hold silently dropped. This is the same shape the stranded-blocked
 * reconciler uses for the same predicate: select the candidates, then decide in TS.
 *
 * Narrowed to rows whose marker is `blocked`, because no other marker can reach the arm.
 * That is what keeps the extra statement cheap: on a batch with no `blocked` marker it
 * returns zero rows and the `case` is unchanged.
 *
 * Reads the FULL `description` column, never a `substring(...)` preview — a declaration
 * written past `ISSUE_LIST_DESCRIPTION_MAX_CHARS` parses as `null` from a preview, which
 * here would silently drain the row it exists to protect (BLO-31839).
 *
 * The read and the write are separate statements, so a description edit can land between
 * them. Both directions are benign and self-correcting: a declaration added in the window
 * restores `todo`, which is exactly today's behaviour and what the reconciler then leaves
 * alone; one removed in the window restores `blocked`, which the reconciler drains on its
 * next pass. Neither can strand a row, which is why this is not worth a lock.
 */
async function selectDeclaredExternalWaitIds(
  dbOrTx: DbOrTransaction,
  scope: SQL | undefined,
): Promise<string[]> {
  const candidates = await dbOrTx
    .select({ id: issues.id, description: externalWaitDescriptionCandidate })
    .from(issues)
    .where(and(scope, eq(issues.checkoutRestoreStatus, "blocked"), restorableCheckoutPromotion));

  return candidates
    .filter((row: { description: string | null }) => externalWaitFromDescription(row.description) !== null)
    .map((row: { id: string }) => row.id);
}

/**
 * BLO-29913 — `started_at` is part of the promotion, so undoing the promotion
 * must clear it.
 *
 * `checkoutStartedAtForCurrentRow` stamps `started_at = now()` on exactly the
 * transition this function reverses: it writes the clock only when checkout
 * actually promotes a queue-tier row, and preserves the existing value when the
 * row was already `in_progress`. The restore is therefore symmetric — it can
 * only fire while `checkout_restore_status` is set, which is only true for a
 * promotion that stamped the clock in the first place, so this never discards a
 * timestamp some other writer owns.
 *
 * Leaving it set is the load-bearing half of the bug. `long_active_duration`
 * measures wall-clock from `issues.started_at` to now, so a row restored to
 * `todo` with a stale `started_at` keeps accruing active duration in a queue
 * tier it is no longer being worked in, and mints a productivity review at 6h
 * for an episode that ended when the run died.
 */
const restoreCheckoutPromotionSet = (declaredExternalWaitIds: readonly string[] = []) => ({
  status: checkoutRestoreTargetStatus(declaredExternalWaitIds),
  checkoutRestoreStatus: null,
  startedAt: null,
  updatedAt: new Date(),
});

/**
 * The columns {@link reconcileRestoredMonitors} needs to decide whether a
 * restored row still holds a deliverable monitor.
 *
 * `UPDATE ... RETURNING` yields the POST-update tuple, so `status` here is the
 * restored queue-tier status rather than the `in_progress` the row was demoted
 * from — which is exactly the shape the eligibility check has to run against.
 */
const restoreReturning = {
  id: issues.id,
  // PEN-6571: carried so `reconcileRestoredMonitors` can record the clear it
  // performs. This pass destroys the monitor notes and used to write no
  // activity row at all, because the row it reads had no company to log under.
  companyId: issues.companyId,
  identifier: issues.identifier,
  status: issues.status,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  executionPolicy: issues.executionPolicy,
  executionState: issues.executionState,
  monitorNextCheckAt: issues.monitorNextCheckAt,
  monitorWakeRequestedAt: issues.monitorWakeRequestedAt,
  monitorLastTriggeredAt: issues.monitorLastTriggeredAt,
  monitorAttemptCount: issues.monitorAttemptCount,
  monitorNotes: issues.monitorNotes,
  monitorScheduledBy: issues.monitorScheduledBy,
};

type RestoredRow = {
  id: string;
  companyId: string;
  identifier: string;
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  executionPolicy: unknown;
  executionState: unknown;
  monitorNextCheckAt: Date | null;
  monitorWakeRequestedAt: Date | null;
  monitorLastTriggeredAt: Date | null;
  monitorAttemptCount: number | null;
  monitorNotes: string | null;
  monitorScheduledBy: string | null;
};

/**
 * BLO-28900 — clear any monitor the restore just made undeliverable.
 *
 * Checkout promotes a queue-tier row to `in_progress`; a run arms a monitor
 * against that transient status; teardown restores the original status. The
 * monitor survives reading `scheduled` while `tickDueIssueMonitors` can no
 * longer select the row, so the issue goes dark looking like an idle assignee.
 *
 * Since BLO-29554 the restore declines outright while a *dispatchable* monitor
 * is armed, so the status half of that conflict no longer reaches here. What
 * still does is the assignee half: a row whose monitor outlived its agent
 * assignee is undeliverable no matter which status it lands on, and there is no
 * promotion worth keeping for it. This pass is also shared with
 * `issueService.release()`, which can strip the assignee deliberately.
 *
 * PEN-6202 — this pass used to skip any row whose `monitorNextCheckAt` was
 * null, which is every monitor that had already FIRED. That is the one state a
 * restore cannot leave recoverable: `holdsDispatchableMonitor` declines the
 * restore outright while a monitor is ARMED, so the armed case never reaches a
 * demotion at all, and the only monitor state that can survive one is
 * `triggered` — precisely the state this pass excluded. The row then sat outside
 * `tickExpiredIssueMonitors`' `in_progress`/`in_review` window forever. Measured
 * at 91–106 days on three rows, each watching a pull request that had already
 * merged. The skip is gone; `buildIssueMonitorEligibilityClear` now decides.
 *
 * The restore itself stays one set-based statement — the batch form exists
 * precisely so cleanup scales without N round-trips. Reconciliation is a
 * separate per-row pass because each row carries its own `executionPolicy` /
 * `executionState` JSON, and it runs only for rows that actually hold a monitor.
 * In the common case that is zero rows and zero extra statements.
 *
 * Each clear is a compare-and-swap on `(status, monitor_next_check_at)`. The
 * restore may commit outside a transaction, so a concurrent actor can re-promote
 * the row and arm a fresh monitor between the two statements; without the guard
 * this pass would silently delete that new monitor and cause the very stall it
 * exists to prevent. A lost CAS means the row is no longer the one we decided
 * about, so skipping is correct.
 *
 * For a fired monitor the first half of that CAS cannot be an equality — the
 * value it would compare is null. `monitor_next_check_at is null` carries the
 * same meaning (a concurrent re-arm makes it non-null and the CAS correctly
 * fails), and it is paired with a second guard that the monitor has not been
 * cleared underneath us, so a concurrent clear's `clearReason` is never
 * overwritten with this pass's. That guard is `is distinct from 'cleared'`
 * rather than `= 'triggered'` on purpose: a legacy row whose trigger survives
 * only in the `monitor_last_triggered_at` / `monitor_attempt_count` columns has
 * no `executionState.monitor` to read, derives as `triggered`, and must not be
 * skipped by its own CAS.
 */
async function reconcileRestoredMonitors(
  dbOrTx: DbOrTransaction,
  rows: readonly RestoredRow[],
  deferredPublishes?: ActivityPublish[],
): Promise<void> {
  for (const row of rows) {
    const clear = buildIssueMonitorEligibilityClear({
      status: row.status,
      assigneeAgentId: row.assigneeAgentId,
      assigneeUserId: row.assigneeUserId,
      executionPolicy: row.executionPolicy as Record<string, unknown> | null,
      executionState: row.executionState as Record<string, unknown> | null,
      monitorNextCheckAt: row.monitorNextCheckAt,
      monitorWakeRequestedAt: row.monitorWakeRequestedAt,
      monitorLastTriggeredAt: row.monitorLastTriggeredAt,
      monitorAttemptCount: row.monitorAttemptCount,
      monitorNotes: row.monitorNotes,
      monitorScheduledBy: row.monitorScheduledBy,
    });
    if (!clear) continue;
    const cleared = await dbOrTx
      .update(issues)
      .set({ ...clear.patch, updatedAt: new Date() })
      .where(
        and(
          eq(issues.id, row.id),
          eq(issues.status, row.status),
          row.monitorNextCheckAt
            ? eq(issues.monitorNextCheckAt, row.monitorNextCheckAt)
            : and(
                isNull(issues.monitorNextCheckAt),
                sql`(${issues.executionState} -> 'monitor' ->> 'status') is distinct from 'cleared'`,
              ),
        ),
      )
      .returning({ id: issues.id });

    // PEN-6571: record the clear that just destroyed the notes. Gated on the
    // CAS above having matched — the guard can legitimately miss (another
    // writer cleared first), and a log line for a write that did not happen is
    // worse than none, because the reader cannot tell the two apart.
    //
    if (cleared.length === 0) continue;
    // PEN-6577: this pass is the one clear site whose handle is CONDITIONALLY a
    // transaction — 6 of the 14 calls to its three entry points pass a `tx` —
    // and it cannot see the commit from here. A caller that passes a sink is
    // telling us it will drain after committing, so publication is deferred. A
    // caller that passes none is either on a plain pool handle (where inline is
    // correct, there being no enclosing transaction to outlive) or has not
    // opted in yet, and keeps the previous behaviour rather than silently
    // losing the event.
    const publish = await logIssueMonitorClearedUndeliverable(dbOrTx as Db, {
      companyId: row.companyId,
      issueId: row.id,
      identifier: row.identifier,
      status: row.status,
      audit: clear.audit,
      source: "issue_checkout_status.reconcile_restored_monitors",
    }, { deferPublish: deferredPublishes !== undefined });
    deferredPublishes?.push(publish);
  }
}

/**
 * Undo a checkout's `in_progress` promotion when the run released without
 * advancing the issue.
 *
 * `checkout` records the pre-checkout status in `checkout_restore_status` and
 * promotes the row to `in_progress`. Every lock-release path used to clear only
 * the execution-lock columns, so the promotion survived forever and `in_progress`
 * decayed into a high-water mark of every issue any wake had ever touched
 * (BLO-20649).
 *
 * This is a single guarded statement, so it is safe to call from inside the same
 * transaction that clears the lock. It no-ops unless ALL of:
 *
 *   - the issue is still `in_progress` — a run that advanced it to `in_review`,
 *     `done` or `blocked` keeps the status it set;
 *   - a restore marker is present — any explicit status write clears the marker,
 *     so a deliberate `in_progress` write is never clobbered either;
 *   - neither `checkout_run_id` nor `execution_run_id` points at a live run — a
 *     still-executing run keeps its claim.
 *
 * Note both lock columns are checked, not just the one the caller cleared: a
 * caller that releases only the execution lock must not reset the status while a
 * live checkout still owns the row.
 *
 * `companyId` is required rather than inferred. Callers reach this from run
 * context (`gate.issueId`, a run's context snapshot), and an issue id read back
 * from persisted context is not guaranteed to belong to the company whose lock
 * the caller just released. Scoping the predicate makes a cross-company reset
 * structurally impossible instead of relying on every caller to pre-check.
 *
 * @returns true when a status was actually restored.
 */
export async function restoreCheckoutPromotedStatus(
  dbOrTx: DbOrTransaction,
  target: { issueId: string; companyId: string },
  options?: RestoreCheckoutPromotionOptions,
): Promise<boolean> {
  // One `scope` feeding both statements, so the rows the declaration pass considers and
  // the rows the update touches cannot drift apart — the same reason the restore guard
  // itself is shared rather than repeated.
  const scope = and(eq(issues.id, target.issueId), eq(issues.companyId, target.companyId));
  const declaredExternalWaitIds = await selectDeclaredExternalWaitIds(dbOrTx, scope);

  const restored = await dbOrTx
    .update(issues)
    .set(restoreCheckoutPromotionSet(declaredExternalWaitIds))
    .where(and(scope, restorableCheckoutPromotion))
    .returning(restoreReturning);

  await reconcileRestoredMonitors(dbOrTx, restored as RestoredRow[], options?.deferredPublishes);

  return restored.length > 0;
}

/**
 * Batch form of {@link restoreCheckoutPromotedStatus}, for callers releasing a
 * run's lock across every sibling issue at once.
 *
 * One statement rather than one per issue: the primary finalizer deliberately
 * clears its lock columns set-based so cleanup scales with the orphan count
 * without N round-trips, and restoration has to hold that same property or it
 * silently becomes the slow half of the same transaction.
 *
 * @returns the ids actually restored.
 */
export async function restoreCheckoutPromotedStatuses(
  dbOrTx: DbOrTransaction,
  target: { issueIds: readonly string[]; companyId: string },
  options?: RestoreCheckoutPromotionOptions,
): Promise<string[]> {
  if (target.issueIds.length === 0) return [];

  const scope = and(
    inArray(issues.id, [...target.issueIds]),
    eq(issues.companyId, target.companyId),
  );
  const declaredExternalWaitIds = await selectDeclaredExternalWaitIds(dbOrTx, scope);

  const restored = await dbOrTx
    .update(issues)
    .set(restoreCheckoutPromotionSet(declaredExternalWaitIds))
    .where(and(scope, restorableCheckoutPromotion))
    .returning(restoreReturning);

  await reconcileRestoredMonitors(dbOrTx, restored as RestoredRow[], options?.deferredPublishes);

  return restored.map((row: { id: string }) => row.id);
}

/**
 * BLO-33144 — restore every promotion that no run can ever carry back.
 *
 * The reconciliation half of BLO-29913. That fix made `sweepStaleIssueLocks`
 * restore the promotion when it clears a lock, which stops new strands, but it
 * is forward-only and structurally cannot drain the ones already there: the
 * sweep selects on `checkout_run_id is not null or execution_run_id is not
 * null`, and an earlier sweep pass already nulled both columns on these rows
 * without restoring the status. There is no lock left to find, so the fixed
 * sweep never selects them. Measured 2026-09-10: **225 of 225** drainable rows
 * had both lock columns NULL, i.e. every one was unreachable by the fix.
 *
 * Both-columns-NULL is exactly the condition that makes a row unreachable from
 * every other call site — those all take their issue ids from run context, and
 * a row with no run reference appears in none of them. So that is the predicate
 * here, which also keeps this pass disjoint from the sweep's: a row whose lock
 * still points at a terminal run is the sweep's to clear and restore in one
 * pass, and is deliberately left alone.
 *
 * Guarded by the same {@link restorableCheckoutPromotion} the single-issue and
 * batch forms use, so the drain and the steady-state path cannot diverge — a
 * divergence would show up as a row demoted out from under a live run. That
 * shared guard also makes this idempotent for free: the restore clears
 * `checkout_restore_status`, so a drained row no longer matches and a second
 * pass mutates nothing. The same property covers concurrent API replicas: two
 * sweeps racing this statement serialize on the row lock, and the loser
 * re-evaluates the predicate against the committed tuple and skips.
 *
 * Deliberately not company-scoped, unlike the two run-context forms. Those take
 * an issue id from persisted context, where the id is not guaranteed to belong
 * to the company whose lock the caller just released, so scoping is what makes a
 * cross-company reset structurally impossible. This one takes no ids at all — it
 * selects purely by shape, like the lock sweep it runs inside — so there is no
 * caller-supplied id to mis-scope, and reconciliation has to span every company
 * to do its job.
 *
 * An owner is required, and that is the same lesson as the `blocked` split
 * above arriving from the other side (BLO-30095). Heartbeat selection is BY
 * ASSIGNEE, so a `todo` row with neither an agent nor a user owner is returned
 * by no inbox and nothing can ever select it again — the mirror of the
 * `blocked`-with-no-edge strand, and quieter, because the row reads as a
 * healthy actionable issue on every triage surface. The `in_progress` row it
 * would replace is at least anomalous: it keeps `started_at` accruing and shows
 * up in any status-shaped sweep. So an ownerless row is left loud rather than
 * laundered into a silent one, and the promotion marker is left intact so a
 * later restore is still possible once it has an owner. A *user* assignee is a
 * real wake path — the row lands in that user's inbox — so only rows with
 * neither are skipped. Measured 2026-09-10 on the cohort this drain exists for:
 * 0 of 264 `in_progress` rows had neither owner, so this guard costs nothing
 * today and exists because the drain is permanent and estate-wide.
 *
 * Scoped to this pass rather than the shared guard on purpose: the two
 * run-context forms are driven by an actor that just held the row, and one of
 * them (`issueService.release()`) may strip the assignee deliberately as a
 * hand-back to the pool (a user release, or `unassign: true`). Only this pass
 * selects rows nobody has any context for.
 *
 * @returns the ids actually restored.
 */
export async function restoreStrandedCheckoutPromotions(
  dbOrTx: DbOrTransaction,
  options?: RestoreCheckoutPromotionOptions,
): Promise<string[]> {
  const scope = and(
    isNull(issues.checkoutRunId),
    isNull(issues.executionRunId),
    sql`(${issues.assigneeAgentId} is not null or ${issues.assigneeUserId} is not null)`,
  );
  const declaredExternalWaitIds = await selectDeclaredExternalWaitIds(dbOrTx, scope);

  const restored = await dbOrTx
    .update(issues)
    .set(restoreCheckoutPromotionSet(declaredExternalWaitIds))
    .where(and(scope, restorableCheckoutPromotion))
    .returning(restoreReturning);

  await reconcileRestoredMonitors(dbOrTx, restored as RestoredRow[], options?.deferredPublishes);

  return restored.map((row: { id: string }) => row.id);
}

/**
 * The value `checkout` should write to `checkout_restore_status` when it promotes
 * a row to `in_progress`.
 *
 * Evaluated against the row's PRE-update column values (Postgres `UPDATE ... SET`
 * reads the old tuple), so it captures the status the issue actually held.
 *
 * A row already sitting in `in_progress` has no meaningful pre-checkout status to
 * capture: either an earlier checkout's marker is still there and must be kept,
 * or the row is one of the pre-existing strands this fix exists to drain, which
 * restores to `todo`.
 */
export const checkoutRestoreStatusExpression = sql`case
  when ${issues.status} = 'in_progress' then coalesce(${issues.checkoutRestoreStatus}, 'todo')
  else ${issues.status}
end`;
