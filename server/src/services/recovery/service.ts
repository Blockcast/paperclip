import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Db, DbTransaction } from "@paperclipai/db";
import {
  DEFAULT_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS,
  MAX_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS,
  MIN_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS,
  PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
  getAgentWorkEligibility,
  renewedIssueMonitorMaxAttempts,
  buildManualResolutionGuidance,
  type IssueGraphLivenessAutoRecoveryPreview,
  type IssueGraphLivenessAutoRecoveryPreviewItem,
  type IssueRecoveryAction,
  type IssueRecoveryActionKind,
  type IssueRecoveryActionRetiringBound,
  type IssueStatus,
} from "@paperclipai/shared";
import {
  agents,
  agentTaskSessions,
  agentWakeupRequests,
  approvals,
  activityLog,
  backstopSweepCursors,
  companies,
  detachedQueuedRunRecoveries,
  externalRuntimeReservations,
  heartbeatRunEvents,
  heartbeatRunWatchdogDecisions,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issueApprovals,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issueWorkProducts,
  issues,
  routineRuns,
  routines,
  workspaceOperations,
} from "@paperclipai/db";
import { EXTERNAL_LIFECYCLE_ADAPTER_TYPES } from "@paperclipai/shared/validators/agent";
import {
  OPEN_PULL_REQUEST_WORK_PRODUCT_STATUSES,
  PULL_REQUEST_WORK_PRODUCT_METADATA_SOURCE,
  PULL_REQUEST_WORK_PRODUCT_SOURCE_TRUST_ACTOR_ID,
} from "../pull-request-work-products.js";
import { loadConfig } from "../../config.js";
import { parseObject, asBoolean, asNumber } from "../../adapters/utils.js";
import { runningProcesses } from "../../adapters/index.js";
import { PENDING_SINCE } from "../approval-queue-metrics.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { findStandingPlanRejection } from "../plan-decisions.js";
import { wakeRequestTargetsIssueCondition } from "../agent-wakeup-target.js";
import { isDeliberateParkActive } from "../issue-park-expiry.js";
import { HttpError, forbidden, notFound } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { isPidAlive, isProcessGroupAlive, terminateLocalService } from "../local-service-supervisor.js";
import { redactCurrentUserText } from "../../log-redaction.js";
import { redactRunResultJson, redactSensitiveText } from "../../redaction.js";
import { PROVIDER_CAPACITY_MAX_HORIZON_MS } from "../provider-capacity-horizon-bound.js";
import { truncateText } from "../truncate-text.js";
// BLO-30087: the stale-lock sweeper below is the second consumer of the
// "output silence means the holder is dead" heuristic. k8s-job-liveness is a
// leaf module (k8s client + logger + redactor only), so importing it here adds
// no cycle — heartbeat.ts imports THIS module, so the dependency cannot run the
// other way.
import {
  AGENT_POD_BUSY_MAX_STALE_MS,
  probeAgentPodActivity,
} from "../k8s-job-liveness.js";
import { logActivity, type ActivityPublish } from "../activity-log.js";
import { budgetService } from "../budgets.js";
import { instanceSettingsService } from "../instance-settings.js";
import {
  PENDING_RECOVERY_WAKE_CEILING_TIMEOUT_MULTIPLIER,
  PENDING_RECOVERY_WAKE_RUN_STATUSES,
  RECOVERY_HANDOFF_COMMENT_GRANT_TTL_MS,
  issueRecoveryActionService,
} from "../issue-recovery-actions.js";
import {
  isVerifiedIssueTreeControlInteractionWake,
  issueTreeControlService,
} from "../issue-tree-control.js";
import {
  TERMINAL_HEARTBEAT_RUN_STATUSES,
  externalWaitFromDescription,
  issueService,
  lockIssueParentMutationCompany,
  type IssueDependencyReadiness,
} from "../issues.js";
import { externalWaitDescriptionCandidate } from "../external-wait-declaration.js";
import {
  issueLockOwnerStateMatches,
  lockIssueOwnership,
  releaseIssueRunOwnership,
  restoreCheckoutPromotedStatus,
  restoreStrandedCheckoutPromotions,
  type IssueLockOwnerState,
} from "../issue-checkout-status.js";
import {
  applyIssueMonitorPolicyTransition,
  buildIssueMonitorClear,
  buildIssueMonitorEligibilityClear,
  derivePersistedMonitorState,
  isMonitorNextCheckAtLive,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
} from "../issue-execution-policy.js";
import {
  ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
  buildIssueBlockersResolvedWakeIdempotencyKey,
  findExistingIssueBlockersResolvedWakeForAnyKey,
} from "../issue-dependency-wakeups.js";
import {
  type AgentOrgRow,
  evaluateAgentInvokability,
  evaluateAgentInvokabilityFromDb,
} from "../agent-invokability.js";
import {
  extractWakeCommentIds,
  isTerminalIssueStatus,
  locklessDeferredWakeTerminalError,
  classifyDeferredWakeReopen,
  LOCKLESS_DEFERRED_WAKE_DEPENDENCY_BLOCKED_ERROR,
  LOCKLESS_DEFERRED_WAKE_PROMOTED_ERROR,
} from "../deferred-wake-reopen.js";
import { getRunLogStore } from "../run-log-store.js";
import {
  DEFAULT_MAX_SUCCESSFUL_RUN_HANDOFF_ATTEMPTS,
  FINISH_SUCCESSFUL_RUN_HANDOFF_REASON,
  SUCCESSFUL_RUN_MISSING_STATE_REASON,
  buildSuccessfulRunHandoffExhaustedNotice,
  noticeMetadataReferencesRecoveryAction,
  type SuccessfulRunHandoffNotice,
} from "./successful-run-handoff.js";
import {
  RECOVERY_ORIGIN_KINDS,
  buildIssueGraphLivenessLeafKey,
  isStrandedIssueRecoveryOriginKind,
  parseIssueGraphLivenessIncidentKey,
} from "./origins.js";
import { postRoutineSchedulerFailureHeartbeat } from "./routine-scheduler-heartbeat.js";
import { coldInReviewGaugeEntries } from "./cold-in-review-gauge.js";
import {
  PENDING_INTERACTION_MAX_AGE_MS,
  classifyIssueGraphLiveness,
  type IssueLivenessFinding,
} from "./issue-graph-liveness.js";
import {
  recoveryAssigneeAdapterOverrides,
  withRecoveryModelProfileHint,
  withStrandedRecoveryWakeWorkClass,
} from "./model-profile-hint.js";
import {
  createActivePauseHoldPrefilter,
  isAutomaticRecoverySuppressedByPauseHold,
} from "./pause-hold-guard.js";
import { createPassTimer, type PassTimer } from "./pass-timing.js";
import { type AgentRosterMemo, createAgentRosterMemo } from "./agent-roster-memo.js";
import {
  createStrandedAttendancePrefetch,
  type IssueAttendanceEvidence,
  type StrandedAttendanceWindow,
} from "./stranded-attendance-prefetch.js";
import {
  rotateStrandedCandidates,
  runBudgetedStrandedLoop,
  type StrandedSweepKey,
} from "./stranded-sweep-budget.js";
import {
  resolveStrandedEscalationStatus,
  shouldReuseStrandedRecoveryAction,
} from "./stranded-escalation-status.js";
import {
  recordBackstopCandidateSkipped,
  recordBackstopSweepCompleted,
  recordRecoveryActionAutoDischarged,
  recordRecoveryHorizonExpired,
  setBackstopDeferredCandidates,
  setColdInReviewIssueMetricsRefreshSuccess,
  setColdInReviewIssueOldestAgeMetrics,
} from "../metrics.js";
import {
  EXTERNAL_WAIT_YIELD_ERROR_CODE,
  isInfraFailureRun,
  isLegacySessionUnavailableAdapterMismatch,
  ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES,
  isZeroTokenStartupFailureRun,
  isZeroTokenSessionResetRetryRun,
  SESSION_UNAVAILABLE_RECOVERY_MAX_ATTEMPTS,
  ZERO_TOKEN_SESSION_RESET_RETRY_REASON,
} from "./zero-token-startup-failure.js";

/**
 * The recovery transaction has already upserted its source-scoped action when
 * the issue UPDATE reports no match. That result is a lost write precondition,
 * not a successful no-op: returning from the transaction callback would commit
 * the action/comment/activity rows without the matching issue mutation. Throw a
 * private sentinel so Drizzle rolls the transaction back, then translate it
 * back to the normal "another writer won" null result at the boundary.
 */
class RecoveryEscalationRollback extends Error {
  constructor() {
    super("Recovery escalation rolled back because the issue update matched no row");
    this.name = "RecoveryEscalationRollback";
  }
}

/**
 * The provider-quota monitor is created after the escalation transaction commits,
 * so a failed action CAS must abort the monitor transaction as well. Returning
 * from the transaction callback would commit an orphaned wake/run pair.
 */
class ProviderQuotaMonitorRollback extends Error {
  constructor() {
    super("Provider-quota recovery monitor action changed before it could be updated");
    this.name = "ProviderQuotaMonitorRollback";
  }
}

const EXECUTION_PATH_HEARTBEAT_RUN_STATUSES = ["queued", "running", "scheduled_retry"] as const;
const UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES = ["interrupted", "failed", "cancelled", "timed_out"] as const;
/**
 * Heartbeat-run statuses meaning "this run has not finished and is still going to run".
 *
 * Deliberately a POSITIVE list rather than the complement of the terminal set: a status
 * added upstream would silently read as pending through a `notInArray` test, and the
 * consumer below turns "pending" into "this wake was delivered" (PEN-3983).
 */
const PENDING_HEARTBEAT_RUN_STATUSES = ["queued", "scheduled_retry", "running"] as const;
export const ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS = 60 * 60 * 1000;
export const ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS = 4 * 60 * 60 * 1000;
export const ACTIVE_RUN_OUTPUT_CONTINUE_REARM_MS = 30 * 60 * 1000;
export const DEFAULT_LIVENESS_REESCALATION_COOLDOWN_MS = 60 * 60 * 1000;
// Derived, never hardcoded: the takeover comment quotes this window to the
// previous owner, so a change to the TTL must not silently make that prose lie
// (which is the BLO-19124 defect this line exists to avoid repeating).
// Read lazily, NOT at module scope: `agent-permissions-routes.test.ts`
// factory-mocks `issue-recovery-actions.js`, and vitest's mock namespace throws
// on any export the factory omits. At module scope that throw kills the whole
// `recovery/service.ts` init and every module downstream of it (62 failures in
// a file that touches none of this).
const recoveryHandoffCommentGrantTtlHours = () => Math.round(RECOVERY_HANDOFF_COMMENT_GRANT_TTL_MS / (60 * 60 * 1000));
/**
 * Ceiling on the `unchanged_target` re-escalation suppressor (BLO-27676).
 *
 * The target-state gate is what lets this class terminate, but on its own it is
 * permanent: the leaf is quiet by construction -- that is the precondition of
 * the finding -- so an escalation closed `done` WITHOUT giving the leaf an
 * action path would never be re-reported. That is a silent hole in a liveness
 * detector, and closing a report without acting on the leaf is a routine path,
 * not an edge case. This bounds it: worst case the class re-reports weekly
 * instead of every ~75 min (a ~130x reduction) while still eventually speaking
 * about a genuinely abandoned row.
 *
 * Set to 0 to disable the target-state suppressor entirely and fall back to the
 * pre-BLO-27676 time-only behaviour.
 */
export const DEFAULT_LIVENESS_UNCHANGED_TARGET_SUPPRESSION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Skew allowance on the suppressor's sargable `updated_at` scan bound
 * (BLO-27676 review).
 *
 * `findSuppressingResolvedLivenessRecoveryIssue` orders and compares on
 * `coalesce(completed_at, cancelled_at, updated_at)` but must FILTER on bare
 * `updated_at`, because only the bare column is servable by
 * `issues_company_updated_idx` and the alternative is an unbounded scan of the
 * company's whole escalation history. Those two are not the same instant:
 * `services/issues.ts` stamps `updatedAt` when it builds the patch and
 * `completedAt` from a second clock read later in the same request, so
 * `completed_at` can lead `updated_at` by however long the intervening work
 * takes.
 *
 * It is the `completed_at` arm that needs the allowance. The `cancelled_at` arm
 * (BLO-29764) is written from the SAME clock read as `updated_at` on every
 * current cancel path, so it satisfies the superset property at zero skew --
 * see the inventory at the query itself. Sizing this constant is therefore a
 * question about `completed_at` only.
 *
 * Without slack, a row resolved within that gap of the horizon boundary is
 * filtered out, the suppressor returns null, and the escalation re-raises --
 * the exact loop this issue exists to close, just through a much narrower door.
 * One minute is several orders of magnitude above the observed intra-request
 * gap and several orders below the 60m floor of the horizon it widens, so it
 * closes the hole without meaningfully enlarging the scan.
 */
export const LIVENESS_SUPPRESSION_SCAN_SKEW_MS = 60 * 1000;

/**
 * Why a liveness finding produced no escalation row, as recorded in
 * `issue.harness_liveness_escalation_suppressed` (BLO-29761).
 *
 * `existing_open` is the open-row branch and the other two are the
 * resolved-history branch; keeping all three under one action means counting
 * suppressions for a period is a single filter, while telling "an open row owns
 * this" from "a closed row suppressed this" is a single GROUP BY.
 */
export type LivenessSuppressionReason = "existing_open" | "cooldown" | "unchanged_target";

/**
 * How long an open liveness recovery row may sit untouched before the sweep
 * treats it as abandoned and retires it (BLO-28957).
 *
 * This is the exit for the `sourceStillOpenSkipped` arm in
 * `retireObsoleteLivenessRecoveryIssues`. An open row suppresses liveness
 * findings for its source *and* its leaf (`openRecoveryIssues` ->
 * `hasExplicitWaitingPath`, which reads no blocker edges), and BLO-28618 made
 * the retire loop skip any row whose source is still open. Held
 * unconditionally that skip never ends: a row that is filed and never worked
 * hides its source forever, and hides it *silently*, because BLO-28618 also
 * (correctly) stopped forcing the source to `blocked` -- which is what used to
 * make the wedge visible in a blocked inbox.
 *
 * Deliberately much longer than the escalation staleness lookback (24h
 * default). The bound exists to catch rows nobody is going to work, not rows an
 * owner is merely slow to pick up, and it matches the ">7 days with no
 * activity" cohort the BLO-28618 census measured.
 *
 * Set to 0 to disable the bound and restore the pre-BLO-28957 unbounded skip.
 */
export const DEFAULT_LIVENESS_ABANDONED_RECOVERY_MS = 7 * 24 * 60 * 60 * 1000;
// BLO-65713: bounds what one unforced pass can create; later ticks drain the rest.
export const MAX_AUTOMATIC_LIVENESS_ESCALATIONS_PER_PASS = 5;

/**
 * Stable token on the comment left when a row is retired for abandonment
 * (BLO-28957). Grep/query on this rather than on the prose around it.
 */
export const ABANDONED_LIVENESS_RECOVERY_MARKER = "paperclip:liveness-recovery-abandoned";

type RecoveryActionBoundsConfig = {
  maxAttempts: number;
  timeoutMs: number;
};

/**
 * Read bounds when creating an action so deployments can tune newly-created
 * recovery work without changing actions that are already in flight.
 */
function recoveryActionBoundsConfig(): RecoveryActionBoundsConfig {
  const config = loadConfig();
  return {
    maxAttempts: config.recoveryActionMaxAttempts,
    timeoutMs: config.recoveryActionTimeoutMs,
  };
}

/** Bounds persisted on the first wake_owner escalation for an action. */
function recoveryActionBoundsAtCreation(now: Date): { maxAttempts: number; timeoutAt: Date } {
  const bounds = recoveryActionBoundsConfig();
  return {
    maxAttempts: bounds.maxAttempts,
    timeoutAt: new Date(now.getTime() + bounds.timeoutMs),
  };
}

// BLO-18995: how long an issue execution lock may be held by a run that has
// not yet been claimed (status still `queued`/`scheduled_retry`, startedAt
// null) before sweepStaleIssueLocks treats it as stale and clears it.
//
// Chosen well above any legitimate queue wait so this never races the
// dispatcher: a queued run is forced to the front of its agent's queue once it
// passes the 2h STARVATION_FULL_ESCALATION_MS floor in heartbeat.ts, so 6h
// leaves several hours of drain headroom past that escalation even for a
// heavily backlogged agent. Clearing the lock does not cancel or deprioritize
// the run — it only stops subsequent wakes for the issue from being parked
// behind a holder that may never start.
//
// BLO-21309: this is a bound on how long the *lock* is held, deliberately
// independent of how far out a `scheduled_retry` holder's `scheduledRetryAt` is.
// A `ccrotate_capacity` park takes its horizon from the provider's capacity
// reset and is routinely days away; letting that horizon set the lock lifetime
// took the issue out of service for the whole park, for its own assignee.
export const STALE_PRE_CLAIM_ISSUE_LOCK_MS = 6 * 60 * 60 * 1000;
// BLO-22060: sentinel return from the sweep transaction meaning "the lock moved
// between the pre-transaction scan and the FOR UPDATE revalidation, so this pass
// declined to clear it". Distinct from `null`, which means "revalidated and the
// lock is legitimately not stale". Only the former can starve the clear when a
// renewal keeps landing on the sweep's cadence, so only the former is counted
// and logged.
const LOCK_CHANGED_UNDER_SWEEP: unique symbol = Symbol("staleIssueLockSweep.lockChangedUnderSweep");
export const ISSUE_ASSIGNMENT_RECOVERY_PER_AGENT_SWEEP_LIMIT = 5;
const ASSIGNMENT_RECOVERY_CAPACITY_RESERVATION_STATUS = "assignment_recovery_capacity_reserved";
// Enqueue normally finishes in seconds; an hour-old reservation has lost its owning process.
const ASSIGNMENT_RECOVERY_CAPACITY_RESERVATION_TTL_MS = 60 * 60 * 1000;
// Keep in sync with heartbeat.ts requiresIssueExecutionRetryLock(). These
// retry kinds must retain issue.executionRunId through promotion: the promotion
// path gates on the lock under FOR UPDATE, and the pre-start staleness check
// cancels the run outright (`issue_execution_lock_changed`) if it changed. For
// these reasons alone, clearing the lock destroys the continuation instead of
// merely delaying it, so the sweeper leaves them held.
const SCHEDULED_RETRY_REASONS_REQUIRING_CONTINUOUS_ISSUE_LOCK = new Set([
  "max_turns_continuation",
  "capacity_blocked",
  "job_failed",
]);
// BLO-19941: the same backstop, for a holder wedged at `running`.
//
// `running` is neither missing nor terminal, so isCleanable() is false forever
// and — unlike the pre-claim case — executionLockedAt cannot be the basis: a
// healthy 4h run legitimately holds a 4h-old lock. Age must therefore be
// measured against the run's own most-recent *genuine* activity — the newest of
// lastUsefulActionAt / lastOutputAt / startedAt, NOT the first non-null of them
// (see latestRunActivityAt below). That is the same metric the dispatcher's slot
// gate uses (`nonStaleRunningRuns` in heartbeat.ts) and the reaper's own silence
// test (`externalLifecycleRecentRefTime` in heartbeat.ts); both of those took the
// first non-null rather than the max until BLO-20775 fixed them to match this.
// Deliberately NOT updatedAt:
// review/recovery churn bumps it every ~minute and would shield a dead run
// forever (BLO-8827, and the reaper's own note at heartbeat.ts:16444-16448).
//
// reapOrphanedRuns is the primary path and normally flips such a run terminal
// within minutes, but it is not a guarantee: several of its skips are
// clock-unbounded (a persistent duplicate-Job/identity mismatch recomputes
// identically every pass; the in-memory runningProcesses/activeRunExecutions
// skips last as long as the pod does; the hot-restart-adoption and detached-pid
// holds have no ceiling). This is the backstop for when it does not fire.
//
// 2h sits well clear of the reaper's own floors — 15m EXTERNAL_LIFECYCLE_STALE_MS
// and the 45m EXTERNAL_LIFECYCLE_HARD_STALE_MS that gates destructive kills — so
// the reaper always gets its full chance first and this only fires once it has
// demonstrably failed. Shorter than the 6h pre-claim bound on purpose: a
// `queued` holder may legitimately be waiting on capacity, whereas a `running`
// holder has already had its liveness independently evaluated every ~30s.
export const STALE_RUNNING_ISSUE_LOCK_MS = 2 * 60 * 60 * 1000;

// PEN-3739: how long a `deferred_issue_execution` wake must have sat against an
// issue holding NO execution lock before the lockless drain will act on it.
//
// This is a quiet-period, not a staleness bound. The deferral gate reads
// `issues.execution_run_id` alone, so the drain's candidate set is by
// construction "wakes nothing is currently holding" — which is also the exact
// shape a wake has for the few seconds between a finalizer clearing the lock
// and its own promotion loop draining the backlog. Acting inside that window
// would race the steady-state path for no gain. Ten minutes is far past any
// finalizer and still three orders of magnitude under the 89.8h strand this
// exists for, so the bound costs nothing it is meant to catch.
//
// It also absorbs the transient suppressions — an agent cooldown, a capacity
// deferral — that would otherwise make `enqueueWakeup` decline a wake the drain
// had every reason to re-queue.
export const LOCKLESS_DEFERRED_WAKE_MIN_AGE_MS = 10 * 60 * 1000;

// Per-pass cap. The drain runs on the stale-lock sweep's ~30s cadence, and each
// attempt that `enqueueWakeup` declines leaves the row in place to be retried on
// the next pass (see the drain's "leave" arm for why declining is never treated
// as permission to cancel). A cap bounds what that retry can cost while a
// genuinely stuck cohort exists, and the expected steady-state count is zero.
//
// That last clause is an expectation, not an invariant, and the scan is
// oldest-first — so a cohort that can never drain (an indefinitely paused
// assignee is the realistic one) sits at the head of the queue and holds its
// slots against every newer stranded wake. The drain reports `skippedWakeIds`
// precisely so that case is legible: saturation and "nothing to drain" both
// read zero promotions and zero cancellations, and only the skip count
// separates them. Excluding non-invokable assignees in the candidate SQL would
// cost less per pass but would re-derive `evaluateAgentInvokability` — which
// also walks `reportsTo` — in a second place, so it is deliberately not done.
export const LOCKLESS_DEFERRED_WAKE_DRAIN_BATCH = 25;

// The activity columns are independent stamps, not a priority chain: a run can
// emit output without recording a useful action, so lastUsefulActionAt may be
// hours older than lastOutputAt on a perfectly live run. Selecting the *newest*
// valid timestamp is therefore the only safe reading — a `??` chain returns the
// first non-null, which lets a stale lastUsefulActionAt mask recent output and
// classify a live run as silent. Mirrors silenceStartedAtForRun() below, and
// matches nonLiveExecutionHoldSince()'s latestDate() in productivity-review.ts.
// NaN dates are dropped rather than propagated, so one bad row cannot poison
// the comparison into never tripping.
function latestRunActivityAt(...values: Array<Date | string | null | undefined>) {
  const times = values
    .map((value) => (value == null ? null : value instanceof Date ? value : new Date(value)))
    .filter((value): value is Date => value !== null && !Number.isNaN(value.getTime()))
    .map((value) => value.getTime());
  return times.length > 0 ? new Date(Math.max(...times)) : null;
}
const ACTIVE_RUN_OUTPUT_EVIDENCE_TAIL_BYTES = 8 * 1024;
// PEN-2106: `run.logBytes` is only written back when the log is FINALIZED, so it
// is null/0 for the entire population this detector fires on (a still-`running`
// row). It therefore cannot be a precondition for reading — only a seek hint.
// When the hint is absent or stale-low we walk forward from it in chunks and
// keep the trailing window, bounded so a pathologically large log cannot turn a
// detector sweep into a multi-MB read.
const ACTIVE_RUN_OUTPUT_EVIDENCE_SCAN_CHUNK_BYTES = 256 * 1024;
const ACTIVE_RUN_OUTPUT_EVIDENCE_MAX_SCAN_BYTES = 4 * 1024 * 1024;
// PEN-2106: only these adapters have a pod/Job behind a run row. On a
// sessioned-local adapter (claude_local, codex_local, …) there is no external
// lifecycle, so BLO-4467's "the pod is gone, reap it to free the concurrency
// lock" story is false in every clause — see staleRunOrphanedRowRemedy.
const RECOVERY_EXTERNAL_LIFECYCLE_ADAPTER_TYPES = new Set<string>(EXTERNAL_LIFECYCLE_ADAPTER_TYPES);
// BLO-7113: re-fire suppression for `stale_active_run_evaluation` wrappers.
// When the underlying `runs.status='running'` row is the canonical
// BLO-4467-family wedge (pod already reaped), the detector keeps re-firing
// every ~10-15 min on the SAME run. Each wrapper costs a CTO heartbeat slot
// to triage and close as a false-positive — three closures inside 23 min for
// one wedge was the trigger. If the most recent wrapper for the same run was
// closed (done/cancelled) within this window, suppress a fresh wrapper and
// instead record a running tally on the closed one. 1h: long enough to absorb
// the re-fire burst that follows a manual close, short enough that a run still
// stuck after an hour earns a genuinely fresh surface.
export const STALE_ACTIVE_RUN_EVALUATION_REFIRE_COOLDOWN_MS = 60 * 60 * 1000;
// After this many suppressed re-fires inside the escalation window, stop
// suppressing silently and reopen the latest wrapper to `in_progress` (pinging
// its owner / CTO) rather than opening wrapper #N+1.
export const STALE_ACTIVE_RUN_EVALUATION_ESCALATION_WINDOW_MS = 6 * 60 * 60 * 1000;
export const STALE_ACTIVE_RUN_EVALUATION_ESCALATION_THRESHOLD = 3;
// PEN-2432: the window above is a LOOKBACK BOUND, not a required span, so a raw
// count satisfies "N fires in 6h" even when all N landed inside a few seconds.
// Observed on PEN-2392: four fires at 03:43:56 / 03:44:04 / 03:44:07 / 03:44:51
// — all four inside 55s, starting 1m38s after the wrapper was closed. The
// escalation text then asserts the run is "NOT draining on its own", which is a
// PERSISTENCE claim, and a count without spacing cannot evidence persistence.
// So also require the fires to span real wall-clock time. 20 min is above one
// detector re-fire period (~10-15 min), so a burst inside a single sweep — or a
// rapid retry storm right after a manual close — can never satisfy it, while
// fires at the detector's natural cadence clear it with margin. This is a floor
// on the evidence, not a proof of persistence: falling short only defers to the
// normal suppression path (record the tally), so the escalation still happens
// once the condition genuinely persists.
//
// The load-bearing constraint is the CEILING, not the floor: this path only runs
// while the closed wrapper is still inside REFIRE_COOLDOWN_MS (1h), because past
// that a fresh wrapper opens instead of tallying. So the span a re-fire sequence
// can ever accumulate is bounded by that hour, and a minimum at or above it
// would make escalation unreachable rather than merely stricter. Keep this well
// under the cooldown: at 20 min, fires on the natural ~10-15 min cadence reach
// the threshold around closedAt+30..45m and still clear it with room to spare.
export const STALE_ACTIVE_RUN_EVALUATION_ESCALATION_MIN_SPAN_MS = 20 * 60 * 1000;
// Stable body prefix on the suppression tally comment. Used both as the
// human-facing marker and as the counting key for the escalation threshold
// (issue_comments.metadata is a strict schema with no room for a custom tag,
// so we count by this prefix on system-authored comments within the window).
export const STALE_ACTIVE_RUN_EVALUATION_REFIRE_COMMENT_MARKER = "[detector] +1 fire";
// BLO-29601: prefix on the comment left when a liveness escalation is closed because its
// originating invariant stopped holding. Exported so tests and any future
// "why did this close?" audit can select these without parsing prose.
export const STALE_LIVENESS_ESCALATION_AUTO_RESOLVE_MARKER = "[liveness] auto-resolved:";
const STRANDED_ISSUE_RECOVERY_ORIGIN_KIND = RECOVERY_ORIGIN_KINDS.strandedIssueRecovery;
const STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND = RECOVERY_ORIGIN_KINDS.staleActiveRunEvaluation;
const DEFERRED_WAKE_CONTEXT_KEY = "_paperclipWakeContext";
/**
 * PEN-2400 (Ally non-blocking 2, from the PR #1195 review): the wake reasons that
 * resume a run parked on an external wait.
 *
 * This used to be declared twice — a hardcoded literal here and a
 * `GITHUB_STATE_CHANGE_WAKE_REASONS`-derived set in `heartbeat.ts`. They were
 * identical, but nothing held them so: a resume signal added to one and not the
 * other wakes one path while the other suppresses it, which surfaces as a run
 * stalled on an external wait with no attributable cause.
 *
 * `heartbeat.ts` imports `recovery/service.js` and recovery cannot import back,
 * so this leaf module owns both sets — the same hoist BLO-30087 used for the
 * agent-pod staleness bounds. `external-wait-resume-wake-reasons.test.ts` asserts
 * the two modules resolve the *same object*, so re-introducing a local literal in
 * `heartbeat.ts` fails rather than silently re-opening the drift.
 */
export const GITHUB_STATE_CHANGE_WAKE_REASONS: ReadonlySet<string> = new Set([
  "github_check_completed",
  "github_check_suite_completed",
  "github_workflow_completed",
]);
export const EXTERNAL_WAIT_RESUME_WAKE_REASONS: ReadonlySet<string> = new Set([
  ...GITHUB_STATE_CHANGE_WAKE_REASONS,
  "github_pr_closed",
  "github_pr_converted_to_draft",
  "github_pr_review_submitted",
  "github_pr_synchronized",
  "issue_monitor_due",
]);
const EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON = "execution_review_participant_recovery";
const RESOLVED_DEPENDENCY_WAKE_BACKSTOP_CANDIDATE_LIMIT = 500;
const STRANDED_RECOVERY_WAKE_BACKSTOP_CANDIDATE_LIMIT = 500;

export type BackstopSweepCompletionPath = "page_drained" | "cursor_wrap";

/**
 * Serializes overlapping invocations of a sweep that carries a mutable cursor across an
 * `await` (BLO-29763).
 *
 * Each backstop cursor is a single closure variable read before the candidate query and
 * written after it. Two overlapping invocations -- the periodic driver overlapping itself
 * when a tick runs long, or an on-demand sweep from `routes/instance-settings.ts` landing
 * mid-tick -- would both read the same cursor value, rescan the same page, and advance the
 * cursor only one page, leaving the next page unvisited for that cycle. That defers rather
 * than starves (the next wrap re-covers it) but it makes sweep coverage non-deterministic
 * and is indistinguishable from a logging gap in the logs.
 *
 * A promise tail makes concurrent entry a queued no-op instead of a racer: call N+1 starts
 * only after call N has settled, so the read-modify-write is never interleaved. Rejections
 * are swallowed on the tail only -- the caller still receives them -- so one failing sweep
 * cannot wedge every later invocation.
 */
export function serializeSweepInvocations<Args extends unknown[], Result>(
  impl: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  let tail: Promise<void> = Promise.resolve();
  return (...args: Args) => {
    const run = tail.then(() => impl(...args));
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/**
 * The action-scoped recovery sweeps, in the order `reconcileIssueGraphLiveness` runs them.
 * Also the label a sweep is reported under when it fails.
 */
export const ACTION_SCOPED_SWEEP_NAMES = [
  "resolved_dependency_wake_backstop",
  "restored_execution_recovery_actions",
  "stranded_recovery_wake_backstop",
  "expired_recovery_wake_horizons",
] as const;

export type ActionScopedSweepName = (typeof ACTION_SCOPED_SWEEP_NAMES)[number];

export interface ActionScopedSweepOutcome<Dependency, Restored, Stranded, Expired> {
  /** `null` when that sweep threw; its roll-up fields then keep their initialized zeros. */
  resolvedDependencyWakeBackstop: Dependency | null;
  restoredExecutionRecoveryActions: Restored | null;
  strandedRecoveryWakeBackstop: Stranded | null;
  expiredRecoveryWakeHorizons: Expired | null;
  failedSweeps: ActionScopedSweepName[];
}

/**
 * Runs the action-scoped recovery sweeps so that one sweep's failure cannot skip the others
 * on the same tick (PEN-4094).
 *
 * These sweeps were awaited in a bare sequence, so the first to throw abandoned every sweep
 * after it. That inverts the point of a backstop twice over: each of these *is* a backstop,
 * and the one that runs first is whichever was added most recently -- so the newest and
 * least-proven sweep held the power to silence the oldest and most load-bearing ones.
 *
 * All of them are isolated symmetrically rather than special-casing whichever is newest,
 * because the argument applies to every pair and a sweep added later should inherit the
 * isolation instead of having to remember to ask for it. PEN-3976's restored-execution
 * discharge is the first sweep to arrive after that rule existed, and it needed no local
 * guard of its own: it is registered here and inherits the isolation, which is what the
 * rule was for.
 *
 * A failing sweep yields `null`, which leaves its roll-up counters at the zeros the result
 * was initialized with. Zero is already this result's "nothing to do" reading, so the
 * failure would otherwise be indistinguishable from a quiet tick -- hence `failedSweeps`,
 * which names what did not run, alongside the log line. Callers that must not continue past
 * a failed sweep should read `failedSweeps` rather than relying on a throw.
 *
 * The sweeps stay sequential. They contend on the same recovery rows and carry the backstop
 * cursors that `serializeSweepInvocations` exists to protect, so isolating them must not be
 * taken as licence to run them concurrently.
 */
export async function runActionScopedRecoverySweeps<Dependency, Restored, Stranded, Expired>(sweeps: {
  resolvedDependencyWakeBackstop: () => Promise<Dependency>;
  restoredExecutionRecoveryActions: () => Promise<Restored>;
  strandedRecoveryWakeBackstop: () => Promise<Stranded>;
  expiredRecoveryWakeHorizons: () => Promise<Expired>;
}): Promise<ActionScopedSweepOutcome<Dependency, Restored, Stranded, Expired>> {
  const failedSweeps: ActionScopedSweepName[] = [];

  const isolate = async <T>(
    sweep: ActionScopedSweepName,
    impl: () => Promise<T>,
  ): Promise<T | null> => {
    try {
      return await impl();
    } catch (err) {
      failedSweeps.push(sweep);
      logger.error(
        { err, sweep },
        "action-scoped recovery sweep failed; continuing with its sibling sweeps",
      );
      return null;
    }
  };

  const resolvedDependencyWakeBackstop = await isolate(
    "resolved_dependency_wake_backstop",
    sweeps.resolvedDependencyWakeBackstop,
  );
  const restoredExecutionRecoveryActions = await isolate(
    "restored_execution_recovery_actions",
    sweeps.restoredExecutionRecoveryActions,
  );
  const strandedRecoveryWakeBackstop = await isolate(
    "stranded_recovery_wake_backstop",
    sweeps.strandedRecoveryWakeBackstop,
  );
  const expiredRecoveryWakeHorizons = await isolate(
    "expired_recovery_wake_horizons",
    sweeps.expiredRecoveryWakeHorizons,
  );

  return {
    resolvedDependencyWakeBackstop,
    restoredExecutionRecoveryActions,
    strandedRecoveryWakeBackstop,
    expiredRecoveryWakeHorizons,
    failedSweeps,
  };
}

export function backstopSweepCompletionPath(input: {
  useCursor: boolean;
  cursorBeforeQuery: string | null;
  cursorWasReset: boolean;
  candidateLimitSkipped: number;
}): BackstopSweepCompletionPath | null {
  if (!input.useCursor || !input.cursorBeforeQuery || input.candidateLimitSkipped > 0) return null;
  return input.cursorWasReset ? "cursor_wrap" : "page_drained";
}

// A persisted claim gives a process that dies after the review-stage transaction commits a
// bounded retry lease. It deliberately does not spend another recovery-action attempt: that
// attempt was already reserved by the escalation which failed to dispatch its wake.
const STRANDED_RECOVERY_WAKE_BACKSTOP_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * Bounds for the ownership-only hand-back drain (BLO-19123).
 *
 * The budget is the load-bearing one: a source issue may be auto-returned at most twice
 * across all time. A dependency-blocked row that keeps re-stranding is not a routing problem
 * the drain can fix by handing it back a third time — it is a signal that something about
 * that issue needs a human, so the drain reports it as residual instead of oscillating.
 */
const STRANDED_RECOVERY_MAX_HAND_BACKS_PER_ISSUE = 2;
const STRANDED_RECOVERY_HAND_BACK_COOLDOWN_MS = 6 * 60 * 60 * 1000;
/**
 * How recently the return owner must have completed real work. Wider than the cooldown on
 * purpose: an IC parked behind a provider-capacity wait can be legitimately quiet for hours
 * and is still the right owner.
 */
const STRANDED_RECOVERY_HAND_BACK_RUN_EVIDENCE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const STRANDED_RECOVERY_HAND_BACK_CANDIDATE_LIMIT = 500;

/**
 * Batch size for the deferred-candidate enumeration (BLO-19123, #1549 review).
 *
 * This is a page size, NOT an inventory bound: the enumeration loops until the deferred set
 * is exhausted, so every deferred row is named regardless of how many there are. An earlier
 * revision capped the enumeration instead, which just moved the unnamed-rows problem to a
 * higher threshold — an inventory that is complete "up to N" is not the individually
 * actionable repair list the acceptance criterion asks for.
 *
 * Exhaustive enumeration is affordable because the population is bounded by construction and
 * measured: the filter is `blocked` + active `stranded_assigned_issue` action + non-null
 * `returnOwnerAgentId` differing from the assignee, so its ceiling is the company's blocked
 * issue count — 811 across every agent on 2026-08-30, against ~360 rows actually mis-owned.
 * Each row costs three columns. Bounding the *processing* loop at
 * `STRANDED_RECOVERY_HAND_BACK_CANDIDATE_LIMIT` still matters, because working a candidate
 * costs several queries and a transaction; naming one does not.
 */
const STRANDED_RECOVERY_HAND_BACK_RESIDUAL_PAGE_SIZE = 1000;

/**
 * How many residual rows a single log line carries. The residual is bounded only by the
 * candidate population, so a whole-set log line could bury everything around it. The sample
 * plus `residualByReason` (which is always complete, being a count over every residual row)
 * answers "what was skipped and why" at a glance.
 *
 * The log line is a convenience view, NOT the inventory. The authoritative per-row record is
 * `issue_recovery_actions.hand_back_residual_reason`, written by the pass itself, which is
 * durable, queryable and JOINable against the issue — see the column's doc comment for the
 * operator query. `residualTruncated` marks the sample as partial so nobody mistakes it for
 * the whole set.
 */
const STRANDED_RECOVERY_HAND_BACK_RESIDUAL_LOG_SAMPLE = 50;

export type StrandedRecoveryHandBackResidualRow = {
  issueId: string;
  identifier: string | null;
  returnOwnerAgentId: string | null;
  reason: string;
  detail?: string;
};

/**
 * Decides what a hand-back pass should report, and is exported so the decision is testable
 * without standing up the scheduler (nothing imports `src/index.ts` under test).
 *
 * A pass that skips every candidate is the case this exists for. It is not a quiet pass — it
 * is the pass whose residual an operator most needs, because every row it examined stayed
 * mis-owned and the reasons are the repair list. Reporting only when `handedBack > 0` left
 * that inventory unrecoverable, which is the defect this closes.
 *
 * Returns `null` only when the pass had nothing to say at all (no candidates, no residual),
 * so an idle fleet does not log on every scheduler tick.
 */
export function summarizeStrandedRecoveryHandBackPass(
  result: {
    handedBack: number;
    failed: number;
    residual: readonly StrandedRecoveryHandBackResidualRow[];
  } & Record<string, unknown>,
  opts?: { residualSampleLimit?: number },
): { level: "info" | "warn"; message: string; payload: Record<string, unknown> } | null {
  const { residual, ...counters } = result;
  const residualCount = residual.length;
  if (result.handedBack === 0 && result.failed === 0 && residualCount === 0) return null;

  const sampleLimit = Math.max(0, Math.floor(opts?.residualSampleLimit ?? STRANDED_RECOVERY_HAND_BACK_RESIDUAL_LOG_SAMPLE));
  const residualByReason: Record<string, number> = {};
  for (const row of residual) {
    residualByReason[row.reason] = (residualByReason[row.reason] ?? 0) + 1;
  }

  return {
    // A pass that returned nothing while holding residual is not an error — a fleet whose
    // candidates are all legitimately on the live path skips all of them — but it is the
    // line an operator goes looking for, so it must not be buried at info alongside the
    // successful passes.
    level: result.failed > 0 || (result.handedBack === 0 && residualCount > 0) ? "warn" : "info",
    message:
      result.handedBack > 0
        ? "stranded-recovery hand-back pass returned ownership to original owners"
        // True unconditionally: candidates the pass deferred past its processing limit are
        // enumerated exhaustively, so `residual` names every candidate it did not hand back.
        : "stranded-recovery hand-back pass returned nothing; every candidate is enumerated in residual",
    payload: {
      ...counters,
      residualCount,
      residualByReason,
      residual: sampleLimit > 0 ? residual.slice(0, sampleLimit) : [],
      // Bounds the LOG LINE only. `residualCount` and `residualByReason` remain complete, and
      // the durable per-row inventory lives on the recovery actions themselves.
      residualTruncated: residualCount > sampleLimit,
    },
  };
}

/**
 * Signals that the issue-side ownership write lost a race after the action was already
 * resolved in the same transaction, so the whole hand-back must roll back together.
 */
class HandBackOwnershipRaceLost extends Error {
  constructor() {
    super("hand-back ownership race lost");
    this.name = "HandBackOwnershipRaceLost";
  }
}

/**
 * `targetDate` is a calendar date, not an instant, so a deadline of "today" is still live.
 * Only a strictly earlier day counts as expired.
 */
function isValidityWindowExpired(targetDate: string | Date, now: Date): boolean {
  const raw = targetDate instanceof Date ? targetDate.toISOString().slice(0, 10) : String(targetDate).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  return raw < now.toISOString().slice(0, 10);
}

/**
 * Issue statuses whose active recovery actions `reconcileStrandedAssignedIssues` can select.
 * These are the dispatchable ones: the repair is to re-drive the owner.
 */
export const STRANDED_ASSIGNED_ISSUE_STATUSES = [
  "todo",
  "in_progress",
  "in_review",
] as const satisfies readonly IssueStatus[];

/**
 * Issue statuses whose active recovery actions `reconcileStrandedRecoveryWakeBackstop` can
 * select. `blocked` is woken; `backlog` is folded (see the sweep's doc comment, BLO-25907).
 */
export const STRANDED_RECOVERY_WAKE_BACKSTOP_ISSUE_STATUSES = [
  "blocked",
  "backlog",
] as const satisfies readonly IssueStatus[];

/**
 * Statuses the backstop resolves rather than wakes. Kept separate from the candidate list so
 * the coverage-union invariant can distinguish "selected and woken" from "selected and folded"
 * — both count as covered, but only the former may enqueue a wake.
 */
export const STRANDED_RECOVERY_WAKE_BACKSTOP_FOLD_ONLY_STATUSES = [
  "backlog",
] as const satisfies readonly IssueStatus[];

/**
 * Every non-terminal issue status must be selectable by at least one recovery sweep, or an
 * active recovery action on it is a zombie no reconciler can service (BLO-25907, BLO-16074
 * gap 3). `issue-recovery-actions.test.ts` asserts this union covers
 * `ISSUE_STATUSES` minus the terminal ones, so adding a status without routing it to a sweep
 * fails the suite instead of silently reopening the hole.
 */
export const RECOVERY_SWEEP_COVERED_ISSUE_STATUSES = [
  ...STRANDED_ASSIGNED_ISSUE_STATUSES,
  ...STRANDED_RECOVERY_WAKE_BACKSTOP_ISSUE_STATUSES,
] as const satisfies readonly IssueStatus[];
const SESSIONED_LOCAL_ADAPTERS = new Set([
  "claude_local",
  "codex_local",
  "cursor",
  "gemini_local",
  "hermes_local",
  "opencode_local",
  "pi_local",
]);

// GGU-809: when a stranded `in_progress` issue would otherwise hit the
// `isRepeatedProductiveContinuationRecovery` escalation path, exempt the
// escalation if the assignee posted a comment or attachment within this window.
// Batch workflows (e.g. Image Spec multi-frame generation) make real progress
// every heartbeat and would otherwise trigger a recovery issue after just two
// productive heartbeats. Floor the override at 60s to keep the exemption from
// being effectively disabled by misconfiguration.
export const STRANDED_RECENT_PROGRESS_EXEMPTION_MS = Math.max(
  60_000,
  Number(process.env.STRANDED_RECENT_PROGRESS_EXEMPTION_MS) || 30 * 60 * 1000,
);

/**
 * BLO-18996: hard ceiling on how many times one source-scoped recovery action may wake
 * an owner before the sweep stops re-firing it.
 *
 * Retained as a compatibility export for callers that still inspect the legacy
 * environment setting. Newly-created actions use `recoveryActionBoundsConfig`
 * and `RECOVERY_ACTION_MAX_ATTEMPTS` instead.
 *
 * Every wake this action mints is discretionary — nothing downstream verifies that the
 * owner it names can actually discharge it. When the owner cannot (the reported case: a
 * `stranded_assigned_issue` action named an owner who was then 403'd by `issue:comment`
 * on the very issue it woke them about), the action never resolves, `attemptCount` grows
 * without bound, and each sweep pays for another wake that cannot possibly make
 * progress. Bounding the wakes converts a silent infinite loop into a visible terminal
 * state: the action stays open with `attemptCount > maxAttempts`, which is directly
 * queryable, and the source issue carries a one-time system comment saying so.
 *
 * Deliberately generous — this is a runaway backstop, not a retry policy. Legitimate
 * recovery converges in one or two attempts, and a discharge resolves the action so the
 * next escalation starts a fresh one at attempt 1.
 */
export const STRANDED_RECOVERY_MAX_OWNER_WAKE_ATTEMPTS = Math.max(
  2,
  Number(process.env.STRANDED_RECOVERY_MAX_OWNER_WAKE_ATTEMPTS) || 5,
);

/**
 * BLO-18996: outer horizon on the same loop, in wall-clock time rather than attempts.
 * Newly-created actions use `recoveryActionBoundsConfig` and
 * `RECOVERY_ACTION_TIMEOUT_MS`; this static value remains for compatibility.
 *
 * `attemptCount` is a per-OWNER budget — it restarts when the action changes hands, which is
 * what makes a genuinely reassigned owner reachable again. But owner identity is not stable
 * across sweeps: escalation reassigns the source issue to the recovery owner, and
 * `resolveStrandedIssueRecoveryOwnerAgentId` then routes from the new assignee's `reportsTo`.
 * In an org deeper than two levels that ping-pongs (CTO -> CEO -> CTO -> ...), because the
 * CEO has no `reportsTo` and the role fallback orders `cto` first. Every sweep is then an
 * owner change, the per-owner counter never leaves 1, and the attempt budget alone bounds
 * nothing — measured at 30 wakes over 30 sweeps against a budget of 5.
 *
 * So the attempt budget cannot be the only bound. This horizon is anchored to the action's
 * own creation instant, which no sweep rewrites, and therefore holds no matter how ownership
 * churns. Past it the sweep stops waking anyone for the action and says so once on the
 * source issue, exactly as attempt exhaustion does.
 */
export const STRANDED_RECOVERY_OWNER_WAKE_HORIZON_MS = Math.max(
  60_000,
  Number(process.env.STRANDED_RECOVERY_OWNER_WAKE_HORIZON_MS) || 6 * 60 * 60 * 1000,
);

/**
 * Escape a literal for use inside a `LIKE` pattern. Mirrors the helper in
 * `services/issues.ts` (module-private there); the call sites below pair it with an
 * explicit `ESCAPE '\'` clause, which is the same idiom that file uses.
 */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/**
 * True once this action has spent its wake budget. Only actions that actually carry a
 * budget are bounded: `maxAttempts` is left null for the causes that never wake an owner
 * (OWNERLESS provider-quota monitor waits, manual-repair holds), so neither their
 * long-lived `attemptCount` nor their age trips this. Provider-quota WITH a manager-ladder
 * owner is not in that set — it wakes that owner, so it is bounded like any other
 * escalation.
 *
 * Two independent bounds, either of which is terminal:
 *   - the per-owner attempt budget, which restarts on reassignment; and
 *   - `timeoutAt`, the creation-anchored horizon that owner churn cannot reset.
 * `maxAttempts !== null` gates both, so "does this action wake anyone at all" stays a single
 * decision made once at escalation time.
 */
export function strandedRecoveryWakeAttemptsExhausted(
  action: { attemptCount: number; maxAttempts: number | null; timeoutAt?: Date | string | null },
  now: Date = new Date(),
  attemptAlreadyReserved = true,
) {
  if (action.maxAttempts === null) return false;
  // Most callers check after reserving the next attempt. The backstop reads a
  // persisted row without reserving, so an exact budget is exhausted there.
  if (attemptAlreadyReserved ? action.attemptCount > action.maxAttempts : action.attemptCount >= action.maxAttempts) {
    return true;
  }
  if (!action.timeoutAt) return false;
  const horizon = action.timeoutAt instanceof Date ? action.timeoutAt : new Date(action.timeoutAt);
  return Number.isFinite(horizon.getTime()) && horizon.getTime() <= now.getTime();
}

type RecoveryWakeupOptions = {
  source?: "timer" | "assignment" | "on_demand" | "automation";
  triggerDetail?: "manual" | "ping" | "callback" | "system";
  reason?: string | null;
  payload?: Record<string, unknown> | null;
  idempotencyKey?: string | null;
  requestedByActorType?: "user" | "agent" | "system";
  requestedByActorId?: string | null;
  contextSnapshot?: Record<string, unknown>;
  retryOfRunId?: string | null;
  scheduledRetryAttempt?: number;
  expectedLockOwnerState?: IssueLockOwnerState | null;
};

type RecoveryWakeup = (
  agentId: string,
  opts?: RecoveryWakeupOptions,
) => Promise<typeof heartbeatRuns.$inferSelect | null>;

type ResolvedDependencyWakeBackstopSource =
  | "issue_graph_liveness.backstop"
  | "workspace.finalize";

type ResolvedDependencyWakeBackstopOptions = {
  runId?: string | null;
  companyId?: string | null;
  blockerIssueId?: string | null;
  source?: ResolvedDependencyWakeBackstopSource;
  /**
   * Page size for the rotating sweep. Injectable for the same reason the hand-back drain's is:
   * the production limit is a parameter, not a branch, so `limit: 2` against 5 candidates drives
   * the identical over-limit rotation that seeding 501 rows would, in milliseconds instead of
   * minutes.
   */
  limit?: number;
};

type LatestIssueRun = Pick<
  typeof heartbeatRuns.$inferSelect,
  | "id"
  | "agentId"
  | "status"
  | "error"
  | "errorCode"
  | "contextSnapshot"
  | "livenessState"
  | "resultJson"
  | "usageJson"
  // BLO-32679: read with `usageJson` by `isInfraFailureRun` to tell a run that
  // never reached a model call from one that was interrupted mid-turn. Null
  // usage alone is unknown, not zero, so omitting this column would silently
  // widen the never-executed arm to every failed run with missing telemetry.
  | "logBytes"
  | "sessionIdBefore"
  | "scheduledRetryAttempt"
  // BLO-32566: read by the stranded-lane wake sites to escalate off `status_only`
  // after a refused document write. A hand-enumerated projection that omits this
  // disables that escalation in production while every unit test still passes,
  // because the tests construct the row literal rather than selecting it — which
  // is why all four producers below now share `LATEST_ISSUE_RUN_COLUMNS`.
  | "statusOnlyDocumentWriteRefusedAt"
  | "createdAt"
  | "finishedAt"
> | null;
type SuccessfulLatestIssueRun = NonNullable<LatestIssueRun> & { status: "succeeded" };

type StrandedRecoveryCause =
  | "stranded_assigned_issue"
  | "process_lost"
  | "provider_quota"
  | "codex_output_inactivity_monitor"
  | "workspace_validation_failed"
  | "configuration_incomplete"
  | "execution_review_participant_recovery"
  | typeof SUCCESSFUL_RUN_MISSING_STATE_REASON;

type StrandedPreviousStatus = "todo" | "in_progress" | "in_review";

type SuccessfulRunHandoffRecoveryEvidence = {
  sourceRunId: string | null;
  correctiveRunId: string;
  missingDisposition: string;
  handoffAttempt: number;
  maxHandoffAttempts: number;
};

function readRecoveryRunErrorFamily(latestRun: LatestIssueRun) {
  const result = parseObject(latestRun?.resultJson);
  return readNonEmptyString(result.errorFamily);
}

function isProviderQuotaRecovery(latestRun: LatestIssueRun) {
  if (latestRun?.errorCode === "provider_quota" || latestRun?.errorCode === "provider_quota_exhausted") return true;
  if (readRecoveryRunErrorFamily(latestRun) === "provider_quota") return true;
  if (latestRun?.errorCode !== "adapter_failed") return false;
  return /(?:usage|rate|quota) limit|quota (?:exceeded|reset)|try again after/i.test(latestRun.error ?? "");
}

/**
 * BLO-31351: git transport failures from the workspace bootstrap, before the
 * agent has run anything.
 *
 * These phrases are emitted by git's pack negotiation, not by a repository the
 * agent could have damaged: `upload-pack`/`fetch-pack`/`index-pack` failing,
 * `early EOF`, or the notorious "possible repository corruption on the remote
 * side" -- which is a lie. It names `pack-objects` exiting non-zero, and the
 * commonest cause in this estate is a source that is a partial clone missing
 * objects it is being asked to pack (BLO-31338). `git fsck` on such a source is
 * clean.
 *
 * The point of classifying them is the attempt budget. Retrying the same agent
 * against the same source cannot change a transport fault of this shape, so the
 * default path spends attempts on guaranteed-identical failures -- two agents
 * went down this way, each burning toward five. Routing them to
 * `workspace_validation_failed` reuses the one recovery cause that neither wakes
 * an owner nor spends a wake attempt, and whose operator guidance already says
 * to repair the checkout.
 *
 * Deliberately anchored on transport-layer phrases rather than on any word
 * containing "git": an agent's own failed `git` command is reported in its tool
 * output, not as the run's terminal `error`, so widening this to ordinary git
 * errors would buy false positives without buying coverage.
 *
 * It is also deliberately anchored on the STRUCTURAL phrases only. `early EOF`,
 * `the remote end hung up unexpectedly` and `could not read from remote
 * repository` are the canonical symptoms of a network blip, a server-side pack
 * timeout or a large-repo stall — faults that usually succeed on the next
 * attempt. Matching them here would rewrite `adapter_failed` (a member of
 * `TRANSIENT_INFRA_CONTINUATION_ERROR_CODES`, so bounded re-dispatches today)
 * into a cause with `maxAttempts: null` and no scheduled wake, so a DNS hiccup
 * during bootstrap would need a human. The justification above — that the same
 * agent against the same source cannot produce a different result — is true of
 * an unservable source and false of a transient one, so only the phrases that
 * can ONLY come from a structurally broken pack negotiation belong here. The
 * real incident text carries three of them, so nothing is lost by excluding the
 * network-shaped ones.
 */
const WORKSPACE_GIT_TRANSPORT_FAILURE_RE =
  /(?:git upload-pack|upload-pack:|fetch-pack:|index-pack failed|invalid index-pack output|possible repository corruption)/i;

/**
 * True when this run died on a git transport fault before doing any model work.
 * Shared by the audit predicate below and the recovery classifier so the two
 * cannot drift into disagreeing about the same run.
 */
export function isWorkspaceGitTransportStrandedFailure(latestRun: LatestIssueRun): boolean {
  if (!latestRun) return false;
  if (latestRun.errorCode !== "adapter_failed") return false;
  if (Object.keys(parseObject(latestRun.usageJson)).length > 0) return false;
  return WORKSPACE_GIT_TRANSPORT_FAILURE_RE.test(
    [latestRun.errorCode ?? "", latestRun.error ?? ""].join("\n"),
  );
}

// BLO-20933: a run that dies because its POD vanished (eviction, preemption, node
// drain, or the Job being deleted out from under it) is an infrastructure event, not
// an agent/adapter failure — the run never got a chance to succeed or fail on its own
// merits. `paperclip-adapter-claude-k8s` cannot always tell a vanished pod apart from a
// genuine crash at exit time, so a truncated stream surfaces as the same `claude_truncated`
// code either way; the distinguishing signal is the pod-removal wording
// `describeTruncationCause` attaches to the error text when the pod is confirmed missing.
// `k8s_job_deleted_externally` is unambiguous by code alone. Exported so the routing
// decision this feeds is auditable/testable independent of the cause plumbing below.
//
// `paperclip-adapter-claude-k8s`'s `execute.ts` emits exactly one fixed string for a
// confirmed-missing pod: "pod is gone — Job pod was removed (eviction, preemption, or
// external delete) before exit could be read". The eviction/preemption/external-delete
// wording only ever appears inside that same sentence, so matching on it independently
// added no true-positive coverage — it only widened the surface for an unrelated
// `claude_truncated` message that happens to mention "eviction" to false-collide. The
// two adapter markers below are the actual signal.
export function isInfraClassStrandedFailure(latestRun: LatestIssueRun): boolean {
  if (!latestRun) return false;
  if (latestRun.errorCode === "k8s_job_deleted_externally") return true;
  // BLO-31351: a git transport fault during workspace setup, before the agent
  // reached a model call, is an infrastructure event by the same argument as a
  // vanished pod -- the run never got to succeed or fail on its own merits, and
  // the cause is not something a retry can move.
  //
  // Note on blast radius, because the two halves of this predicate differ.
  // This predicate is recorded verbatim as the evidence field
  // `infraClassCauseByMessage`, which is audit-only: it is written once, in
  // `buildStrandedRecoveryActionEvidence`, and gates nothing -- the attempt
  // budget is `classifyContinuationFailure`, on error-code set membership
  // alone. (BLO-33655: the neighbouring `infraClassCause` is the UNION of this
  // predicate with `ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES`, not this predicate,
  // so do not reason about it from here.) But the PREDICATE is also read by
  // `resolveStrandedRecoveryRouting`, where it decides owner-vs-manager for a
  // `stranded_assigned_issue`. Git transport runs never reach that test (they
  // are re-caused to `workspace_validation_failed` first), so widening the git
  // arm really does only relabel evidence. Widening the `claude_truncated` arm
  // below does NOT:
  // that cause stays `stranded_assigned_issue`, so it changes routing.
  if (isWorkspaceGitTransportStrandedFailure(latestRun)) return true;
  if (latestRun.errorCode !== "claude_truncated") return false;
  // BLO-33223: the other pod-lifecycle death. When the container is read at
  // exit rather than found missing, `describeTruncationCause` reports the k8s
  // terminated state as `exit code <N>, reason=<Reason>`, and a kernel OOM kill
  // arrives as `exit code 137, SIGKILL (commonly OOMKilled), reason=OOMKilled`.
  //
  // Anchored on the KILL, not on the reason word, and deliberately not on "the
  // pod died" as the CTO's filing floated. Both shapes of this message are
  // pod-lifecycle reads -- an agent-side crash is also a pod death, reported as
  // `exit code 1, reason=Error` -- so "the pod died" does not discriminate, and
  // inverting on it would make every `reason=` value except a hardcoded `Error`
  // return to the lane, defaulting unknown/future k8s reasons to infra-class.
  // What carries the meaning is whether the container CHOSE to exit or was
  // killed: 137 is 128+SIGKILL, which no agent-side fault can produce for the
  // container's own PID 1. That is a kernel-level invariant, so unlike a
  // `reason=` enumeration it does not need extending when Kubernetes adds a
  // reason string. `reason=OOMKilled` is kept alongside it only to cover an
  // adapter that reports the reason without an exit code; the `SIGKILL (...)`
  // gloss is excluded because it is this adapter's restatement of 137 and so
  // adds no true-positive coverage, only false-collision surface -- the same
  // narrowing BLO-20933 applied to the eviction/preemption wording above.
  //
  // Scan only the structured termination summary, never the whole error. Every
  // field `describeTruncationCause` emits ahead of `message=` is machine-shaped
  // (an exit code, a signal number, a k8s reason enum), but `message=` is the
  // kubelet's free-form tail and is always appended last -- so cutting there
  // keeps the whole signal and drops the whole hazard. Without the cut, a
  // marker-shaped substring quoted inside that tail decides routing: an
  // agent-side `exit code 1, reason=Error` crash whose message happens to
  // contain `reason=OOMKilled` or `exit code 137` would be returned to the lane
  // instead of escalating. That is not hypothetical here -- this fleet's agents
  // discuss this exact failure shape in issue threads and logs, so the text is
  // reachable, and the run that quotes it is precisely the one being classified.
  const terminationSummary = (latestRun.error ?? "").split(/,\s*message=/i)[0];
  // BLO-68235: status lag on a still-live pod names no exit; a terminal phase may be an agent crash.
  return /pod is gone|pod was removed|not yet observable \(pod phase=(Running|Pending|Unknown)\)|exit code 137\b|reason=OOMKilled/i
    .test(terminationSummary);
}

function resolveStrandedRecoveryCause(
  latestRun: LatestIssueRun,
  explicitCause?: StrandedRecoveryCause,
): StrandedRecoveryCause {
  if (explicitCause) return explicitCause;
  if (isProviderQuotaRecovery(latestRun)) return "provider_quota";
  if (latestRun?.errorCode === "process_lost") return "process_lost";
  if (latestRun?.errorCode === "codex_output_inactivity_monitor") {
    return "codex_output_inactivity_monitor";
  }
  return "stranded_assigned_issue";
}

function readWorkspaceValidationPayload(latestRun: LatestIssueRun): Record<string, unknown> | null {
  const payload = parseObject(parseObject(latestRun?.resultJson).workspaceValidation);
  return Object.keys(payload).length > 0 ? payload : null;
}

function readWorkspaceValidationFingerprint(latestRun: LatestIssueRun): string | null {
  const payload = readWorkspaceValidationPayload(latestRun);
  return readNonEmptyString(payload?.fingerprint);
}

type WatchdogDecisionActor =
  | { type: "board"; userId?: string | null; runId?: string | null }
  | { type: "agent"; agentId?: string | null; runId?: string | null }
  | { type: "none" };

export type RunOutputSilenceSummary = {
  lastOutputAt: Date | null;
  lastOutputSeq: number;
  lastOutputStream: "stdout" | "stderr" | null;
  silenceStartedAt: Date | null;
  silenceAgeMs: number | null;
  level: "not_applicable" | "ok" | "suspicious" | "critical" | "snoozed";
  suspicionThresholdMs: number;
  criticalThresholdMs: number;
  snoozedUntil: Date | null;
  evaluationIssueId: string | null;
  evaluationIssueIdentifier: string | null;
  evaluationIssueAssigneeAgentId: string | null;
};

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function normalizeAgentNameKey(value: string | null | undefined) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

// `extractAgentMcpKeys` reads the adapter_config.mcpServers map (set by
// adapter-specific configs like claude_k8s) and returns the sorted list of
// MCP names. Used in the recovery prompt so the recovery agent can see at
// a glance what tools the original assignee had vs candidate replacements
// (e.g. UXDesigner → [figma, webflow], CTO → []). The schema doesn't
// enforce the shape, so this is best-effort: missing or malformed
// `mcpServers` returns []. Skill names (paperclipSkillSync.desiredSkills)
// are intentionally NOT surfaced here — they're long lists with a lot of
// shared baseline that would obscure the meaningful MCP-coverage signal.
function extractAgentMcpKeys(agent: typeof agents.$inferSelect | null | undefined): string[] {
  if (!agent) return [];
  const adapterConfig = parseObject(agent.adapterConfig);
  const mcpServers = adapterConfig.mcpServers;
  if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) return [];
  return Object.keys(mcpServers).sort();
}

function summarizeAgentCapabilities(agent: typeof agents.$inferSelect | null | undefined): string {
  if (!agent) return "";
  const cap = readNonEmptyString(agent.capabilities);
  if (!cap) return "";
  // Single-line summary; long capability blurbs would dominate the prompt.
  const trimmed = cap.replace(/\s+/g, " ").trim();
  return trimmed.length > 200 ? `${trimmed.slice(0, 197)}...` : trimmed;
}

// PR #4600 redacted this to a "details withheld from the issue thread"
// sentinel because raw adapter error blobs can carry secrets (API keys,
// JWTs, internal hostnames). That left the recovery agent flying blind:
// with no visible signal of WHY the original assignee failed, the only
// reasonable action was to grab ownership of the parent issue and try
// itself. Observed BLO-3182 (2026-05-04 → 2026-05-06): UXDesigner failed
// once, recovery escalated to CTO with no diagnostic, CTO reassigned the
// parent to itself, then looped for 4 days posting empty "No response
// requested." runs because CTO doesn't have the Webflow MCP the issue
// actually needs.
//
// Restore a structured summary (errorCode + first line of the error
// message, capped) but pass it through `redactSensitiveText` first so any
// secrets in the raw error blob get scrubbed. errorCode is a stable
// classifier (e.g. `rate_limit_exhausted`, `silent_failure`) and is never
// itself sensitive — surface it always.
// BLO-18278: the capacity-reset instant heartbeat finalization recovered from
// the throttle fault (see parseProviderCapacityResetHorizon). Read from the
// run's own resultJson so the strand comment can attribute the stall to the
// provider window rather than to whatever terminal symptom got recorded last.
//
// `run.resultJson` starts as adapter-owned data, and summarizeRunFailureForIssueComment
// interpolates selected fields into an issue comment other agents read. The
// `providerCapacityResetAt` path is therefore trusted only when heartbeat
// finalization also wrote the paired server provenance key after stripping any
// adapter-supplied copy. Without that discriminator, a spoofed adapter result
// could relabel an ordinary failure as a self-healing capacity window.
const PROVIDER_CAPACITY_THROTTLE_FAMILIES = new Set(["rate_limit_exhausted", "provider_quota"]);
const PROVIDER_CAPACITY_RESET_PROVENANCE_SOURCE = "server_parse_provider_capacity_horizon";

// Full-string match — no surrounding prose, markdown, or newlines survive it.
// Mirrors the shape parseProviderCapacityResetHorizon captures on the write side.
const PROVIDER_CAPACITY_RESET_INSTANT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

// The horizon was advertised during the run that recorded it, and the write side
// caps an accepted horizon at PROVIDER_CAPACITY_MAX_HORIZON_MS past
// finalization. Bound the read lower side by run creation and the upper side by
// run finish (falling back to creation) so long-running jobs can still report a
// horizon parsed near the end.
//
// This is the SAME constant the writer caps with, deliberately — an over-cap
// park lands exactly on the upper bound below, so the two diverging would
// silently refuse every such horizon on read.
const PROVIDER_CAPACITY_RESET_MAX_SKEW_MS = PROVIDER_CAPACITY_MAX_HORIZON_MS;

type ProviderCapacityResetBounds = {
  lowerBoundAt: Date | null;
  upperBoundAt: Date | null;
};

function readCapacityResetBounds(run: NonNullable<LatestIssueRun>): ProviderCapacityResetBounds {
  const createdAt = run.createdAt instanceof Date ? run.createdAt : null;
  const finishedAt = run.finishedAt instanceof Date ? run.finishedAt : null;
  return { lowerBoundAt: createdAt, upperBoundAt: finishedAt ?? createdAt };
}

function canonicalizeCapacityResetInstant(value: unknown, bounds: ProviderCapacityResetBounds): string | null {
  const raw = readNonEmptyString(value)?.trim();
  if (!raw) return null;
  if (!PROVIDER_CAPACITY_RESET_INSTANT_PATTERN.test(raw)) return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return null;

  const lowerAnchor = bounds.lowerBoundAt?.getTime();
  if (lowerAnchor !== undefined && Number.isFinite(lowerAnchor)) {
    if (parsed < lowerAnchor - PROVIDER_CAPACITY_RESET_MAX_SKEW_MS) return null;
  }
  const upperAnchor = bounds.upperBoundAt?.getTime();
  if (upperAnchor !== undefined && Number.isFinite(upperAnchor)) {
    if (parsed > upperAnchor + PROVIDER_CAPACITY_RESET_MAX_SKEW_MS) return null;
  }
  return new Date(parsed).toISOString();
}

function normalizeHttpStatusCode(value: unknown): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value.trim())
        : NaN;
  if (!Number.isInteger(parsed) || parsed < 100 || parsed > 599) return null;
  return parsed;
}

function readProviderCapacityResetProvenance(resultJson: Record<string, unknown>) {
  const provenance = parseObject(resultJson.providerCapacityResetProvenance);
  if (readNonEmptyString(provenance.source) !== PROVIDER_CAPACITY_RESET_PROVENANCE_SOURCE) {
    return null;
  }
  const family = readNonEmptyString(provenance.errorFamily);
  if (!family || !PROVIDER_CAPACITY_THROTTLE_FAMILIES.has(family)) return null;
  return {
    errorFamily: family,
    observedStatusCode: normalizeHttpStatusCode(provenance.observedStatusCode),
    // BLO-18285: present only when the run parked at the horizon cap rather
    // than on the instant the provider named. `providerCapacityResetAt` is then
    // OUR checkpoint, not the provider's claim — so any sentence attributing it
    // to the provider has to use this field instead, or it states something the
    // provider never said.
    advertisedResetAt: readNonEmptyString(provenance.advertisedResetAt) ?? null,
  };
}

type ProviderCapacityResetRead = {
  resetAt: string;
  // True only when the instant carries real 429-capacity provenance, i.e. the
  // server's own `providerCapacityResetAt`, which finalization writes solely
  // from parseProviderCapacityResetHorizon under a throttle override. A bare
  // `retryNotBefore` does NOT qualify: `rate_limit_exhausted` is set by
  // isRateLimitExhausted() for "429, 401-cap, or 'you've hit your limit' cap
  // text" (heartbeat.ts), and `provider_quota` is a legacy adapter quota
  // signal — neither implies a 429 capacity event, so neither may be reported
  // as one.
  is429Capacity: boolean;
  // BLO-18285: set when `resetAt` is our capped checkpoint rather than the
  // provider's own instant. Distinguishing them keeps the strand comment
  // honest: at the checkpoint the ADVERTISED window has not elapsed, so the
  // "that horizon has since elapsed" wording below would be simply untrue.
  advertisedResetAt: string | null;
};

function readProviderCapacityResetAt(
  run: NonNullable<LatestIssueRun>,
): ProviderCapacityResetRead | null {
  const resultJson = parseObject(run.resultJson);

  const bounds = readCapacityResetBounds(run);

  // The explicit branch is gated by the server-written provenance marker, which
  // carries its OWN throttle family and is stripped from adapter-supplied
  // resultJson before persistence. That is strictly stronger evidence than the
  // adapter-reachable top-level `errorFamily`, so requiring the top-level copy
  // as well added no trust and cost reachability: the external-lifecycle
  // reconciler (PEN-3129) cannot write that field, because it would move the
  // run into `readTransientRecoveryContractFromRun`'s unconditional-retry arm
  // and authorize retrying possibly non-idempotent external work. Gating the
  // provenance branch on it therefore silently suppressed every 429 the Job
  // reconciler recovered, which is the population that most needs naming — the
  // strand comment there reads `job_failed` / `BackoffLimitExceeded`, the exact
  // infrastructure-shaped text this function exists to replace.
  const provenance = readProviderCapacityResetProvenance(resultJson);
  const explicit = provenance
    ? canonicalizeCapacityResetInstant(resultJson.providerCapacityResetAt, bounds)
    : null;
  if (explicit) {
    return {
      resetAt: explicit,
      is429Capacity: provenance?.observedStatusCode === 429,
      advertisedResetAt: provenance?.advertisedResetAt ?? null,
    };
  }

  // The fallback reads a bare adapter-supplied `retryNotBefore` with no server
  // marker behind it, so the top-level family stays its trust boundary: without
  // it, any adapter could relabel an ordinary failure as a self-healing
  // capacity window in a comment other agents read.
  const family = readNonEmptyString(resultJson.errorFamily);
  if (!family || !PROVIDER_CAPACITY_THROTTLE_FAMILIES.has(family)) return null;

  const advertised =
    canonicalizeCapacityResetInstant(resultJson.retryNotBefore, bounds) ??
    canonicalizeCapacityResetInstant(resultJson.transientRetryNotBefore, bounds);
  return advertised ? { resetAt: advertised, is429Capacity: false, advertisedResetAt: null } : null;
}

export function summarizeRunFailureForIssueComment(run: LatestIssueRun, now = Date.now()) {
  if (!run) return null;

  const errorCode = readNonEmptyString(run.errorCode)?.trim() ?? null;
  const rawError = readNonEmptyString(run.error)?.trim() ?? null;

  // BLO-18278: when the run was actually killed by a provider capacity
  // throttle that advertised a reset, say so. The generic text this would
  // otherwise emit — `job_failed` — External lifecycle Job failed:
  // BackoffLimitExceeded — describes the symptom (the Job gave up) and reads
  // as an infrastructure fault, which repeatedly sent readers looking at the
  // cluster instead of at a provider window that had already reopened on its
  // own. Naming the window and the instant is the difference between "our Job
  // broke" and "the provider was closed until 21:29:59Z".
  //
  // Only the explicit server-parsed horizon may be called a 429: the throttle
  // families also cover 401 cap-windows and legacy quota signals, so a bare
  // advertised `retryNotBefore` gets the honest "rate-limit/quota window"
  // phrasing instead of a status code we cannot substantiate.
  //
  // The horizon is also only load-bearing while it is still in the future.
  // Recovery sweeps run on their own cadence and routinely read a run that
  // failed hours earlier, so an unconditional present-tense "waiting on that
  // reset … self-healing" tells agents to sit out a window that already
  // reopened — the exact misdiagnosis this summary exists to prevent, pointed
  // the other way.
  //
  // But an elapsed horizon is not proof the window reopened either. The instant
  // is the provider's own estimate, and the write-side parser deliberately
  // accepts tentative wording ("capacity may reset at …", "retry in …"); a
  // throttle can be extended past the instant it advertised. So past the
  // horizon we claim only that the horizon elapsed and that current capacity
  // must be rechecked. Asserting "the cause is something after it" would trade
  // one confident misdiagnosis for another — sending the reader hunting a new
  // blocker while the original throttle is still the live one.
  const capacityReset = readProviderCapacityResetAt(run);
  if (capacityReset) {
    const suffix = errorCode ? ` (surfaced as \`${errorCode}\`)` : "";

    // BLO-18285: an over-cap park. `resetAt` here is OUR checkpoint, not the
    // provider's instant, so it must not be attributed to the provider — and
    // the elapsed-horizon branch below must not fire on it, because reaching
    // the checkpoint says nothing about the advertised window, which is still
    // open by construction. Report both numbers and what each one means.
    if (capacityReset.advertisedResetAt) {
      const cause =
        `provider capacity throttle (429) — the provider advertised a capacity reset at ` +
        `${capacityReset.advertisedResetAt}, further out than we are willing to park on a single ` +
        `unverified estimate`;
      // Same cadence problem as the advertised-horizon branch below: a sweep
      // routinely reads this run long after it failed. Past our own checkpoint
      // the present tense is simply false — there is no live park left to
      // describe — and "it parks again" would promise a retry path that only
      // exists if something actually re-ran. Both readings sent operators
      // waiting on a park that had already lapsed.
      //
      // What stays unclaimed past the checkpoint is whether the *advertised*
      // window reopened: the checkpoint is our bound, not the provider's, so
      // reaching it is no evidence either way. Hence "recheck", not "expired".
      const checkpointAtMs = Date.parse(capacityReset.resetAt);
      const checkpointStillAhead = Number.isFinite(checkpointAtMs) && checkpointAtMs > now;
      return checkpointStillAhead
        ? ` Latest retry failure: ${cause}${suffix}. The run is parked until ${capacityReset.resetAt} ` +
            `to recheck capacity rather than waiting out the full advertised window; if the throttle is ` +
            `still in force then, it parks again. This is transient and self-healing — the issue is ` +
            `waiting on provider capacity, not on a broken runtime.`
        : ` Latest retry failure: ${cause}${suffix}. Paperclip capped the park at ` +
            `${capacityReset.resetAt}, and that checkpoint has since passed, so this is no longer a ` +
            `live park. Reaching our own checkpoint says nothing about whether the advertised window ` +
            `reopened — recheck current provider capacity and whether a further retry was actually ` +
            `scheduled before either waiting on this window or diagnosing a different blocker.`;
    }

    const cause = capacityReset.is429Capacity
      ? `provider capacity throttle (429) — the provider advertised a capacity reset at ${capacityReset.resetAt}`
      : `provider rate-limit/quota window — the provider advertised availability no earlier than ${capacityReset.resetAt}`;
    const resetAtMs = Date.parse(capacityReset.resetAt);
    const windowStillOpen = Number.isFinite(resetAtMs) && resetAtMs > now;
    return windowStillOpen
      ? ` Latest retry failure: ${cause}${suffix}. This is transient and self-healing; ` +
          `the issue is waiting on that reset, not on a broken runtime.`
      : ` Latest retry failure: ${cause}${suffix}. That advertised horizon has since elapsed, ` +
          `but the provider only ever advertised it as an estimate and a throttle can be ` +
          `extended past it — recheck current provider capacity before either waiting on this ` +
          `window or diagnosing a different blocker.`;
  }

  // Prefer the JSON `"message": "..."` field if the error body is a JSON
  // blob (matches the heartbeat-side summarizer); otherwise take the first
  // non-empty line. Cap to 240 chars before redaction.
  const apiMessageMatch = rawError?.match(/"message"\s*:\s*"([^"]+)"/);
  const firstLine = rawError
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? null;
  const summarySource = apiMessageMatch?.[1] ?? firstLine;
  const truncated = summarySource ? truncateText(summarySource, 240) : null;
  const summary = truncated ? redactSensitiveText(truncated) : null;

  if (errorCode && summary) return ` Latest retry failure: \`${errorCode}\` — ${summary}.`;
  if (errorCode) return ` Latest retry failure: \`${errorCode}\`.`;
  if (summary) return ` Latest retry failure: ${summary}.`;
  return null;
}

// Run failures that the recovery sweep must NOT retry. These are environment
// preconditions that no amount of re-dispatch will resolve — the next run will
// fail in the same way until a human (or the workspace owner) intervenes. We
// escalate to `blocked` on the first occurrence rather than burning a recovery
// cycle and producing another `Latest retry failure withheld` comment. See
// BLO-1498 (recovery loop spun 5+ cycles on a single tar conflict).
const NON_RETRYABLE_RUN_ERROR_CODES = new Set<string>([
  "workspace_import_conflict",
  "workspace_repo_mismatch",
  "workspace_base_ref_unresolvable",
]);

function isNonRetryableTerminalRun(latestRun: LatestIssueRun) {
  if (!latestRun) return false;
  if (
    !UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
      latestRun.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
    )
  ) {
    return false;
  }
  const errorCode = readNonEmptyString(latestRun.errorCode);
  return Boolean(errorCode && NON_RETRYABLE_RUN_ERROR_CODES.has(errorCode));
}

// BLO-18860: `issue_checkout_adopted` is a HANDOVER marker, not a failure.
// `adoptStaleCheckoutRun`/`adoptUnownedCheckoutRun` (services/issues.ts) cancel
// an issue's older context runs when a *live* run of the same assignee writes to
// that issue, and deliberately keep the adopting run alive (`keepRunId`). The
// cancellation is bookkeeping about the run that lost the checkout; it says
// nothing about the issue's health, so it must never be the evidence that
// escalates the issue away from the agent whose write produced it. Observed live
// on BLO-18237 (2026-07-30): CTO — the assignee — PATCHed a stale issue at
// 02:40:42Z (200 OK, adoption), and 25s later the resulting cancellation was
// classified as a stranded-work failure and the issue was reassigned CTO → CEO
// and flipped to `blocked`, taking CTO's write access with it.
const CHECKOUT_ADOPTED_RUN_ERROR_CODE = "issue_checkout_adopted";

function isCheckoutAdoptionCancelledRun(
  latestRun: LatestIssueRun,
): latestRun is NonNullable<LatestIssueRun> {
  return (
    latestRun?.status === "cancelled" &&
    readNonEmptyString(latestRun.errorCode) === CHECKOUT_ADOPTED_RUN_ERROR_CODE
  );
}

// BLO-19954: `routine_execution_duplicate_suppressed` is the dispatch layer's
// own single-owner lock refusing a non-owner run of a routine configured
// `concurrencyPolicy=always_enqueue` — the run's cancellation message says so
// verbatim ("the owner run will continue the work"). It is benign, intentional
// control flow, not a stranded assignment: nothing failed, there is no
// runtime/adapter defect to repair, and no owner action can make this run
// succeed (the lock is held by another issue's run by design). Escalating it
// created a wake amplifier — one recovery action and one `wake_owner` per
// routine fire, forever, on a routine that was never broken. See
// `cancelClaimedRunForRoutineExecutionDuplicate` (heartbeat.ts) for where the
// run itself is cancelled with this code.
const ROUTINE_EXECUTION_DUPLICATE_SUPPRESSED_ERROR_CODE = "routine_execution_duplicate_suppressed";
const ISSUE_TERMINAL_STATUS_ERROR_CODE = "issue_terminal_status";

function isRoutineExecutionDuplicateSuppressedRun(
  latestRun: LatestIssueRun,
): latestRun is NonNullable<LatestIssueRun> {
  return (
    latestRun?.status === "cancelled" &&
    readNonEmptyString(latestRun.errorCode) === ROUTINE_EXECUTION_DUPLICATE_SUPPRESSED_ERROR_CODE
  );
}

function isTerminalDispatchRaceRun(
  latestRun: LatestIssueRun,
): latestRun is NonNullable<LatestIssueRun> {
  return (
    latestRun?.status === "cancelled" &&
    readNonEmptyString(latestRun.errorCode) === ISSUE_TERMINAL_STATUS_ERROR_CODE
  );
}

// BLO-27463: `external_wait_yield` is the run cancelling ITSELF after it durably
// persisted an external-service monitor (`routes/issues.ts`, the #1195 slot-yield
// path). Nothing failed: the run gave its slot back precisely so the wait would not
// hold a runtime seat, and the wake path it left behind is the monitor it just armed.
//
// The sweep read it as a lost execution path anyway, because the durable-wait-path
// gate below only consults `hasPersistedDurableWaitPath` for a *succeeded* run. A
// yield is `cancelled`, so an issue with a live monitor fell straight through to the
// strand arms. Measured on BLO-33463 (2026-09-12, `critical`): yielded on a PR-checks
// monitor, escalated `stranded_assigned_issue` and reassigned Ally -> CTO (12:36:34Z)
// -> CEO (12:42:33Z), landing `blocked` with an empty blocker set. That state has no
// wake path at all — `blocked` is skipped by the heartbeat and a monitor cannot hold
// on it — so the escalation destroyed the one wake the run had correctly created, and
// took the two issues this one `blocks` with it.
//
// #1195 shipped the yield half; this is the classification half, and they are
// different layers.
// PEN-6528: the code moved to zero-token-startup-failure.ts, which the
// productivity review reads it from too. One string, one definition, so the
// recovery layer and the review layer cannot drift apart on the spelling.
function isExternalWaitYieldRun(
  latestRun: LatestIssueRun,
): latestRun is NonNullable<LatestIssueRun> {
  return (
    latestRun?.status === "cancelled" &&
    readNonEmptyString(latestRun.errorCode) === EXTERNAL_WAIT_YIELD_ERROR_CODE
  );
}

// BLO-19160: the outcome of observing a checkout-handover marker when the
// adopter can no longer prove continuity. `markerRunId` is the handover run —
// the newest run genuinely scoped to this issue, so the honest retry parent.
// `lockOwnerState` is the CAS precondition for every mutation the observation
// leads to.
type AdoptionHandoverNeutralRecovery = {
  markerRunId: string;
  lockOwnerState: IssueLockOwnerState;
};

function buildNonRetryableEscalationComment(input: {
  status: "todo" | "in_progress";
  latestRun: LatestIssueRun;
}) {
  const errorCode = readNonEmptyString(input.latestRun?.errorCode) ?? "non_retryable_failure";
  const verb = input.status === "todo" ? "dispatch" : "continuation";
  return (
    `Paperclip skipped automatic ${verb} recovery for this assigned \`${input.status}\` issue because the last run ` +
    `failed with a non-retryable code \`${errorCode}\`. ` +
    "Retrying would re-hit the same environment precondition. " +
    "Moving it to `blocked` so the recovery owner can clear the precondition before resuming."
  );
}

function buildExecutionReviewParticipantRecoveryComment(latestRun: LatestIssueRun, issueId: string) {
  const failureSummary = summarizeRunFailureForIssueComment(latestRun);
  return (
    "Paperclip retried the pending execution-review participant once, but the review stage still has no completed decision " +
    `or live reviewer run.${failureSummary ?? ""} ` +
    "Moving it to `blocked` with a source-scoped recovery action so the recovery owner can repair the reviewer runtime, " +
    "restore the review stage, or " +
    buildManualResolutionGuidance(issueId)
  );
}

function buildExecutionReviewParticipantUnavailableComment(latestRun: LatestIssueRun, issueId: string) {
  const failureSummary = summarizeRunFailureForIssueComment(latestRun);
  return (
    "Paperclip cannot continue the pending execution-review participant because the participant is not invokable " +
    `and the review stage has no completed decision or live reviewer run.${failureSummary ?? ""} ` +
    "Moving it to `blocked` with a source-scoped recovery action so the recovery owner can repair the reviewer runtime, " +
    "restore the review stage, or " +
    buildManualResolutionGuidance(issueId)
  );
}

const EXTERNAL_WAIT_YIELD_REDISPATCH_KEY = "externalWaitYieldRedispatch";

function externalWaitYieldRedispatchContext(latestRun: LatestIssueRun): Record<string, unknown> {
  return isExternalWaitYieldRun(latestRun) ? { [EXTERNAL_WAIT_YIELD_REDISPATCH_KEY]: true } : {};
}

function didAutomaticRecoveryFail(
  latestRun: LatestIssueRun,
  expectedRetryReason: "assignment_recovery" | "issue_continuation_needed" | typeof EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
) {
  if (!latestRun) return false;
  const latestContext = parseObject(latestRun.contextSnapshot);
  // BLO-59187: a retry that yielded its slot for an external wait did its job; it did
  // not fail. If the wait it armed is gone (e.g. a plugin cancelled and reopened the
  // row, clearing the monitor), the right remedy is another dispatch, not escalation.
  // Forgiven ONCE per chain: the redispatch is stamped (`externalWaitYieldRedispatchContext`),
  // and a stamped retry that yields with its wait gone again counts as failed, so a
  // yield -> wait-cleared -> redispatch cycle cannot keep the row hot forever.
  if (isExternalWaitYieldRun(latestRun) && latestContext[EXTERNAL_WAIT_YIELD_REDISPATCH_KEY] !== true) {
    return false;
  }

  const latestRetryReason = readNonEmptyString(latestContext.retryReason);
  return latestRetryReason === expectedRetryReason &&
    UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
      latestRun.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
    );
}

const QUOTA_EXHAUSTED_RUN_ERROR_CODES = new Set<string>([
  "provider_quota_exhausted",
]);

function isQuotaExhaustedTerminalRun(latestRun: LatestIssueRun) {
  if (!latestRun) return false;
  if (
    !UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
      latestRun.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
    )
  ) {
    return false;
  }
  const errorCode = readNonEmptyString(latestRun.errorCode);
  return Boolean(errorCode && QUOTA_EXHAUSTED_RUN_ERROR_CODES.has(errorCode));
}

function isTerminalIssueRun(latestRun: LatestIssueRun) {
  if (!latestRun) return false;
  return TERMINAL_HEARTBEAT_RUN_STATUSES.has(latestRun.status);
}

const TRANSIENT_INFRA_CONTINUATION_ERROR_CODES = new Set<string>([
  "adapter_failed",
  "codex_transient_upstream",
  "claude_transient_upstream",
  // BLO-18285: the server-side classification of a hint-less provider 503/529
  // on the k8s adapters. The bounded retry in heartbeat should normally park
  // such a run in `scheduled_retry` before this sweep ever sees it; listing the
  // code here keeps the continuation path consistent if it does.
  "provider_transient_upstream",
  "provider_quota",
  "timeout",
  // BLO-16182: `process_lost` means the run died before ANY adapter/model call
  // (server/pod restart in the setup window) — no work product, idempotent to
  // re-dispatch. Treat it as transient infra (3 bounded attempts + backoff)
  // instead of the `default` single-attempt/instant-escalate path, so a lone
  // control-plane blip no longer strands the issue as `blocked`.
  "process_lost",
  // BLO-32055: a declared skill's runtime tree was mid-refresh when the adapter
  // walked it to build the prompt-bundle key — the rolling materialization sweep
  // rm's and rewrites `__runtime__/<slug>/` non-atomically, so `SKILL.md` is
  // briefly absent. The condition self-heals (measured: the live instance's file
  // appeared 43m36s later), and the run died before the CLI was spawned, so it is
  // idempotent to re-dispatch.
  //
  // Listed HERE rather than alongside `skill_not_found` in
  // NON_RETRYABLE_CONTINUATION_ERROR_CODES on purpose. It replaces
  // `adapter_failed`, which is already a member of this set, so naming a skill
  // fault preserves retryability exactly instead of widening or narrowing it.
  // Routing it to `skill_not_found` would suppress retries permanently on a
  // transient condition — the over-suppression hazard BLO-31794 tracks.
  "skill_materialization_pending",
]);

// BLO-19124: emitted by the dispatcher's dependency gate (see heartbeat.ts
// `cancelQueuedRunForBlockedDependencies`) when `listDependencyReadiness` reports
// the issue is not dependency-ready. A member of NON_RETRYABLE_CONTINUATION_ERROR_CODES
// so it does not burn retry attempts — but unlike the other members it is not an
// error condition at all, so it must not escalate as a stranded issue.
const DEPENDENCY_BLOCKED_ERROR_CODE = "issue_dependencies_blocked";
// Longer than heartbeat.ts reconcileResolvedBlockerDependents()'s default
// minBlockerResolvedAgeMs. A blocker that just became dependency-ready may still
// be waiting for the normal edge-triggered or first sweep dependency-resolved
// wake to land.
const DEPENDENCY_RESOLVED_WAKE_GRACE_MS = 6 * 60 * 1000;
// A dependency-resolved wake only proves an observable execution path while it
// is still being delivered. A completed row is historical idempotency evidence,
// not evidence that its dependent made progress.
const LIVE_ISSUE_BLOCKERS_RESOLVED_WAKE_STATUSES = new Set([
  "queued",
  "deferred_issue_execution",
  "claimed",
]);

const NON_RETRYABLE_CONTINUATION_ERROR_CODES = new Set<string>([
  "skill_not_found",
  "agent_not_invokable",
  "agent_not_found",
  "budget_blocked",
  "budget_exhausted",
  "issue_paused",
  DEPENDENCY_BLOCKED_ERROR_CODE,
  // Production emits job_missing only after adapter.invoke, so continuation
  // replay could duplicate a durable external side effect.
  "job_missing",
  // Adapters also use this after main-container startup failures, so scheduling
  // failure alone does not prove that external work never began.
  "k8s_pod_schedule_failed",
]);

// A continuation cancelled with this code is a *deliberate wait* (the latest run
// reported it was parked for review/approval), not a lost execution path. When the
// issue has a real waiting target we convert it into a normal dependency wait rather
// than escalating it as stranded.
const CONTINUATION_WAITING_ON_REVIEW_ERROR_CODE = "issue_continuation_waiting_on_review";
const INTERACTION_CONTINUATION_REQUEUE_MAX_ATTEMPTS = 3;

// BLO-16182: `process_lost` has two automatic retry engines — the continuation
// sweep (which dispatches runs with retryReason `issue_continuation_needed`) and
// the in-reaper `enqueueProcessLossRetry` (retryReason `process_lost`). To keep a
// single bounded attempt budget once `process_lost` is a retryable transient code,
// the sweep's consecutive-attempt counter must count BOTH reasons for a
// `process_lost` budget — otherwise the sweep would grant a fresh 3 attempts on top
// of the reaper's retry. Scoped to the `process_lost` budget so an in-reaper retry
// run that later fails with a *different* code cannot shorten that other code's
// separate budget.
const CONTINUATION_ATTEMPT_RETRY_REASON = "issue_continuation_needed";
const IN_REAPER_PROCESS_LOSS_RETRY_REASON = "process_lost";
const PROCESS_LOST_ERROR_CODE = "process_lost";

export function isContinuationAttemptRetryReason(
  retryReason: string | null,
  errorCodeToMatch: string | null,
): boolean {
  if (retryReason === CONTINUATION_ATTEMPT_RETRY_REASON) return true;
  if (
    retryReason === IN_REAPER_PROCESS_LOSS_RETRY_REASON &&
    errorCodeToMatch === PROCESS_LOST_ERROR_CODE
  ) {
    return true;
  }
  return false;
}

// BLO-16182: the continuation cap+backoff block must ENTER whenever the latest
// terminal run is an automatic retry attempt for this budget — symmetric with the
// broadened streak counter above. For non-`process_lost` codes this is identical to
// the old `didAutomaticRecoveryFail(latestRun, "issue_continuation_needed")` gate;
// for `process_lost` it ALSO admits an in-reaper (engine B) retry whose retryReason
// is `process_lost` and which is the most recent run — otherwise that interleaving
// skips the cap and re-dispatches uncapped + backoff-free (the exact window this
// change bounds).
function isAutomaticContinuationRecoveryRun(
  latestRun: LatestIssueRun,
  errorCodeToMatch: string | null,
): boolean {
  if (!latestRun) return false;
  const latestRetryReason = readNonEmptyString(parseObject(latestRun.contextSnapshot).retryReason);
  return (
    isContinuationAttemptRetryReason(latestRetryReason, errorCodeToMatch) &&
    UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
      latestRun.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
    )
  );
}

// Recovery handoffs for workspace-preflight failures used to route the operator to
// a generic "restore a live execution path" instruction, which names neither the
// failing check nor a first probe. Give the actual cause instead. (BLO-18784)
const WORKSPACE_PREFLIGHT_RECOVERY_GUIDANCE: Record<string, string> = {
  workspace_git_submodule_unavailable:
    "the git submodule preflight (`git submodule status --recursive`) could not leave the execution " +
    "workspace's submodules in a usable state. A merely slow inspection no longer strands an issue, " +
    "so this handoff means one of three things: a submodule fault was actually detected (conflicted " +
    "gitlinks, or still uninitialized after the automatic repair); the repair commands themselves " +
    "failed -- which can be transient, e.g. a network/auth failure fetching a submodule; or the " +
    "inspection itself failed deterministically (malformed `.gitmodules`, corrupt checkout, " +
    "permission error, missing git binary). Check the run's failure output to tell them apart: if the " +
    "repair failed transiently, re-running may be sufficient; if a gitlink is genuinely conflicted or " +
    "`.gitmodules` will not parse, fix the shared checkout first.",
  workspace_repo_mismatch:
    "the execution workspace is checked out from a different repository than the issue expects. " +
    "Repoint or re-provision the workspace, then re-run.",
  workspace_base_ref_unresolvable:
    "the git worktree base ref does not exist in the workspace's repository (e.g. a project-wide " +
    "`origin/master` against a repo whose default branch is `main`). Fix the project's " +
    "workspaceStrategy.baseRef or the workspace's repoRef, then re-run.",
};

function describeWorkspacePreflightRecoveryCause(latestRun: LatestIssueRun): string | null {
  const errorCode = readNonEmptyString(latestRun?.errorCode);
  if (!errorCode) return null;
  return WORKSPACE_PREFLIGHT_RECOVERY_GUIDANCE[errorCode] ?? null;
}

const CONTINUATION_RECOVERY_TRANSIENT_MAX_ATTEMPTS = 3;
const CONTINUATION_RECOVERY_DEFAULT_MAX_ATTEMPTS = 1;
const CONTINUATION_RECOVERY_TRANSIENT_BASE_BACKOFF_MS = 60_000;
// Spreads the accepted-interaction attempts, so a fault that clears in minutes does not block the issue.
const INTERACTION_CONTINUATION_FAILURE_BASE_BACKOFF_MS = 5 * 60_000;
export const PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS = 60 * 60 * 1000;

const PROVIDER_QUOTA_ERROR_RE =
  /(?:you(?:'|’)ve hit your usage limit|usage limit(?: reached| exceeded)?|provider quota|quota (?:limit )?exceeded|model (?:is )?at capacity)/i;
const CONFIGURATION_INCOMPLETE_ERROR_RE =
  /(?:model_not_found|model [^\n]{0,120} not found|missing (?:api )?(?:key|credentials?)|credentials? (?:are |is )?missing|no (?:api )?(?:key|credentials?) (?:was |were )?(?:found|configured|provided)|api key (?:is )?(?:not set|unavailable))/i;
// BLO-21116: a truncated/malformed adapter response is a transport-level parse
// fault, not evidence about credentials. Before this guard, the config-incomplete
// regex ran against `errorCode + error + JSON.stringify(resultJson)` — the FULL
// raw (possibly truncated) response payload — so an unparseable blob could
// false-positive match one of the config phrases via unrelated substring content
// (e.g. a partial JSON fragment that happens to contain "model ... not found").
// A match here permanently latches the issue into `manual_repair_required`
// (service.ts enqueueSourceScopedStrandedRecoveryWake) telling the owner to bind
// a secret that was never actually missing — an unperformable repair with no
// automatic retry path. Observed live on BLO-18991: `adapter_failed` — "JSON
// parsing failed: Text: {"type":"response.completed","response":{..." (truncated).
const ADAPTER_RESPONSE_PARSE_FAILURE_RE = /json parsing failed/i;

export type AdapterFailureRecoveryClassification =
  | { kind: "provider_quota"; retryAt: Date; parsedResetTime: boolean }
  | { kind: "configuration_incomplete" }
  | { kind: "workspace_git_transport"; detail: string }
  | null;

function parseProviderQuotaClockReset(error: string, now: Date) {
  const match = error.match(
    /try again at\s+(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?\s*m\.?)?(?:\s*\(([^)]+)\)|\s+([A-Z]{2,5}))?/i,
  );
  if (!match) return null;

  const hourValue = Number.parseInt(match[1] ?? "", 10);
  const minute = Number.parseInt(match[2] ?? "0", 10);
  const meridiem = (match[3] ?? "").toLowerCase();
  if (!Number.isInteger(hourValue)) return null;
  if (meridiem ? hourValue < 1 || hourValue > 12 : hourValue < 0 || hourValue > 23) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  let hour = meridiem ? hourValue % 12 : hourValue;
  if (meridiem === "p") hour += 12;
  const timeZone = (match[4] ?? match[5])?.trim();
  if (!timeZone) {
    const retryAt = new Date(now);
    retryAt.setUTCHours(hour, minute, 0, 0);
    if (retryAt.getTime() <= now.getTime()) retryAt.setUTCDate(retryAt.getUTCDate() + 1);
    return retryAt;
  }

  try {
    const wallClock = (date: Date) => Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }).formatToParts(date).map((part) => [part.type, part.value]),
    );
    const nowParts = wallClock(now);
    const buildRetryAt = (dayOffset: number) => {
      const targetDay = new Date(Date.UTC(
        Number(nowParts.year),
        Number(nowParts.month) - 1,
        Number(nowParts.day) + dayOffset,
        hour,
        minute,
      ));
      let candidate = targetDay;
      const targetMs = targetDay.getTime();
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const actual = wallClock(candidate);
        const actualMs = Date.UTC(
          Number(actual.year),
          Number(actual.month) - 1,
          Number(actual.day),
          Number(actual.hour),
          Number(actual.minute),
        );
        const adjustment = targetMs - actualMs;
        if (adjustment === 0) break;
        candidate = new Date(candidate.getTime() + adjustment);
      }
      return candidate;
    };
    const sameDay = buildRetryAt(0);
    return sameDay.getTime() > now.getTime() ? sameDay : buildRetryAt(1);
  } catch {
    return null;
  }
}

export function classifyAdapterFailureForRecovery(
  // `usageJson` is optional so existing callers and fixtures keep compiling; the
  // two production call sites pass a full run row, so the gate below is precise
  // where it matters. An absent field reads as "no model call recorded".
  latestRun: Pick<NonNullable<LatestIssueRun>, "error" | "errorCode" | "resultJson"> &
    Partial<Pick<NonNullable<LatestIssueRun>, "usageJson">>,
  now = new Date(),
): AdapterFailureRecoveryClassification {
  if (
    latestRun.errorCode !== "adapter_failed" &&
    latestRun.errorCode !== "provider_quota" &&
    latestRun.errorCode !== "configuration_incomplete"
  ) {
    return null;
  }
  const resultJson = parseObject(latestRun.resultJson);
  const rawError = latestRun.error ?? "";
  // An `adapter_failed` whose own message names a response-parse failure means
  // resultJson is an untrusted/truncated payload, not classification evidence.
  // Keep the guard scoped to that durable error code: provider_quota and
  // configuration_incomplete are authoritative classifications and must not be
  // discarded merely because their human-readable message contains the same
  // phrase.
  const isResponseParseFailure =
    latestRun.errorCode === "adapter_failed" && ADAPTER_RESPONSE_PARSE_FAILURE_RE.test(rawError);
  const error = [latestRun.errorCode ?? "", rawError, isResponseParseFailure ? "" : JSON.stringify(resultJson)]
    .join("\n");
  // BLO-31351: checked before the credential and quota arms because a transport
  // fault carries no information about either, and the raw pack-protocol text is
  // long enough to collide with them by accident.
  //
  // Gated on the run having no recorded usage, which is the closest thing to a
  // "before first tool use" marker that exists -- there is no first-tool-use
  // timestamp anywhere in the schema. No usage means no model call, hence no tool
  // call, hence the failure came from the bootstrap rather than from work the
  // agent did. A run that got as far as billing tokens is left to the existing
  // paths, so this cannot hijack a mid-run failure that merely mentions git.
  const reachedModelCall = Object.keys(parseObject(latestRun.usageJson ?? null)).length > 0;
  if (
    !isResponseParseFailure &&
    !reachedModelCall &&
    latestRun.errorCode === "adapter_failed" &&
    WORKSPACE_GIT_TRANSPORT_FAILURE_RE.test(error)
  ) {
    return {
      kind: "workspace_git_transport",
      detail: WORKSPACE_GIT_TRANSPORT_FAILURE_RE.exec(error)?.[0] ?? "git transport failure",
    };
  }
  if (
    !isResponseParseFailure &&
    (latestRun.errorCode === "configuration_incomplete" || CONFIGURATION_INCOMPLETE_ERROR_RE.test(error))
  ) {
    return { kind: "configuration_incomplete" };
  }
  // The raw parse-failure text can itself contain quota-like words, so do not
  // let an adapter_failed transport fault enter the provider-quota path.
  if (isResponseParseFailure) return null;
  if (latestRun.errorCode !== "provider_quota" && !PROVIDER_QUOTA_ERROR_RE.test(error)) return null;

  const persistedRetryAt = readNonEmptyString(resultJson.retryNotBefore) ??
    readNonEmptyString(resultJson.transientRetryNotBefore) ??
    readNonEmptyString(resultJson.providerQuotaRetryNotBefore);
  const parsedPersistedRetryAt = persistedRetryAt ? new Date(persistedRetryAt) : null;
  if (parsedPersistedRetryAt && !Number.isNaN(parsedPersistedRetryAt.getTime()) && parsedPersistedRetryAt > now) {
    return { kind: "provider_quota", retryAt: parsedPersistedRetryAt, parsedResetTime: true };
  }

  const parsedClockReset = parseProviderQuotaClockReset(error, now);
  if (parsedClockReset) {
    return { kind: "provider_quota", retryAt: parsedClockReset, parsedResetTime: true };
  }
  return {
    kind: "provider_quota",
    retryAt: new Date(now.getTime() + PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS),
    parsedResetTime: false,
  };
}

export function isBlockingRelationCycleError(error: unknown) {
  return error instanceof Error && error.message.includes("Blocking relations cannot contain cycles");
}

type ContinuationRetryClassification = {
  kind: "transient_infra" | "non_retryable" | "default";
  maxAttempts: number;
  baseBackoffMs: number;
  errorCode: string | null;
};

// claude_k8s, opencode_k8s and the heartbeat relaunch guard say this in the message when a failed
// create may have left a Job. A new run would delete that Job as stale and repeat its work. A create
// whose Job is shown absent reports the upstream error instead.
export function isK8sJobCreateThatMayHaveLanded(
  errorCode: string | null | undefined,
  errorMessage: string | null | undefined,
): boolean {
  return (
    errorCode === "k8s_job_create_failed" &&
    /may already have a Job|create in this run may have landed/.test(errorMessage ?? "")
  );
}

// Recovery-action evidence: agents whose failed create may have left a Job their next run would delete.
function readJobHolderAgentIds(evidence: unknown): string[] {
  const value = parseObject(evidence).jobHolderAgentIds;
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}

export function classifyContinuationFailure(latestRun: LatestIssueRun): ContinuationRetryClassification {
  const errorCode = readNonEmptyString(latestRun?.errorCode);
  if (
    errorCode &&
    (NON_RETRYABLE_CONTINUATION_ERROR_CODES.has(errorCode) ||
      isK8sJobCreateThatMayHaveLanded(errorCode, latestRun?.error))
  ) {
    return { kind: "non_retryable", maxAttempts: 0, baseBackoffMs: 0, errorCode };
  }
  if (errorCode && TRANSIENT_INFRA_CONTINUATION_ERROR_CODES.has(errorCode)) {
    return {
      kind: "transient_infra",
      maxAttempts: CONTINUATION_RECOVERY_TRANSIENT_MAX_ATTEMPTS,
      baseBackoffMs: CONTINUATION_RECOVERY_TRANSIENT_BASE_BACKOFF_MS,
      errorCode,
    };
  }
  return {
    kind: "default",
    maxAttempts: CONTINUATION_RECOVERY_DEFAULT_MAX_ATTEMPTS,
    baseBackoffMs: 0,
    errorCode,
  };
}

function successfulRunHandoffRecoveryEvidence(latestRun: LatestIssueRun): SuccessfulRunHandoffRecoveryEvidence | null {
  if (!latestRun) return null;

  const context = parseObject(latestRun.contextSnapshot);
  const wakeReason = readNonEmptyString(context.wakeReason);
  const handoffReason = readNonEmptyString(context.handoffReason);
  const isSuccessfulRunHandoff =
    wakeReason === FINISH_SUCCESSFUL_RUN_HANDOFF_REASON ||
    handoffReason === SUCCESSFUL_RUN_MISSING_STATE_REASON ||
    asBoolean(context.handoffRequired, false) === true;
  if (!isSuccessfulRunHandoff) return null;

  const handoffAttempt = asNumber(context.handoffAttempt, 1);
  const maxHandoffAttempts = asNumber(
    context.maxHandoffAttempts,
    DEFAULT_MAX_SUCCESSFUL_RUN_HANDOFF_ATTEMPTS,
  );
  return {
    sourceRunId: readNonEmptyString(context.sourceRunId) ?? readNonEmptyString(context.resumeFromRunId),
    correctiveRunId: latestRun.id,
    missingDisposition: readNonEmptyString(context.missingDisposition) ?? "clear_next_step",
    handoffAttempt,
    maxHandoffAttempts,
  };
}

function isExhaustedSuccessfulRunHandoff(latestRun: LatestIssueRun) {
  const evidence = successfulRunHandoffRecoveryEvidence(latestRun);
  if (!evidence) return null;
  if (evidence.handoffAttempt < evidence.maxHandoffAttempts) return { ...evidence, exhausted: false };
  return { ...evidence, exhausted: true };
}

function issueIdFromRunContext(contextSnapshot: unknown) {
  const context = parseObject(contextSnapshot);
  return readNonEmptyString(context.issueId) ?? readNonEmptyString(context.taskId);
}

function issueIdFromWakePayload(payload: unknown) {
  const parsed = parseObject(payload);
  const nestedContext = parseObject(parsed[DEFERRED_WAKE_CONTEXT_KEY]);
  return readNonEmptyString(parsed.issueId) ??
    readNonEmptyString(nestedContext.issueId) ??
    readNonEmptyString(nestedContext.taskId);
}

function issueUiLink(issue: { identifier: string | null; id: string }, prefix: string) {
  const label = issue.identifier ?? issue.id;
  return `[${label}](/${prefix}/issues/${label})`;
}

function runUiLink(run: { id: string; agentId: string }, prefix: string) {
  return `[${run.id}](/${prefix}/agents/${run.agentId}/runs/${run.id})`;
}

function agentUiLink(agent: { id: string; name: string | null } | null, prefix: string) {
  if (!agent) return "unknown";
  return `[${agent.name ?? agent.id}](/${prefix}/agents/${agent.id})`;
}

function formatDuration(ms: number | null) {
  if (ms === null) return "unknown";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

function formatIssueLinksForComment(relations: Array<{ identifier?: string | null }>) {
  const identifiers = [
    ...new Set(
      relations
        .map((relation) => relation.identifier)
        .filter((identifier): identifier is string => Boolean(identifier)),
    ),
  ];
  if (identifiers.length === 0) return "another open issue";
  return identifiers
    .slice(0, 5)
    .map((identifier) => {
      const prefix = identifier.split("-")[0] || "PAP";
      return `[${identifier}](/${prefix}/issues/${identifier})`;
    })
    .join(", ");
}

function unwrapDatabaseConflictError(error: unknown) {
  if (!error || typeof error !== "object") return null;

  const candidate = error as {
    code?: string;
    constraint?: string;
    constraint_name?: string;
    message?: string;
    cause?: unknown;
  };

  if (
    typeof candidate.code === "string" ||
    typeof candidate.constraint === "string" ||
    typeof candidate.constraint_name === "string"
  ) {
    return candidate;
  }

  const cause = candidate.cause;
  if (!cause || typeof cause !== "object") return candidate;

  return cause as {
    code?: string;
    constraint?: string;
    constraint_name?: string;
    message?: string;
  };
}

function isStrandedIssueRecoveryIssue(issue: Pick<typeof issues.$inferSelect, "originKind">) {
  return isStrandedIssueRecoveryOriginKind(issue.originKind);
}

function isUnsuccessfulTerminalIssueRun(latestRun: LatestIssueRun) {
  return Boolean(
    latestRun &&
      UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
        latestRun.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
      ),
  );
}

function isSuccessfulInProgressContinuationRun(latestRun: LatestIssueRun): latestRun is SuccessfulLatestIssueRun {
  return latestRun?.status === "succeeded";
}

function isProductiveContinuationRun(latestRun: LatestIssueRun) {
  if (latestRun?.status !== "succeeded") return false;
  const livenessLooksProductive =
    latestRun.livenessState === "advanced" ||
    latestRun.livenessState === "completed" ||
    latestRun.livenessState === "blocked" ||
    latestRun.livenessState === "needs_followup";
  if (!livenessLooksProductive) return false;
  // 2026-05-06 BLO-3182 RCA: liveness can be fooled by trivial activity
  // (one inbox-fetch tool call gets classified as "advanced") even when
  // the agent's own result summary admits no work was done. Treat
  // explicit no-op summaries as non-productive regardless of liveness.
  return !runResultLooksLikeNoChangeExit(latestRun.resultJson);
}

const NO_CHANGE_EXIT_SUMMARY_PATTERNS = [
  /^\s*no\s+change\b/i,
  /^\s*same\s+sweep\s+wake\b/i,
  /^\s*exiting\.?\s*$/i,
  /^\s*nothing\s+to\s+do\b/i,
  /^\s*no\s+new\s+context\b/i,
  /^\s*no\s+actionable\b/i,
  /\bno\s+response\s+requested\b/i,
];

function runResultLooksLikeNoChangeExit(resultJson: unknown) {
  if (!resultJson || typeof resultJson !== "object") return false;
  const raw = resultJson as Record<string, unknown>;
  const summaryFields = [raw.summary, raw.result, raw.message];
  for (const value of summaryFields) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    if (NO_CHANGE_EXIT_SUMMARY_PATTERNS.some((pattern) => pattern.test(trimmed))) return true;
  }
  return false;
}

// After this many consecutive succeeded-but-non-productive runs on the same
// in_progress issue, escalate to `blocked` instead of waking the agent
// again. The pattern looks like the BLO-3182 cycle: agent runs, exits
// succeeded with livenessState ∈ {plan_only, empty_response, null}, the
// harness posts "No response requested.", the issue stays in_progress,
// next sweep wakes the same agent, repeat. Each iteration burns provider
// quota for zero forward progress. UXDesigner explicitly called out this
// pattern in BLO-3182's 05:10Z comment.
//
// 5 chosen so:
//   - genuine multi-step continuations (an agent that needs 2-3 wakeups to
//     finish a plan-then-execute cycle) aren't escalated prematurely; their
//     intermediate runs typically interleave with at least one productive
//     liveness transition (advanced/needs_followup)
//   - a clear no-op loop is caught well within an hour at the typical
//     5-min heartbeat cadence (~25 min wall clock)
const NON_PRODUCTIVE_RUN_NOOP_THRESHOLD = 5;

function isRepeatedProductiveContinuationRecovery(latestRun: SuccessfulLatestIssueRun) {
  const latestContext = parseObject(latestRun.contextSnapshot);
  return readNonEmptyString(latestContext.retryReason) === "issue_continuation_needed" &&
    readNonEmptyString(latestContext.source) === "issue.productive_terminal_continuation_recovery" &&
    isProductiveContinuationRun(latestRun);
}

function isAutomaticContinuationRun(latestRun: SuccessfulLatestIssueRun) {
  const latestContext = parseObject(latestRun.contextSnapshot);
  return readNonEmptyString(latestContext.retryReason) === "issue_continuation_needed";
}

function parseLivenessIncidentKey(incidentKey: string | null | undefined) {
  if (!incidentKey) return null;
  return parseIssueGraphLivenessIncidentKey(incidentKey);
}

function livenessRecoveryLeafIssueId(finding: IssueLivenessFinding) {
  return finding.recoveryIssueId;
}

function livenessRecoveryLeafFingerprint(finding: IssueLivenessFinding) {
  return buildIssueGraphLivenessLeafKey({
    companyId: finding.companyId,
    state: finding.state,
    leafIssueId: livenessRecoveryLeafIssueId(finding),
  });
}

function livenessRecoveryLeafKey(companyId: string, state: string, leafIssueId: string) {
  return buildIssueGraphLivenessLeafKey({ companyId, state, leafIssueId });
}

function isUniqueLivenessRecoveryConflict(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const maybe = error as { code?: string; constraint?: string; message?: string };
  return maybe.code === "23505" &&
    (
      maybe.constraint === "issues_active_liveness_recovery_incident_uq" ||
      maybe.constraint === "issues_active_liveness_recovery_leaf_uq" ||
      typeof maybe.message === "string" &&
        (
          maybe.message.includes("issues_active_liveness_recovery_incident_uq") ||
          maybe.message.includes("issues_active_liveness_recovery_leaf_uq")
        )
    );
}

function formatDependencyPath(finding: IssueLivenessFinding) {
  return finding.dependencyPath
    .map((entry) => entry.identifier ?? entry.issueId)
    .join(" -> ");
}

function buildLivenessEscalationDescription(finding: IssueLivenessFinding) {
  const source = finding.dependencyPath[0];
  const recovery = finding.dependencyPath.find((entry) => entry.issueId === finding.recoveryIssueId);
  const selectedOwner = finding.recommendedOwnerAgentId ?? "none";

  return [
    "Paperclip detected a harness-level issue graph liveness incident.",
    "",
    "## Source",
    "",
    `- Source issue: ${source?.identifier ?? source?.issueId ?? finding.issueId}`,
    `- Recovery target issue: ${recovery?.identifier ?? recovery?.issueId ?? finding.recoveryIssueId}`,
    `- Incident key: \`${finding.incidentKey}\``,
    `- Detected invariant: \`${finding.state}\``,
    `- Dependency path: ${formatDependencyPath(finding)}`,
    `- Reason: ${finding.reason}`,
    "",
    "## Ownership",
    "",
    `- Selected owner agent: \`${selectedOwner}\``,
    `- Candidate owner agents: ${finding.recommendedOwnerCandidateAgentIds.length > 0 ? finding.recommendedOwnerCandidateAgentIds.map((id) => `\`${id}\``).join(", ") : "none"}`,
    "",
    "## Next Action",
    "",
    finding.recommendedAction,
    "",
    "Resolve the blocked chain, then mark this escalation issue done so the original issue can resume when all blockers are cleared.",
    "",
    // BLO-24744: this issue is worked by a cheap status-only run, and the repair it asks for is
    // sometimes not one an agent can perform (a `pauseReason: manual` pause is a human's decision).
    // Without naming the one channel that class of run may use, the honest options left were all
    // bad: file nothing, poll a human decision, or close unresolved. Name it here — the reader is
    // the run, and this text is the only instruction it gets.
    "## If only a human can resolve this",
    "",
    "Do not poll it, and do not close this unresolved. File a board escalation from this run: " +
    "`POST /api/companies/:companyId/approvals` with `type: \"request_board_approval\"` and " +
    "`issueIds: [\"<this escalation issue id>\"]` — that is the one approval a status-only recovery " +
    "run may create, and linking it to this issue is required. Paperclip supplies the idempotency " +
    "key, so every escalation raised for this same root cause replays the one existing card " +
    "(response `deduplicated: true`) instead of adding another. Record the approval id here, then " +
    "leave this issue blocked on that decision.",
  ].join("\n");
}

function buildLivenessOriginalIssueComment(finding: IssueLivenessFinding, escalation: typeof issues.$inferSelect) {
  return [
    "Paperclip detected a harness-level liveness incident in this issue's dependency graph.",
    "",
    `- Escalation issue: ${escalation.identifier ?? escalation.id}`,
    `- Incident key: \`${finding.incidentKey}\``,
    `- Finding: \`${finding.state}\``,
    `- Dependency path: ${formatDependencyPath(finding)}`,
    `- Reason: ${finding.reason}`,
    `- Manager action requested: ${finding.recommendedAction}`,
    "",
    "This issue's own blockers and status are left untouched: the escalation is tracked separately rather than added as a blocker here, so a fabricated dependency cannot wedge this issue once its real gate clears (BLO-28618).",
  ].join("\n");
}

/**
 * BLO-24782: bounds how long a monitor that has fired but has not been re-armed
 * still counts as a live wake path.
 *
 * Exported (and pure) because the whole defect was an *unbounded* belief that no
 * test could pin: `status: "triggered"` is synthesized from `monitorLastTriggeredAt`
 * / `monitorAttemptCount`, columns that are never cleared when a monitor lapses, so
 * "fired once" and "fired 8 days ago and abandoned" were the same value.
 *
 * A missing or unparseable `lastTriggeredAt` reads as NOT live. That is the whole
 * point: an unbounded triggered state of unknown age is exactly the stuck shape, and
 * treating it as live is what strands the issue. The real trigger path always stamps
 * the column (`buildTriggeredMonitorState`), so this only catches degenerate rows.
 */
export function isLapsedMonitorStillLive(input: {
  lastTriggeredAt: string | null;
  now: number;
  graceMs: number;
}): boolean {
  if (!input.lastTriggeredAt) return false;
  const triggeredAt = Date.parse(input.lastTriggeredAt);
  if (!Number.isFinite(triggeredAt)) return false;
  if (triggeredAt > input.now) return false;
  return input.now - triggeredAt < input.graceMs;
}

/**
 * PEN-4006 / PEN-3989: the retiring bounds that are wall-clock horizon retirements and so
 * must be announced (PEN-3000 counter + source-row notice) by whichever writer wins the
 * race. `pending_wake_ceiling` is the creation-anchored ceiling a pending wake defers to;
 * it escalates the action exactly as `timeout_horizon` does. `attempt_budget` is a
 * different retirement and stays unannounced here. Shared by all three writers so the
 * observable depends on the transition, not on which writer committed it.
 */
export function isHorizonRetiringBound(bound: IssueRecoveryActionRetiringBound | null | undefined): boolean {
  return bound === "timeout_horizon" || bound === "pending_wake_ceiling";
}

export function recoveryService(
  db: Db,
  deps: {
    enqueueWakeup: RecoveryWakeup;
    beforeStaleIssueLockSweepClearForTest?: (
      issue: {
        id: string;
        checkoutRunId: string | null;
        executionRunId: string | null;
        executionLockedAt: Date | null;
      },
    ) => Promise<void> | void;
    /**
     * Test-only seam for the review-wait blocker relation write. Production
     * leaves this unset; tests use it to inject the same cycle error that the
     * issue service can raise after a concurrent relation update, without
     * intercepting the recovery transaction itself.
     */
    beforeContinuationReviewBlockerUpdateForTest?: (input: {
      issueId: string;
      blockedByIssueIds: string[];
    }) => Promise<void> | void;
    /**
     * Test-only clock for the sweep's three per-pass caches (PEN-3636): the pause-hold
     * prefilter and the agent-roster memo, both keyed by COMPANY and so true memos, plus
     * the attendance prefetch, keyed by ISSUE and so a forward window over the candidate
     * list rather than a memo. Threaded into the `now` seam each factory already exposes.
     * Production leaves this unset and all three take `Date.now`.
     *
     * ⚠️ Why this exists: the call-site tests assert `liveReads === 1`, which is a claim
     * about WIRING, but against the real clock it is also a claim about SPEED — their
     * 5 s TTL is wall-clock, so a DB-backed sweep that stalls >5 s between two
     * candidates re-reads and the assertion goes red for a reason unrelated to what it
     * tests. Embedded Postgres under parallel vitest can do that, and this row's own
     * production figure (~787 ms–1.77 s per candidate) is the same order as the budget.
     *
     * A FROZEN clock rather than an enormous `ttlMs`: freezing leaves the real default
     * TTL in the comparison (`readAt - cached.readAt` is 0, still measured against
     * `DEFAULT_*_TTL_MS`), where a huge TTL would route the tests past the expiry
     * arithmetic entirely and stop exercising it.
     */
    perPassMemoClockForTest?: () => number;
    /**
     * Test-only seam fired after a backstop page is selected and before any of it is
     * processed (BLO-36017). It exists to inject the crash-mid-page case the cursor
     * ordering turns on: the cursor is written only after the page is processed, so a
     * throw here must leave it where it was and cost a duplicate pass. Production
     * leaves this unset.
     */
    beforeBackstopCandidateLoopForTest?: () => Promise<void> | void;
    /**
     * Test-only accessor for the three attendance predicates (PEN-3636), handed out at
     * construction. Production leaves it unset.
     *
     * ⚠️ Why a seam rather than an export: the batched `readStrandedAttendanceWindow`
     * and the two single-issue predicates it stands in for are deliberately closures in
     * this file, immediately adjacent to the shared terms they compose — that adjacency
     * IS the drift control the batch's own doc comment argues for. Hoisting them into a
     * separate module to make them importable would dissolve the control in order to
     * test it.
     *
     * What it buys: `recovery-stranded-attendance-batch.test.ts` runs the batch and the
     * single-issue forms against the SAME embedded-Postgres rows and compares verdicts
     * issue by issue. That is the one control the static call-site guards cannot be —
     * they prove the two queries are composed from shared terms, never that the two
     * agree on an answer.
     */
    attendancePredicatesForTest?: (predicates: {
      hasActiveExecutionPath: (
        companyId: string,
        issueId: string,
        agentId?: string | null,
      ) => Promise<boolean>;
      hasPendingWakeInteraction: (companyId: string, issueId: string) => Promise<boolean>;
      readStrandedAttendanceWindow: (
        companyId: string,
        issueIds: readonly string[],
      ) => Promise<StrandedAttendanceWindow>;
    }) => void;
  },
) {
  const issuesSvc = issueService(db);
  const recoveryActionsSvc = issueRecoveryActionService(db);
  const treeControlSvc = issueTreeControlService(db);
  const budgets = budgetService(db);
  const instanceSettings = instanceSettingsService(db);
  const runLogStore = getRunLogStore();

  // BLO-36017: these two rotations used to be in-memory `let`s. Every process replacement reset
  // them to null and restarted at page 1, so under worker churn shorter than one rotation the
  // tail was never visited and the completion counter -- which fires only on the tail tick --
  // never incremented. The cursor now lives in `backstop_sweep_cursors`, one row per rotation.
  //
  // Keyed per company scope rather than globally: production drives both sweeps with no
  // `companyId` (`"*"`), but a scoped call used to advance the same shared closure and clobber
  // the global rotation's position.
  // `||` rather than `??` on purpose: the candidate filters gate on truthiness
  // (`if (opts?.companyId)`), so `""` means "global" there and must mean it here too.
  const backstopSweepCursorKey = (sweep: string, companyId?: string | null) =>
    `${sweep}:${companyId || "*"}`;

  async function readBackstopSweepCursor(sweep: string): Promise<string | null> {
    const row = await db
      .select({ cursor: backstopSweepCursors.cursor })
      .from(backstopSweepCursors)
      .where(eq(backstopSweepCursors.sweep, sweep))
      .then((rows) => rows[0] ?? null);
    return row?.cursor ?? null;
  }

  async function writeBackstopSweepCursor(sweep: string, cursor: string | null) {
    const updatedAt = new Date();
    await db
      .insert(backstopSweepCursors)
      .values({ sweep, cursor, updatedAt })
      .onConflictDoUpdate({ target: backstopSweepCursors.sweep, set: { cursor, updatedAt } });
  }

  const getCurrentUserRedactionOptions = async () => ({
    enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
  });

  // Same rule as `getCompanyIssuePrefix`: under `lockIssueParentMutationCompany`
  // this must read on the caller's transaction, not a second pool connection.
  async function getAgent(agentId: string, dbOrTx: Db | DbTransaction = db) {
    return dbOrTx.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0] ?? null);
  }

  // Same rule as `getAgent` above: under `lockIssueParentMutationCompany` this
  // must read on the caller's transaction.
  async function isAgentInvokable(
    agent: typeof agents.$inferSelect | null | undefined,
    dbOrTx: Db | DbTransaction = db,
    // PEN-3636: optional, and omitting it preserves today's behaviour exactly — a live
    // roster read per call. Only the stranded sweep passes one.
    //
    // ⚠️ A memo reads on the handle it was BOUND to at construction, which is not
    // necessarily `dbOrTx`. Binding fixes the memo's own consistency, but it does NOT
    // make a mismatch here unrepresentable — `AgentRosterMemo` carries no handle in its
    // type, so a pool-bound memo passed alongside a transaction would serve a roster
    // that cannot see that transaction's uncommitted writes. Pass a memo only where the
    // two handles are known to agree; the sole call site today is the sweep, which is on
    // the pool throughout.
    rosterMemo?: AgentRosterMemo,
  ) {
    return (await evaluateAgentInvokabilityFromDb(dbOrTx, agent, rosterMemo)).invokable;
  }

  // Budget reads are pure reads, so the tx-scoped service is only ever used to
  // keep them off a second pool connection while a lock is held. Same idiom as
  // `issueRecoveryActionService(dbOrTx)` below.
  function budgetsOn(dbOrTx: Db | DbTransaction) {
    return dbOrTx === db ? budgets : budgetService(dbOrTx as Db);
  }

  // Column set behind `LatestIssueRun`. Shared by every helper that produces
  // run evidence for the recovery classifiers so the shapes cannot drift apart.
  //
  // BLO-32566: that claim was aspirational until now — two of the four
  // producers (`getLatestIssueRunForAgentStage`, `getLatestIssueRunSince`) had
  // hand-copied this list instead of referencing it, so adding a column here
  // left them silently short of the declared type. They now select this const,
  // which is what makes the sentence above true. The four are `getLatestIssueRun`,
  // `getCheckoutAdoptingRun`, `getLatestIssueRunForAgentStage`, and
  // `getLatestIssueRunSince`.
  const LATEST_ISSUE_RUN_COLUMNS = {
    id: heartbeatRuns.id,
    agentId: heartbeatRuns.agentId,
    status: heartbeatRuns.status,
    error: heartbeatRuns.error,
    errorCode: heartbeatRuns.errorCode,
    contextSnapshot: heartbeatRuns.contextSnapshot,
    livenessState: heartbeatRuns.livenessState,
    resultJson: heartbeatRuns.resultJson,
    usageJson: heartbeatRuns.usageJson,
    logBytes: heartbeatRuns.logBytes,
    sessionIdBefore: heartbeatRuns.sessionIdBefore,
    scheduledRetryAttempt: heartbeatRuns.scheduledRetryAttempt,
    statusOnlyDocumentWriteRefusedAt: heartbeatRuns.statusOnlyDocumentWriteRefusedAt,
    createdAt: heartbeatRuns.createdAt,
    finishedAt: heartbeatRuns.finishedAt,
  } as const;

  async function getLatestIssueRun(
    companyId: string,
    issueId: string,
    dbOrTx: Db | DbTransaction = db,
  ): Promise<LatestIssueRun> {
    return dbOrTx
      .select(LATEST_ISSUE_RUN_COLUMNS)
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  /**
   * Is a wake run for this recovery action still on its way?
   *
   * PEN-3983. `enqueueWakeup` returning null does NOT mean "no run was queued", though the
   * refund in `enqueueOrRefundAttempt` used to assume exactly that. The provider-capacity
   * gate is the exception, and on this fleet it is the DOMINANT null path: it does not
   * decline a wake, it POSTPONES it — committing a durable `scheduled_retry` run and then
   * returning null. The gate says so itself (`heartbeat.ts`, BLO-31344): "The capacity gate
   * does not decline a wake, it *postpones* it: it commits a `scheduled_retry` run and
   * returns null." That row is later promoted to `queued`, dispatched through the recovery
   * lane, and executed.
   *
   * So the refund's stated premise — every null path "either writes a *skipped* request row
   * or nothing at all. None of them queues a run" — is false for that one path, and the
   * consequence was not cosmetic. Measured 2026-10-12 across the 100 most recent recovery
   * actions: 49 sat at `attemptCount: 0` and ALL 49 carried `nonDeliverySweepCount >= 1`,
   * i.e. every zero in the population was minted by this refund and none by any other route.
   * On the four actions PEN-3983 was filed from, all four were refunded to 0 while their wake
   * runs sat parked on `ccrotate_capacity`; three of those runs then promoted, dispatched and
   * SUCCEEDED (`9e4ef21c`, `da1039b8`, `a48593dc`, started 10:00-10:26Z) — 2.3-2.7h AFTER the
   * horizon had retired their actions as wake-exhausted and labelled them `never_delivered`.
   *
   * The test is for a run that is still PENDING, not merely for one that exists: a terminal
   * run says nothing about whether this attempt ever reached anyone, whereas a `queued` /
   * `scheduled_retry` / `running` row is positive evidence that it did.
   *
   * Over-crediting is bounded and is the safe direction. At worst a pending run left by an
   * earlier attempt keeps one attempt of five spent on a sweep that enqueued nothing itself —
   * and that is arguably the right reading anyway, since a wake for this action IS in flight.
   * `timeoutAt` bounds the row on wall-clock regardless of `attemptCount`, so this cannot
   * reopen the unbounded loop BLO-18996/BLO-19124 closed. Under-crediting is what produced
   * the incident.
   *
   * PEN-4024 (Ally review of #2588) narrows that over-crediting with `agentId`. Without it the
   * question answered is "is a wake for this action pending ANYWHERE", not "is THIS wake still
   * on its way", and the two come apart on exactly the paths where the woken agent is not the
   * one the previous attempt woke:
   *
   *   - **`assignee_fallback`** wakes the ASSIGNEE while the action's owner is someone else.
   *     An owner wake still parked on `ccrotate_capacity` would match an assignee enqueue that
   *     genuinely delivered nothing (pause hold, cooldown, heartbeat disabled), keeping an
   *     attempt charged for a wake that reached nobody.
   *   - **Owner change** restarts `attemptCount` at 1 (see the BLO-18996 NOTE at the second
   *     `enqueueOrRefundAttempt` call site), and the previous owner's pending run outlives
   *     that restart.
   *
   * `agentId` is the correct scope rather than merely a tighter one, because it is the scope
   * the thing being detected is itself keyed on: `enqueueWakeup` coalesces on
   * `(companyId, agentId, taskKey)`, so the capacity park this probe exists to see is always
   * committed against the agent now being woken. Narrowing cannot hide it.
   */
  async function hasPendingWakeRunForRecoveryAction(
    companyId: string,
    recoveryActionId: string,
    agentId: string,
  ): Promise<boolean> {
    const [row] = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.agentId, agentId),
        sql`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId' = ${recoveryActionId}`,
        inArray(heartbeatRuns.status, [...PENDING_HEARTBEAT_RUN_STATUSES]),
      ))
      .limit(1);
    return Boolean(row);
  }

  // BLO-18860: the run that took over `adoptedRun`'s checkout — i.e. the run the
  // issue's execution lock now points at. `getLatestIssueRun` cannot find it:
  // that query matches on `contextSnapshot ->> 'issueId'`, and the hazardous
  // adoption is precisely an agent touching a *stale other* issue from a run
  // scoped to a different issue, so the adopting run carries someone else's
  // issueId (or none). Returns null when the lock no longer names a different
  // run, in which case there is no successor evidence to judge the issue on.
  async function getCheckoutAdoptingRun(
    issue: Pick<typeof issues.$inferSelect, "companyId" | "executionRunId" | "checkoutRunId">,
    adoptedRun: NonNullable<LatestIssueRun>,
  ): Promise<LatestIssueRun> {
    const adoptingRunId = issue.executionRunId ?? issue.checkoutRunId;
    if (!adoptingRunId || adoptingRunId === adoptedRun.id) return null;
    return db
      .select(LATEST_ISSUE_RUN_COLUMNS)
      .from(heartbeatRuns)
      .where(
        and(eq(heartbeatRuns.companyId, issue.companyId), eq(heartbeatRuns.id, adoptingRunId)),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  // BLO-19160: the execution lock + owner as of a specific instant. The
  // stranded-assigned sweep reads its candidates as one bulk snapshot and then
  // performs many awaits per candidate, so by the time a per-candidate branch
  // runs the snapshot's lock columns may be several seconds stale. Adoption
  // rewrites exactly these three fields, so a handover observed against a stale
  // snapshot resolves the *previous* terminal owner while a live adopter holds
  // the current lock — and recovery then escalates or reassigns the issue out
  // from under that live run. Re-read them at observation time, and CAS on them
  // before any mutation the observation led to.
  async function readIssueLockOwnerState(
    companyId: string,
    issueId: string,
  ): Promise<IssueLockOwnerState | null> {
    const [row] = await db
      .select({
        executionRunId: issues.executionRunId,
        checkoutRunId: issues.checkoutRunId,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
      .limit(1);
    return row ?? null;
  }

  // True when `expected` no longer describes the issue's committed lock/owner —
  // i.e. this sweep lost the race and must take no side effect. A vanished issue
  // counts as changed. `null`/`undefined` expectation means "no handover was
  // observed on this candidate", so nothing extra is enforced.
  async function issueLockOwnerStateChanged(
    issueId: string,
    expected: IssueLockOwnerState | null | undefined,
  ): Promise<boolean> {
    if (!expected) return false;
    const [fresh] = await db
      .select({
        executionRunId: issues.executionRunId,
        checkoutRunId: issues.checkoutRunId,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .limit(1);
    if (!fresh) return true;
    return !issueLockOwnerStateMatches(expected, fresh);
  }

  // Decide what a checkout-handover marker means for the issue it is scoped to.
  // Returns null when there is nothing to recover — either a live same-assignee
  // adopter holds the lock (continuity) or the issue vanished mid-sweep.
  // Otherwise returns the neutral-recovery descriptor: the marker run for
  // provenance, plus the lock/owner values to CAS every later mutation against.
  async function resolveCheckoutAdoptionHandover(
    issue: Pick<typeof issues.$inferSelect, "companyId" | "id">,
    handoverMarkerRun: NonNullable<LatestIssueRun>,
  ): Promise<AdoptionHandoverNeutralRecovery | null> {
    // BLO-19160 finding 2: resolve the adopter from the lock as it is NOW, not
    // as the candidate snapshot saw it before this loop began. Following stale
    // lock ids resolves the *previous* terminal owner while a live adopter holds
    // the current lock — a narrow-window re-entry into the exact BLO-18860
    // failure mode this whole path exists to prevent.
    const lockOwnerState = await readIssueLockOwnerState(issue.companyId, issue.id);
    if (!lockOwnerState) return null;

    const adoptingRun = await getCheckoutAdoptingRun(
      { companyId: issue.companyId, ...lockOwnerState },
      handoverMarkerRun,
    );
    // Compare against the assignee, not the sweep's `agentId`: adoption is only
    // ever performed by the assignee's own run (`adoptStaleCheckoutRun` requires
    // `assigneeAgentId = actor`), and on an `in_review` issue `agentId` is the
    // review participant instead.
    //
    // The adopter proves continuity only while it is LIVE. A terminal adopter
    // tells us nothing about this issue (see the caller), and so does the
    // successor-less case: `clearCheckoutRunIfTerminal` (services/issues.ts)
    // nulls BOTH lock columns once the adopter goes terminal, leaving no id to
    // resolve here — the ordinary cleanup sequence, not an anomaly.
    if (
      adoptingRun &&
      adoptingRun.agentId === lockOwnerState.assigneeAgentId &&
      !isTerminalIssueRun(adoptingRun)
    ) {
      return null;
    }
    return { markerRunId: handoverMarkerRun.id, lockOwnerState };
  }

  // Count the number of consecutive (most-recent-first) succeeded runs for
  // this issue whose livenessState is non-productive (plan_only,
  // empty_response, failed, or null). Stops counting at the first
  // productive run, the first non-succeeded run, or when the limit is hit.
  // Used by the no-op-loop detector to decide whether to escalate to
  // blocked instead of waking the agent again.
  //
  // 2026-05-25 BLO-7521: scope the lookback to runs created AFTER the
  // most recent `previousStatus=blocked` transition on this issue. A manual
  // operator unblock should give the agent a fresh window to make progress
  // before the no-op-loop detector re-blocks based on pre-unblock history.
  // Without the scope, the streak survives across reopens and re-blocks
  // within seconds of the operator flip — defeating the manual recovery
  // path entirely.
  async function getLatestUnblockedAt(
    companyId: string,
    issueId: string,
    { includeRouteWrites = false } = {},
  ): Promise<Date | null> {
    const details = activityLog.details;
    const byPreviousStatus = sql`${details} ->> 'previousStatus' = 'blocked'`;
    const [row] = await timePassPhase("candidate.getLatestUnblockedAt", () => db
      .select({ createdAt: activityLog.createdAt })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, issueId),
          eq(activityLog.action, "issue.updated"),
          // Routes log `_previous.status` or, for a comment reopen, `reopenedFrom`; the new status
          // must differ, because some writes on a blocked issue log it and leave it blocked.
          // shortcut: only the interaction cap reads these; widen the other gates in BLO-69028.
          includeRouteWrites
            ? or(byPreviousStatus, sql`coalesce(${details} -> '_previous' ->> 'status', ${details} ->> 'reopenedFrom') = 'blocked'
                and coalesce(${details} ->> 'status', ${details} -> 'patch' ->> 'status') <> 'blocked'`)
            : byPreviousStatus,
        ),
      )
      .orderBy(desc(activityLog.createdAt))
      .limit(1));
    return row?.createdAt ?? null;
  }

  // BLO-8050: shared gate for "operator just unblocked this issue, give the
  // agent a fresh sweep window before re-escalating based on pre-unblock
  // history." Returns true when the latest run predates (or coincides with)
  // the most recent operator unblock — meaning the failure evidence the
  // escalation branches would key off was already known when the operator
  // chose to unblock. Without this gate, `reconcileStrandedAssignedIssues`
  // re-flips the issue back to `blocked` on the next sweep using stale
  // latestRun state, defeating the manual recovery path. BLO-7521 added the
  // first instance of this gate for stranded-recovery-origin issues; BLO-8050
  // extended it to the branches it covered, and later work (e.g. the
  // BLO-31913 exhausted-handoff arm) has kept adding them one at a time.
  // A gate that matches must call `requeueAfterStaleUnblock`, never bare-skip:
  // a skip creates no newer run, so the gate would match forever (BLO-48133).
  //
  // No count is pinned here: two earlier revisions of this comment pinned one
  // ("all six escalation callsites"), both drifted, and that drift is how the
  // BLO-31913 arm shipped ungated. Ask the code instead. It takes TWO greps --
  // the must-be-gated set first, the is-gated set second, because an ungated
  // callsite is by construction invisible to the second one alone:
  //   grep -nE '= await escalate[A-Za-z]*\(\{' server/src/services/recovery/service.ts
  //   grep -nE 'if \(await latestRunPredatesLatestUnblock\(' server/src/services/recovery/service.ts
  // The first matches ALL THREE sweep escalation helpers --
  // `escalateStrandedAssignedIssue`, `escalateStrandedRecoveryIssueInPlace` and
  // `escalateZeroTokenStartupFailureIssue` -- not just the first. Neither grep
  // matches a comment line, so no self-match to subtract. One gate can cover more than one
  // callsite (the `in_progress` unsuccessful-terminal gate covers two), so the
  // counts are not expected to be equal -- compare per callsite.
  //
  // BLO-32819 audited every callsite. Each ungated one carries a
  // `BLO-32819 audit: DELIBERATELY UNGATED` comment stating why (present-tense
  // participant availability, or evidence already scoped to the unblock at its
  // query); every other one is gated. `grep -n 'BLO-32819 audit'` lists the
  // verdicts. When you add a callsite, gate it or write its own reason -- an
  // unexplained ungated callsite is a defect by default now, not "unreviewed".
  // The `in_progress` exhausted-handoff arm was one of six found defective; the
  // earlier claim that it was "not reachable by an unblock" was wrong, because
  // `getLatestUnblockedAt` above keys only on `previousStatus = 'blocked'` and
  // does not filter on the resulting status. External callers of
  // `.escalateStrandedAssignedIssue(` in `services/heartbeat.ts` are
  // event-driven (not sweep evidence) and out of this gate's scope.
  async function hasInPlaceRecoveryEscalationForRun(
    companyId: string,
    issueId: string,
    runId: string,
  ): Promise<boolean> {
    const [row] = await db
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, issueId),
          eq(activityLog.action, "issue.updated"),
          sql`${activityLog.details} ->> 'source' = 'recovery.reconcile_stranded_recovery_issue'`,
          sql`${activityLog.details} ->> 'latestRunId' = ${runId}`,
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  async function latestRunPredatesLatestUnblock(
    companyId: string,
    issueId: string,
    latestRun: LatestIssueRun,
  ): Promise<boolean> {
    const unblockedAt = await getLatestUnblockedAt(companyId, issueId);
    const latestRunCreatedAt = latestRun?.createdAt ?? null;
    return Boolean(unblockedAt && latestRunCreatedAt && latestRunCreatedAt <= unblockedAt);
  }

  // BLO-53712: `isExhaustedSuccessfulRunHandoff` reads only the corrective run's
  // contextSnapshot, which still says "exhausted handoff" after that same run
  // recorded its disposition (the PATCH route writes
  // `issue.successful_run_handoff_resolved`). With the default max of 1, every
  // corrective run reads as exhausted, so the reconciler escalated rows the
  // agent had already parked. The durable handoff activity row is the
  // authority: if the latest one is `resolved` and postdates the run, the
  // disposition the escalation would ask for already exists. Used on the `todo`
  // arm only: a row still `in_progress` when the run ends really has no
  // disposition, even if that run resolved earlier and then checked out again.
  async function successfulRunHandoffResolvedSince(
    companyId: string,
    issueId: string,
    latestRun: LatestIssueRun,
  ): Promise<boolean> {
    if (!latestRun?.createdAt) return false;
    const latest = await db
      .select({ action: activityLog.action, createdAt: activityLog.createdAt })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, issueId),
        inArray(activityLog.action, [
          "issue.successful_run_handoff_required",
          "issue.successful_run_handoff_resolved",
          "issue.successful_run_handoff_escalated",
        ]),
      ))
      .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    return latest?.action === "issue.successful_run_handoff_resolved"
      && latest.createdAt >= latestRun.createdAt;
  }

  async function countConsecutiveNonProductiveSuccessfulRuns(
    companyId: string,
    issueId: string,
    limit: number,
  ): Promise<number> {
    const unblockedAt = await getLatestUnblockedAt(companyId, issueId);
    const recent = await db
      .select({
        status: heartbeatRuns.status,
        livenessState: heartbeatRuns.livenessState,
        resultJson: heartbeatRuns.resultJson,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          unblockedAt ? gt(heartbeatRuns.createdAt, unblockedAt) : undefined,
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(Math.max(limit, 1));

    let count = 0;
    for (const run of recent) {
      if (run.status !== "succeeded") break;
      const livenessLooksProductive =
        run.livenessState === "advanced" ||
        run.livenessState === "completed" ||
        run.livenessState === "blocked" ||
        run.livenessState === "needs_followup";
      // 2026-05-06 BLO-3182 RCA: liveness was being marked `advanced` on
      // wake-and-exit runs because the agent fetched the inbox or read
      // a comment ("Run produced concrete action evidence: 1 activity
      // event(s)"). The actual result body said "No change. Exiting."
      // Override liveness as non-productive when the summary itself is
      // explicit about it -- a trivial API call ≠ progress.
      if (livenessLooksProductive && !runResultLooksLikeNoChangeExit(run.resultJson)) break;
      count += 1;
    }
    return count;
  }

  async function getLatestIssueRunForAgentStage(
    companyId: string,
    issueId: string,
    agentId: string,
    stageId: string,
  ): Promise<LatestIssueRun> {
    return db
      .select(LATEST_ISSUE_RUN_COLUMNS)
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          sql`coalesce(
            ${heartbeatRuns.contextSnapshot} -> 'executionStage' ->> 'stageId',
            ${heartbeatRuns.contextSnapshot} ->> 'currentStageId'
          ) = ${stageId}`,
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  async function summarizeRecentContinuationRetries(
    companyId: string,
    issueId: string,
    agentId: string,
    errorCodeToMatch: string | null,
    since: Date | null = null,
    interactionId: string | null = null,
    createdAfter: Date | null = null,
  ) {
    const rows = await db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        finishedAt: heartbeatRuns.finishedAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          // Drop unrelated runs so they cannot break an interaction chain's streak. A stale-unblock
          // requeue stays in: it carries no chain key, so it resets the count after an operator unblock.
          ...(interactionId
            ? [sql`(coalesce(
                ${heartbeatRuns.contextSnapshot} ->> 'continuationRecoveryInteractionId',
                case when ${heartbeatRuns.contextSnapshot} ->> 'source' = 'issue.interaction_continuation_recovery'
                  then ${heartbeatRuns.contextSnapshot} ->> 'interactionId' end
              ) = ${interactionId}
              or ${heartbeatRuns.contextSnapshot} ->> 'source' = 'issue.stale_unblock_recovery')`]
            : []),
          ...(since ? [or(gte(heartbeatRuns.createdAt, since), gte(heartbeatRuns.finishedAt, since))] : []),
          ...(createdAfter ? [gt(heartbeatRuns.createdAt, createdAfter)] : []),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(10);

    let consecutive = 0;
    let latestFinishedAt: Date | null = null;
    for (const row of rows) {
      const ctx = parseObject(row.contextSnapshot);
      const retryReason = readNonEmptyString(ctx.retryReason);
      // BLO-16182: count continuation-sweep AND in-reaper process_lost retries
      // toward one bounded budget (see isContinuationAttemptRetryReason). This
      // check runs BEFORE the errorCode-equality check below on purpose: a
      // `process_lost`-reason run returns false here for any non-`process_lost`
      // budget, fencing it out of another code's streak (cross-error leakage).
      // An interaction's own recovery chain has a dedicated key: heartbeat retries overwrite
      // `retryReason` and a coalesced wake overwrites `source`.
      if (
        interactionId
          ? (ctx.continuationRecoveryInteractionId ??
              // Rows queued before the key existed carry only `source`.
              (ctx.source === "issue.interaction_continuation_recovery" ? ctx.interactionId : null)) !== interactionId
          : !isContinuationAttemptRetryReason(retryReason, errorCodeToMatch)
      ) break;
      if (
        !UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
          row.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
        )
      ) {
        break;
      }

      const rowErrorCode = readNonEmptyString(row.errorCode);
      if (errorCodeToMatch !== rowErrorCode) {
        break;
      }

      consecutive += 1;
      if (latestFinishedAt === null) latestFinishedAt = row.finishedAt ?? null;
    }
    return { consecutive, latestFinishedAt };
  }

  // PEN-3636: the issue-id expressions and the non-issue, non-agent terms of the three
  // attendance predicates, factored out so the single-issue forms below and the windowed
  // batch in `readStrandedAttendanceWindow` cannot drift apart. A batched query that
  // silently loses a term answers "unattended" for real attendance — the harmful
  // direction — and no type or test would catch it, so the control has to be structural.
  // This is the same "by construction" argument `activePauseHoldPredicate` gives the
  // pause-hold prefilter: a new term lands on both call sites or on neither.
  //
  // Functions rather than constants so each query composes a fresh `SQL` node, and so the
  // JSONB key appears exactly once per predicate in this file.
  const heartbeatRunIssueIdExpr = () => sql<string>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
  const deferredExecutionWakeIssueIdExpr = () =>
    sql<string>`${agentWakeupRequests.payload} ->> 'issueId'`;
  const executionPathRunTerms = (companyId: string) =>
    and(
      eq(heartbeatRuns.companyId, companyId),
      inArray(heartbeatRuns.status, [...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES]),
    );
  const deferredExecutionWakeTerms = (companyId: string) =>
    and(
      eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
    );
  const pendingWakeInteractionTerms = (companyId: string, cutoff: Date) =>
    and(
      eq(issueThreadInteractions.companyId, companyId),
      eq(issueThreadInteractions.status, "pending"),
      inArray(issueThreadInteractions.continuationPolicy, ["wake_assignee", "wake_assignee_on_accept"]),
      gt(issueThreadInteractions.createdAt, cutoff),
    );

  async function hasActiveExecutionPath(companyId: string, issueId: string, agentId?: string | null) {
    const [run, deferredWake] = await Promise.all([
      db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(
          and(
            executionPathRunTerms(companyId),
            eq(heartbeatRunIssueIdExpr(), issueId),
            agentId ? eq(heartbeatRuns.agentId, agentId) : sql`true`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(
          and(
            deferredExecutionWakeTerms(companyId),
            eq(deferredExecutionWakeIssueIdExpr(), issueId),
            agentId ? eq(agentWakeupRequests.agentId, agentId) : sql`true`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);

    return Boolean(run || deferredWake);
  }

  /**
   * Whether the recorded return owner can actually be assigned work, and if not, why.
   *
   * Mirrors the route-layer `normalizeIssueAssigneeAgentReference` gate, but as a value
   * rather than a thrown HTTP error, so the drain can report a per-row reason instead of
   * aborting the batch. Handing work to a terminated or unapproved agent is how a hand-back
   * "succeeds" and still never converges.
   */
  async function resolveReturnOwnerEligibility(
    companyId: string,
    returnOwnerAgentId: string,
  ): Promise<{ assignable: boolean; reason: string }> {
    const companyAgents = await db
      .select({
        id: agents.id,
        companyId: agents.companyId,
        name: agents.name,
        status: agents.status,
        reportsTo: agents.reportsTo,
      })
      .from(agents)
      .where(eq(agents.companyId, companyId));
    const agent = companyAgents.find((row) => row.id === returnOwnerAgentId);
    if (!agent) return { assignable: false, reason: "not_found" };
    const eligibility = getAgentWorkEligibility({ agent, agents: companyAgents });
    return { assignable: eligibility.assignable, reason: eligibility.assignabilityReason };
  }

  /**
   * Positive evidence that an agent recently did real work — not merely that it is alive.
   *
   * `agents.lastHeartbeatAt` only proves the process ticked, and a no-op run still reports
   * `status: "succeeded"`, so both are satisfied by an agent that is accomplishing nothing.
   * `livenessState` is the classifier's verdict on whether the run advanced anything, which
   * is the signal the plan required in place of the dry run's liveness proxy.
   *
   * PEN-6735: THAT RATIONALE HOLDS FOR ONE OF THE TWO ACCEPTED STATES. `classifyRunLiveness`
   * returns `completed` from `if (issueStatus === "done" || issueStatus === "cancelled")`,
   * which short-circuits ABOVE the first consultation of `concreteEvidence` — so a succeeded
   * run that merely woke onto an already-terminal row is classified `completed` whether or
   * not it did anything. `advanced` requires concrete evidence, or useful output on a
   * plan-exempt task; `completed` is row-state-derived and requires neither.
   * Accepting both re-admitted exactly the no-op class `livenessState` was chosen to exclude,
   * and it does so in the fail-open direction: the row is handed back to an owner that has
   * not demonstrably recovered. The guard is therefore scoped to the `completed` arm.
   *
   * `lastUsefulActionAt` is a sound stand-in for `concreteEvidence` HERE, and only here,
   * because of what this predicate already selects. `classifyAndPersistRunLiveness` writes
   * `livenessState` and `lastUsefulActionAt` in a SINGLE `UPDATE`, from one classification
   * whose stamp is `concreteEvidence ? evidence.latestEvidenceAt : null` — so on every row
   * this query can match (`livenessState` is non-null by construction), the stamp is the
   * classifier's, not the in-run one, and `is not null` ⇒ `concreteEvidence`. The evidence
   * itself is collected from durable DB rows (comments, document revisions, work products,
   * workspace operations, activity, run events), never from adapter output, so the stamp is
   * adapter-independent on classified rows. It can only be stricter than `concreteEvidence`,
   * never looser: a run with evidence but a null `latestEvidenceAt` reads null and is
   * excluded, which is the safe direction for a gate that was failing open.
   *
   * The `coalesce` below is a separate question — RECENCY, not existence — and it stays.
   * It is what keeps the `advanced` arm honest for adapters (`opencode_k8s`) that never
   * write `lastUsefulActionAt` during the run: a bare `is not null` applied to the WHOLE
   * predicate would silently exclude those agents, which is why the new conjunct is inside
   * the `completed` arm rather than beside it.
   */
  async function hasPositiveRunEvidence(agentId: string, cutoff: Date): Promise<boolean> {
    // Bind the cutoff as an ISO string with an explicit cast: postgres.js cannot serialize a
    // Date passed into a raw `sql` template (it only accepts string/Buffer there), so a bare
    // `${cutoff}` throws ERR_INVALID_ARG_TYPE at bind time rather than returning a wrong row.
    const cutoffIso = cutoff.toISOString();
    const rows = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.agentId, agentId),
        eq(heartbeatRuns.status, "succeeded"),
        or(
          // Evidence-derived, or plan-exempt with useful output: `classifyRunLiveness`
          // returns `advanced` from `if (concreteEvidence)` AND from
          // `if (planExempt && usefulOutput)`. The second arm carries no concrete
          // evidence and so stamps a null `lastUsefulActionAt` — but it still requires
          // non-empty useful output, so it is not the no-op class this guard is for,
          // and a second term here would exclude every planning/document task.
          eq(heartbeatRuns.livenessState, "advanced"),
          // Row-state-derived: carries no evidence guarantee of its own, so require the
          // stamp the same classification wrote alongside it.
          and(
            eq(heartbeatRuns.livenessState, "completed"),
            isNotNull(heartbeatRuns.lastUsefulActionAt),
          ),
        ),
        sql`coalesce(${heartbeatRuns.lastUsefulActionAt}, ${heartbeatRuns.lastOutputAt}, ${heartbeatRuns.finishedAt}) > ${cutoffIso}::timestamptz`,
      ))
      .limit(1);
    return rows.length > 0;
  }

  /**
   * Whether a first-class `blocks` relation still holds this issue back. This is the
   * truthfulness precondition the resolve endpoint enforces for a `blocked` outcome
   * (`routes/issues.ts:8710`), duplicated here so the sweep path inherits it too.
   */
  async function hasUnresolvedFirstClassBlocker(issueId: string): Promise<boolean> {
    const rows = await db
      .select({ id: issueRelations.id })
      .from(issueRelations)
      .innerJoin(issues, eq(issues.id, issueRelations.issueId))
      .where(and(
        eq(issueRelations.type, "blocks"),
        eq(issueRelations.relatedIssueId, issueId),
        notInArray(issues.status, ["done", "cancelled"]),
      ))
      .limit(1);
    return rows.length > 0;
  }

  /**
   * BLO-22660: bounded on the same 24h threshold the liveness classifier uses, because this
   * is the remediation half of the belief that classifier encodes. These sweeps skip a row
   * when a wake card is pending; the classifier mints a finding once that card ages out. If
   * only one half aged, the overlap population (pending, wake policy, older than 24h) would
   * get a finding that every sweep then declined to act on.
   *
   * The `continuationPolicy` filter is not a substitute for ageing: a `wake_assignee` card
   * fires when it is *answered*, so a card nobody has answered in 32 days is precisely the
   * shape that never fires. `createdAt` is `notNull().defaultNow()`, so unlike the
   * classifier's in-memory input there is no missing-timestamp row for this to drop.
   */
  async function hasPendingWakeInteraction(companyId: string, issueId: string) {
    return db
      .select({ id: issueThreadInteractions.id })
      .from(issueThreadInteractions)
      .where(
        and(
          pendingWakeInteractionTerms(companyId, new Date(Date.now() - PENDING_INTERACTION_MAX_AGE_MS)),
          eq(issueThreadInteractions.issueId, issueId),
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  /**
   * The two predicates immediately above, asked for a whole window of issues at once.
   *
   * PEN-3636. Deliberately adjacent to `hasActiveExecutionPath` and
   * `hasPendingWakeInteraction`, and composed from the SAME shared terms, so the one
   * hazard of this change — a batched query drifting away from the single-issue one it
   * stands in for — is structural rather than something a reviewer has to re-derive.
   * The only thing that differs below is the issue-id predicate (`IN (...)` instead of
   * `=` — drizzle's `inArray` emits an expanded `IN` list, not `= ANY`) and the absence
   * of the agent filter, which is applied in memory instead.
   *
   * ⭐ The equivalence is exact, not approximate:
   *
   *   - The run and wake halves are unioned per issue, so membership of `agentIds` is
   *     exactly "(a run by this agent) OR (a deferred wake by this agent)" — the
   *     agent-scoped form — while `any` is "(any run) OR (any wake)" — the unfiltered
   *     form the single-issue version expresses as `agentId ? eq(...) : sql`true``.
   *     Doing the agent filter in memory is what lets ONE window serve both forms.
   *   - The interaction age cutoff is computed ONCE per window rather than once per
   *     candidate. The bound is 24 h; a few seconds of drift across one window cannot
   *     move a row across it.
   *
   * ⚠️ No `LIMIT`, and that is deliberate rather than an oversight: the single-issue
   * forms use `limit(1)` because they answer a boolean about one issue, and a `LIMIT`
   * here would silently truncate the window and return "unattended" for real
   * attendance — the harmful direction. The row counts are bounded in practice by the
   * narrowness of the predicates (three non-terminal run statuses; one wake status;
   * pending cards inside a 24 h window) over at most one window of issues, all of which
   * are by construction *stranded* candidates whose runs have already died.
   *
   * Both JSONB predicates hit the partial expression indexes on
   * `(company_id, (context_snapshot ->> 'issueId'))` (migrations 0077 and 0204); the
   * `IN (...)` widening keeps the same leading column and the same expression, so the
   * index remains usable.
   */
  async function readStrandedAttendanceWindow(
    companyId: string,
    issueIds: readonly string[],
  ): Promise<StrandedAttendanceWindow> {
    const ids = [...issueIds];
    if (ids.length === 0) {
      return { executionPath: new Map(), pendingWakeInteractionIssueIds: new Set() };
    }
    const interactionCutoff = new Date(Date.now() - PENDING_INTERACTION_MAX_AGE_MS);
    const [runRows, deferredWakeRows, interactionRows] = await Promise.all([
      db
        .select({ issueId: heartbeatRunIssueIdExpr(), agentId: heartbeatRuns.agentId })
        .from(heartbeatRuns)
        .where(
          and(
            executionPathRunTerms(companyId),
            inArray(heartbeatRunIssueIdExpr(), ids),
          ),
        ),
      db
        .select({
          issueId: deferredExecutionWakeIssueIdExpr(),
          agentId: agentWakeupRequests.agentId,
        })
        .from(agentWakeupRequests)
        .where(
          and(
            deferredExecutionWakeTerms(companyId),
            inArray(deferredExecutionWakeIssueIdExpr(), ids),
          ),
        ),
      db
        .select({ issueId: issueThreadInteractions.issueId })
        .from(issueThreadInteractions)
        .where(
          and(
            pendingWakeInteractionTerms(companyId, interactionCutoff),
            inArray(issueThreadInteractions.issueId, ids),
          ),
        ),
    ]);

    const executionPath = new Map<string, IssueAttendanceEvidence & { agentIds: Set<string> }>();
    const note = (issueId: string | null, agentId: string | null) => {
      // A row whose JSONB key is absent cannot match any requested id, so it is dropped
      // rather than recorded under a falsy key — the same rows the single-issue form's
      // equality would never have returned.
      if (!issueId) return;
      let evidence = executionPath.get(issueId);
      if (!evidence) {
        evidence = { any: false, agentIds: new Set<string>() };
        executionPath.set(issueId, evidence);
      }
      evidence.any = true;
      if (agentId) evidence.agentIds.add(agentId);
    };
    for (const row of runRows) note(row.issueId, row.agentId);
    for (const row of deferredWakeRows) note(row.issueId, row.agentId);

    return {
      executionPath,
      pendingWakeInteractionIssueIds: new Set(interactionRows.map((row) => row.issueId)),
    };
  }

  // Handed out immediately after the three are defined, so a predicate added to this
  // trio later is in scope here. ⚠️ That adjacency alone does NOT make its absence from
  // the equivalence test a compile error: the matrix reaches these by destructuring
  // named fields, and destructuring a subset stays legal TypeScript however wide this
  // object grows. The enforcement lives in the TEST —
  // `recovery-stranded-attendance-batch.test.ts` pins the key set with
  // `satisfies Record<keyof AttendancePredicates, true>`, so a fourth predicate added
  // here fails `tsc` there until the matrix covers it. Adding one here without a line
  // there is the silent gap; that literal is what closes it.
  // Production leaves this unset; see the field's doc.
  deps.attendancePredicatesForTest?.({
    hasActiveExecutionPath,
    hasPendingWakeInteraction,
    readStrandedAttendanceWindow,
  });

  // PEN-3352: named rather than three adjacent bare `number` positionals. The three
  // graces differ by more than an order of magnitude (6h / 7d / 14d) and a transposition
  // between them is type-silent — it would surface only as a subtly wrong seizure window,
  // which is the hardest kind of defect to attribute in this sweep. The fourth addition
  // to this signature is the moment to make that unrepresentable.
  type DurableWaitGraces = {
    monitor: number;
    openPullRequest: number;
    pendingBoardApproval: number;
  };

  async function hasPersistedDurableWaitPath(
    issue: typeof issues.$inferSelect,
    graces: DurableWaitGraces,
  ) {
    // BLO-24782: this used to be `if (issue.monitorNextCheckAt) return true`, which
    // accepted a check instant already in the past. That was not simply a looser
    // reading than `hasActiveMonitorPath` -- neither predicate was a subset of the
    // other, because the old form was also *tighter* for a null check instant with a
    // recent trigger, which `hasActiveMonitorPath` accepts and this rejected. So the
    // two genuinely disagreed in both directions about the same monitor. Delegating
    // makes that divergence unrepresentable rather than merely tested for: there is now
    // one definition of "the monitor is still a live wake path", and it is bounded.
    if (hasActiveMonitorPath(issue, graces.monitor)) return true;

    if (await hasOpenPullRequestWakePath(issue, graces.openPullRequest)) return true;

    if (await hasPendingBoardApprovalWakePath(issue, graces.pendingBoardApproval)) return true;

    return db
      .select({ id: issueRelations.issueId })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(
        and(
          eq(issueRelations.companyId, issue.companyId),
          eq(issueRelations.relatedIssueId, issue.id),
          eq(issueRelations.type, "blocks"),
          eq(issues.companyId, issue.companyId),
          notInArray(issues.status, ["done", "cancelled"]),
          isNull(issues.hiddenAt),
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  /**
   * Whether an open GitHub PR recorded against this issue still constitutes an automatic
   * path back to life.
   *
   * PEN-2791. Before this, the sweep counted five attendance paths -- a live run, a
   * deferred execution wake, a pending wake interaction, an active monitor, and an
   * unresolved blocker -- and **none of them was an external event wake**. That omission
   * was not neutral: it put the convergence guard and the strandedness predicate in
   * direct contradiction. The guard's whole job, on a gate it cannot move, is to stop
   * re-arming and clear `monitorNextCheckAt` (`clearReason: trigger_stalled`); for an
   * issue with no blockers that column WAS the only durable path, so the guard firing
   * correctly is precisely what made the row eligible for seizure. An assignee reasoning
   * correctly about when not to poll was the assignee most likely to lose its issue.
   *
   * Reported on PEN-2370 (2026-09-01): a `stranded_assigned_issue` action moved a
   * `critical` security row from `in_progress` to `blocked` and unassigned its owner,
   * with an evidence block naming no fault at all -- `latestRunStatus: succeeded`,
   * `latestRunErrorCode: null`, `infraClassCause: false` -- i.e. it fired on the ABSENCE
   * of a counted path rather than on anything going wrong. The owner heartbeated ~2.5
   * minutes later. Those action-record details are the filer's, quoted from the issue;
   * the recovery-action API is not readable from an agent seat, so they were not
   * re-measured here.
   *
   * What WAS re-measured directly, and is the load-bearing half: at that instant the row
   * carried two `ready_for_review` PR work products (`Blockcast/paperclip#1583`,
   * `#1581`), written by the same webhook that had already woken that owner from those
   * PRs earlier the same day, and its monitor was cleared (`monitorNextCheckAt: null`,
   * `monitorAttemptCount: 8`). The evidence of attendance was on the row, in an indexed
   * table, and nothing read it.
   *
   * Scoped to webhook-written rows by metadata source and system source-trust, mirroring
   * the reverse lookup in `routes/github-webhook.ts`. This is the point of the predicate
   * rather than defensive filtering: only a row the webhook itself wrote is evidence
   * that the webhook will fire again. A hand-created PR work product (which the partial
   * unique index explicitly allows) says someone typed a URL, which predicts no wake at
   * all.
   *
   * Consulted on the succeeded-run gate, where the sweep is reasoning from absence of
   * evidence, and -- since BLO-32679 -- on one narrow slice of the failed arm. The
   * general rule still holds: the failed/nonretryable arms escalate on positive evidence
   * that something broke, and an open PR does not refute that, so widening this to the
   * whole failed arm would suppress recovery from real faults.
   *
   * The slice that is exempt is runs that never reached a model call (`isInfraFailureRun`).
   * The gate's real premise is not "a run failed" but "a turn was interrupted, so intent
   * is unknown" -- and the danger case is that the interrupted work was precisely what
   * would have moved the PR, leaving a wake that never arrives. A run that never started
   * interrupted nothing: the last real state is whatever the previous run left, and if
   * that was a fresh open PR it is still evidence. So the premise is false for that
   * subset and true everywhere else.
   *
   * BLO-32679 measured the cost of the original scoping, and the numbers are recorded
   * here rather than left to be re-derived. Company `aaced805`, 2026-09-08, 70 live
   * `stranded_assigned_issue` actions on one assignee: `latestRun` had failed on **70 of
   * 70**, so nothing in the live population could reach this predicate, and **38 of those
   * 70** were on rows carrying a fresh webhook-written open PR -- i.e. rows this
   * predicate would have exempted had it been asked. `job_failed`
   * (`BackoffLimitExceeded`) is frequently the sweep's OWN `issue_continuation_needed`
   * retry giving up, so the sweep can supply the disqualifier that voids the exemption.
   *
   * Re-measured 2026-09-16 on the predicate that actually gates the exemption rather than
   * on error codes: of 71 live actions, **70 never executed** (21 with an explicit
   * zero-token usage blob, 49 inferred from null usage with logs at most 4,738 bytes
   * against a 200,000 ceiling) and exactly **1 had executed** -- 6,531 input + 3,983
   * output tokens under an `adapter_failed` code. That one row is why this is keyed on
   * `isInfraFailureRun` and not on the error code: every code in the population appears
   * in `ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES`, so a code test would have exempted a
   * genuinely interrupted turn.
   *
   * Bounded on `updatedAt` because an open PR proves a wake arrives when the PR next
   * MOVES, not that one arrives on a schedule -- see `openPullRequestAttendanceGraceMs`
   * for why the bound is days rather than the monitor's hours, and why it must exist.
   */
  /**
   * The clauses that make an `issue_work_products` row evidence that a webhook wake will
   * still arrive — the single definition of "open PR attendance", shared by the two gates
   * that consult it.
   *
   * Extracted by PEN-3198, which added the second consumer. Both gates ask exactly the
   * same question and must not answer it differently: the stranded-assigned-issue sweep
   * (`hasOpenPullRequestWakePath`) and the issue-graph liveness classifier's
   * `in_review_without_action_path`. Duplicating seven clauses across two call sites is
   * how they drift, and a drift here is silent in the dangerous direction — one gate
   * suppressing while the other escalates reads as flapping, not as a bug.
   *
   * `freshSinceIso` is passed rather than derived so a single pass bounds every row it
   * classifies against ONE instant. Bound as an ISO string with an explicit cast:
   * postgres.js cannot serialize a Date interpolated into a raw `sql` fragment and throws
   * ERR_INVALID_ARG_TYPE at bind time. Same hazard as `hasPositiveRunEvidence` and the
   * work-product upsert, both of which were bitten by it.
   *
   * `issueIdentifierSql` is the OWNER-NARROWING clause and is not optional (BLO-38061).
   * It is a parameter rather than a filter applied by one caller precisely so that adding
   * a third consumer cannot silently reintroduce the assignee-agnostic read: the type
   * checker makes supplying it unavoidable. Callers pass a bound value where the issue is
   * already in hand, or the `issues.identifier` column where the pass classifies many rows
   * at once.
   *
   * Why it must exist at all. Until BLO-38061 this predicate treated ANY open PR row on
   * an issue as proof a wake would arrive, on the premise recorded (and now falsified) in
   * `hasPendingBoardApprovalWakePath`'s docblock below:
   *
   *     "`hasOpenPullRequestWakePath` can be assignee-agnostic: whoever holds the row is
   *      by construction the actor the webhook will wake."
   *
   * A PR work product is written for EVERY issue the PR references, deliberately — the row
   * is evidence about the PR, not a wake. The wake is owner-narrowed:
   * `routes/github-webhook.ts` resolves `owning = context.owningIdentifiers ?? []`, drops
   * the author wake entirely with `suppressionReason: "no_owning_reference"` when that set
   * is empty, and otherwise keeps only `matched.filter((m) => owning.includes(m.identifier))`.
   * So a row whose PR merely MENTIONS it was exempted from seizure while no webhook would
   * ever wake it — a silent strand, the same failure direction BLO-32679 produced from the
   * opposite side.
   *
   * Measured on company `aaced805` 2026-09-29, one agent's lane, work products read per
   * issue from `GET /api/issues/{id}/work-products` with the predicate applied exactly as
   * written here. As filed (494 inbox rows): 116 satisfied every other clause, 82 (71%)
   * genuinely owned, 34 (29%) not. Re-measured the same day over all 637 rows in the
   * sweep's candidate statuses plus `blocked`, 637/637 read with no fetch failures: 125
   * eligible, 81 still exempt, **44 lose the exemption**. Of those 44, 13 are `blocked` —
   * not in `STRANDED_ASSIGNED_ISSUE_STATUSES`, so they are not sweep candidates and cannot
   * be seized — and 3 of the rest carry a live run, future monitor, or scheduled retry.
   * The seizure delta on that lane is therefore **28** (26 `todo`, 2 `in_review`), and it
   * is an UPPER BOUND: the sweep's remaining gates (run status, recent visible progress,
   * blockers) are evaluated afterwards and only ever subtract.
   *
   * ⚠️ Read that 28 honestly rather than as 28 rescued strands. 26 of them are `todo`,
   * and a `todo` row with an assignee is still returned by `paperclipInboxLite`, so it is
   * reachable by its owner's next heartbeat — it was never dark in the way an
   * `in_progress` row with no run is. The defect this fixes is that the predicate asserted
   * something false, and the honest benefit is concentrated in the `in_progress` and
   * `in_review` rows, not in the `todo` bulk.
   *
   * THE NULL ARM IS LOAD-BEARING AND DEFAULTS TO EXEMPT. `owningIdentifiers` is absent on
   * rows written before the field existed, and absence is evidence of nothing; seizing on
   * it is the same reasoning-from-absence error BLO-32679 was filed about. An empty ARRAY
   * is the opposite — authoritative, the PR named no owner in its branch, title, or
   * labeled body — and does not exempt. `jsonb_typeof` is what keeps those two apart;
   * `coalesce(..., 'null')` is required because the operator yields SQL NULL for an absent
   * key, which would otherwise make the whole disjunct NULL rather than true.
   *
   * A NULL `issues.identifier` also exempts, for the same reason: with no identifier there
   * is nothing to test membership against, so non-ownership is unproven. Note this is the
   * OPPOSITE default to `pullRequestOwnsIssue` in productivity-review.ts, which returns
   * false for a null identifier — deliberately, because there withholding the answer
   * withholds a progress signal, and here withholding it takes an issue from its owner.
   *
   * ⚠️ `::text` on the null test is REQUIRED, not stylistic. A bare `$n is null` gives the
   * planner no type context and postgres rejects the whole statement with
   * `could not determine data type of parameter $n` — the same family as the
   * `freshSinceIso` cast above. It fails in the worst possible way here: the sweep catches
   * per-candidate errors into `reconcileErrors`, so a throwing predicate yields
   * `escalated: 0`, which is indistinguishable from a deliberate exemption. Measured while
   * writing this: every candidate threw and two exemption tests passed regardless. The
   * fixture asserts `reconcileErrors === 0` for that reason.
   */
  function openPullRequestWakePathConditions(freshSinceIso: string, issueIdentifierSql: SQL) {
    return [
      eq(issueWorkProducts.provider, "github"),
      eq(issueWorkProducts.type, "pull_request"),
      inArray(issueWorkProducts.status, [...OPEN_PULL_REQUEST_WORK_PRODUCT_STATUSES]),
      sql`${issueWorkProducts.metadata}->>'source' = ${PULL_REQUEST_WORK_PRODUCT_METADATA_SOURCE}`,
      sql`${issueWorkProducts.sourceTrust}->>'promotedByActorType' = 'system'`,
      sql`${issueWorkProducts.sourceTrust}->>'promotedByActorId' = ${PULL_REQUEST_WORK_PRODUCT_SOURCE_TRUST_ACTOR_ID}`,
      sql`${issueWorkProducts.updatedAt} > ${freshSinceIso}::timestamptz`,
      sql`(
        ${issueIdentifierSql}::text is null
        or coalesce(jsonb_typeof(${issueWorkProducts.metadata}->'owningIdentifiers'), 'null') <> 'array'
        or ${issueWorkProducts.metadata}->'owningIdentifiers' @> to_jsonb(${issueIdentifierSql}::text)
      )`,
    ];
  }

  async function hasOpenPullRequestWakePath(
    issue: typeof issues.$inferSelect,
    graceMs: number,
  ) {
    const freshSinceIso = new Date(Date.now() - graceMs).toISOString();
    return db
      .select({ id: issueWorkProducts.id })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, issue.companyId),
          eq(issueWorkProducts.issueId, issue.id),
          ...openPullRequestWakePathConditions(freshSinceIso, sql`${issue.identifier}`),
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  /**
   * Whether a PENDING board approval linked to this issue still constitutes an automatic
   * path back to life FOR THIS ISSUE'S ASSIGNEE.
   *
   * PEN-3352, filed against PEN-2791's omission. A board card awaiting a human is the
   * same class of object as an open PR awaiting a merge press — the normal resting state
   * of correct work, on a queue measured in days — and it was the one such class with no
   * durable path here. The consequence is the one written on `hasOpenPullRequestWakePath`
   * above: the convergence guard's whole job, against a gate it cannot move, is to stop
   * re-arming and clear `monitorNextCheckAt`, so on a row whose only gate is a board card
   * the guard behaving correctly is precisely what made the row seizable.
   *
   * Live instance PEN-2727: seized 2026-09-17T12:56:20Z as `stranded_assigned_issue` with
   * `latestRunStatus: succeeded` and `latestRunErrorCode: null` — fired on the absence of
   * a counted path, not on a fault — while linked to pending approval `71e27d35`.
   *
   * ⚠️ The clause that makes this NOT a copy of the PR predicate, and the reason it must
   * not be written as one. The two wakes have different targets:
   *
   *   - `github-webhook.ts` wakes `effectiveAssigneeAgentId` — the ISSUE'S ASSIGNEE, but
   *     only for the issues the PR OWNS. ⚠️ This bullet used to read "so
   *     `hasOpenPullRequestWakePath` can be assignee-agnostic: whoever holds the row is by
   *     construction the actor the webhook will wake." That premise was false and
   *     BLO-38061 falsified it: the PR row exists on every issue the PR references, while
   *     the author wake is filtered to `owning`. The distinction below still stands — the
   *     two wakes do have different targets — but the PR side is now narrowed too, by
   *     recorded owner rather than by assignee. See `openPullRequestWakePathConditions`.
   *   - `approval-resolution.ts` wakes `approval.requestedByAgentId` — the REQUESTER, who
   *     need not hold the row and frequently does not.
   *
   * Measured 2026-09-17 across all 17 pending approvals in the reference company: of 20
   * linked (approval, issue) pairs, **8 had requester != assignee**. Without the equality
   * clause this disjunct would suppress seizure on rows whose decision wake lands on a
   * different agent entirely — protecting them from recovery while leaving them genuinely
   * dark, which is a strictly worse failure than the one being fixed. PEN-2727 itself is
   * such a pair today (requester Cfo, assignee Ceo, following the seizure that moved it),
   * so the motivating row is deliberately NOT exempted by this predicate until its
   * assignee and its requester are the same agent again. The repair for that shape is to
   * put the row back with the agent who filed the card, not to widen this.
   *
   * `requestedByAgentId IS NOT NULL` is load-bearing for the same reason the PR path
   * insists on webhook provenance: `queueRequesterWake` returns immediately without a
   * requester agent, so a board-filed or system-filed card (every
   * `budget_override_required` row) predicts no wake at all. A human-filed card says a
   * human is waiting, which is not the same claim as an agent being woken.
   *
   * Scoped to `pending` ONLY, deliberately excluding `revision_requested` even though the
   * issue-graph liveness classifier counts both. There the question is "does anything own
   * the next action", and a revision request is owned — by the requester. Here the
   * question is "will an external event wake this agent", and the board has already
   * answered: the next move is the requester resubmitting, which is the assignee acting,
   * not an event arriving. Counting it would credit a wake that has already been spent.
   *
   * The other half of that story is the resubmission, and it is why the grace is bounded
   * on `PENDING_SINCE` rather than on `createdAt`: when the requester does resubmit, the
   * row returns to `pending` and a fresh board decision is owed again.
   * Bounding on `createdAt` alone would date that live wait from the original filing, so
   * a card filed on day 0 and resubmitted on day 20 reports no path and is seizable while
   * a genuine decision is still coming.
   *
   * ⚠ `updatedAt` WAS safe to read here on the strength of a survey that has since gone
   * stale (PEN-5818). That survey — `grep -rn 'update(approvals)' server/src
   * --include='*.ts' | grep -v __tests__`, re-runnable rather than asserted — returned
   * eleven sites, of which exactly one left a row `pending` while touching `updatedAt`:
   * `resubmit` (`services/approvals.ts`). It now returns TWELVE and TWO qualify: the
   * in-place payload correction (`updatePayload`, same file) sets `updatedAt` under a
   * `status = 'pending'` guard. `addComment` still writes `approval_comments` only, the
   * column still has no `$onUpdate` and no trigger, and `services/agents.ts` is still the
   * nearest miss, harmless only because it does not set `updatedAt`.
   *
   * The consequence HERE WAS the over-exemption direction `config.ts` predicted: a card
   * whose payload was corrected in place reported a live wake path for up to the full
   * grace, so its issue stayed unattended on the strength of a decision that might not be
   * coming. That is the safer of the two directions and it was still wrong.
   *
   * FIXED IN PEN-6322 by the predicate below: it now bounds on `PENDING_SINCE`,
   * which consults `payload_edited_at` and so dates an in-place correction from the
   * card's FILING. `PENDING_SINCE` is IMPORTED from `approval-queue-metrics.ts`, never
   * re-derived here — the defect being fixed was two readers of one column disagreeing
   * about what it meant, so a second hand-written copy of the discriminator is that same
   * drift waiting to recur.
   *
   * WHAT THE TEST HOLDS, AND WHAT IT DOES NOT. `issue-recovery-actions.test.ts` drives
   * the real `updatePayload` writer against THIS predicate and asserts the row IS seized
   * ("stops believing a stale-filed approval that was only corrected IN PLACE"), with
   * the resubmit exemption asserted beside it. That pins the EXISTING writer and
   * `PENDING_SINCE`'s discriminator: a regression in either goes red.
   *
   * It does NOT catch a NEW writer, and the survey above is STILL the control for that
   * case. The test names `updatePayload` rather than enumerating `update(approvals)`
   * sites, and a writer that moves `updatedAt` WITHOUT setting `payloadEditedAt` falls
   * through `PENDING_SINCE`'s `else` to `greatest(created_at, updated_at)` and widens
   * this exemption exactly as before — the "nearest miss" shape `config.ts` names.
   * So re-run the survey rather than trusting the count in the paragraph above, which
   * remains a measurement with a date on it. See `pendingBoardApprovalAttendanceGraceMs`
   * for the measured decision-latency distribution behind the 14d default.
   */
  async function hasPendingBoardApprovalWakePath(
    issue: typeof issues.$inferSelect,
    graceMs: number,
  ) {
    // An unassigned row has no assignee for the decision wake to reach, and is not the
    // stranded-ASSIGNED population in any case. Returning early keeps the SQL's equality
    // clause from having to express "null equals null is not a match".
    if (!issue.assigneeAgentId) return false;
    const filedSinceIso = new Date(Date.now() - graceMs).toISOString();
    return db
      .select({ approvalId: issueApprovals.approvalId })
      .from(issueApprovals)
      .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
      .where(
        and(
          eq(issueApprovals.companyId, issue.companyId),
          eq(issueApprovals.issueId, issue.id),
          eq(approvals.companyId, issue.companyId),
          eq(approvals.status, "pending"),
          eq(approvals.requestedByAgentId, issue.assigneeAgentId),
          // PEN-6322: `updated_at` on a pending row means "resubmitted" OR "payload
          // corrected in place", and only the first is a fresh board-owned wait.
          // Reading an in-place correction as a resubmission OVER-EXEMPTS here: it
          // reports a live decision wake for up to the full grace on a card whose
          // decision may not be coming, so the issue stays unattended.
          //
          // IMPORTED, not re-derived. The defect this fixes was two readers of the same
          // column disagreeing about what it meant, so a hand-copied discriminator is
          // that same drift waiting to recur -- sharing the expression makes a future
          // change land in both readers by construction.
          sql`(${PENDING_SINCE}) > ${filedSinceIso}::timestamptz`,
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  async function hasQueuedIssueWake(companyId: string, issueId: string, agentId?: string | null) {
    return db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          eq(agentWakeupRequests.status, "queued"),
          sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
          agentId ? eq(agentWakeupRequests.agentId, agentId) : sql`true`,
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  // PEN-4006: an action's wall-clock horizon must not retire the action while the
  // wake it is meant to bound is still queued, parked for retry, or running. The
  // recovery action id is the stable correlation key written into the run context.
  async function hasPendingRecoveryWakeRun(actionId: string) {
    const rows = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(
        sql`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId' = ${actionId}`,
        inArray(heartbeatRuns.status, [...PENDING_RECOVERY_WAKE_RUN_STATUSES]),
      ))
      .limit(1);
    return Boolean(rows[0]);
  }

  async function hasQueuedExecutionReviewParticipantRecoveryWake(
    companyId: string,
    issueId: string,
    participantAgentId: string,
    stageId: string,
  ) {
    return db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          eq(agentWakeupRequests.agentId, participantAgentId),
          eq(agentWakeupRequests.status, "queued"),
          eq(agentWakeupRequests.reason, EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON),
          sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
          sql`coalesce(
            ${agentWakeupRequests.payload} ->> 'currentStageId',
            ${agentWakeupRequests.payload} -> 'executionStage' ->> 'stageId'
          ) = ${stageId}`,
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  async function latestDependencyReadinessTransitionAt(companyId: string, blockerIssueIds: string[]) {
    const uniqueBlockerIssueIds = [...new Set(blockerIssueIds.filter(Boolean))];
    if (uniqueBlockerIssueIds.length === 0) return null;
    const blockerRows = await db
      .select({
        id: issues.id,
        completedAt: issues.completedAt,
        executionWorkspaceId: issues.executionWorkspaceId,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          inArray(issues.id, uniqueBlockerIssueIds),
          eq(issues.status, "done"),
        ),
      )
      .then((rows) => rows);

    const readyAtByBlocker = new Map<string, Date | null>(
      blockerRows.map((row) => [row.id, row.completedAt ?? null]),
    );
    const blockerWorkspacePairs = blockerRows.flatMap((row) =>
      row.executionWorkspaceId
        ? [{ blockerIssueId: row.id, executionWorkspaceId: row.executionWorkspaceId }]
        : []
    );

    if (blockerWorkspacePairs.length > 0) {
      const blockerWorkspaceKeys = new Set(
        blockerWorkspacePairs.map((pair) => `${pair.blockerIssueId}:${pair.executionWorkspaceId}`),
      );
      const executionWorkspaceIds = [
        ...new Set(blockerWorkspacePairs.map((pair) => pair.executionWorkspaceId)),
      ];
      const finalizeRows = await db
        .select({
          issueId: workspaceOperations.issueId,
          executionWorkspaceId: workspaceOperations.executionWorkspaceId,
          finishedAt: workspaceOperations.finishedAt,
          startedAt: workspaceOperations.startedAt,
        })
        .from(workspaceOperations)
        .where(
          and(
            eq(workspaceOperations.companyId, companyId),
            inArray(workspaceOperations.executionWorkspaceId, executionWorkspaceIds),
            eq(workspaceOperations.phase, "workspace_finalize"),
            eq(workspaceOperations.status, "succeeded"),
            or(inArray(workspaceOperations.issueId, uniqueBlockerIssueIds), isNull(workspaceOperations.issueId)),
          ),
        );

      const latestAttributedByBlockerWorkspace = new Map<string, Date>();
      const latestUnattributedByWorkspace = new Map<string, Date>();
      for (const row of finalizeRows) {
        if (!row.executionWorkspaceId) continue;
        // A successful finalization restores readiness when it completes, not
        // when it begins. Keep `startedAt` only as a compatibility fallback for
        // legacy succeeded rows that predate (or failed to persist) `finishedAt`.
        const finalizedAt = row.finishedAt ?? row.startedAt;
        if (row.issueId) {
          const key = `${row.issueId}:${row.executionWorkspaceId}`;
          if (!blockerWorkspaceKeys.has(key)) continue;
          const current = latestAttributedByBlockerWorkspace.get(key);
          if (!current || finalizedAt > current) latestAttributedByBlockerWorkspace.set(key, finalizedAt);
          continue;
        }
        const current = latestUnattributedByWorkspace.get(row.executionWorkspaceId);
        if (!current || finalizedAt > current) latestUnattributedByWorkspace.set(row.executionWorkspaceId, finalizedAt);
      }

      for (const pair of blockerWorkspacePairs) {
        const finalizedAt = latestAttributedByBlockerWorkspace.get(`${pair.blockerIssueId}:${pair.executionWorkspaceId}`)
          ?? latestUnattributedByWorkspace.get(pair.executionWorkspaceId)
          ?? null;
        if (!finalizedAt) continue;
        const current = readyAtByBlocker.get(pair.blockerIssueId) ?? null;
        if (!current || finalizedAt > current) readyAtByBlocker.set(pair.blockerIssueId, finalizedAt);
      }
    }

    let latestReadyAt: Date | null = null;
    for (const readyAt of readyAtByBlocker.values()) {
      if (readyAt && (!latestReadyAt || readyAt > latestReadyAt)) latestReadyAt = readyAt;
    }
    return latestReadyAt;
  }

  function isWithinDependencyResolvedWakeGrace(completedAt: Date | null, now = new Date()) {
    return completedAt !== null && now.getTime() - completedAt.getTime() < DEPENDENCY_RESOLVED_WAKE_GRACE_MS;
  }

  async function hasObservableDependencyResolvedWakePath(input: {
    issue: typeof issues.$inferSelect;
    blockerIssueIds: string[];
  }) {
    const blockerIssueIds = [...new Set(input.blockerIssueIds.filter(Boolean))];
    const assigneeAgentId = input.issue.assigneeAgentId;
    if (!assigneeAgentId || blockerIssueIds.length === 0) return false;
    const idempotencyKeys = blockerIssueIds.map((blockerIssueId) =>
      buildIssueBlockersResolvedWakeIdempotencyKey({
        dependentIssueId: input.issue.id,
        resolvedBlockerIssueId: blockerIssueId,
      })
    );
    const existingWake = await findExistingIssueBlockersResolvedWakeForAnyKey(db, {
      companyId: input.issue.companyId,
      idempotencyKeys,
    });
    if (existingWake && LIVE_ISSUE_BLOCKERS_RESOLVED_WAKE_STATUSES.has(existingWake.status)) return true;

    const [activeExecutionPath, queuedIssueWake, pendingWakeInteraction] = await Promise.all([
      hasActiveExecutionPath(input.issue.companyId, input.issue.id, assigneeAgentId),
      hasQueuedIssueWake(input.issue.companyId, input.issue.id, assigneeAgentId),
      hasPendingWakeInteraction(input.issue.companyId, input.issue.id),
    ]);
    return activeExecutionPath || queuedIssueWake || pendingWakeInteraction;
  }

  async function getLatestAcceptedContinuationInteraction(companyId: string, issueId: string) {
    const latest = await db
      .select({
        id: issueThreadInteractions.id,
        kind: issueThreadInteractions.kind,
        status: issueThreadInteractions.status,
        continuationPolicy: issueThreadInteractions.continuationPolicy,
        sourceRunId: issueThreadInteractions.sourceRunId,
        resolvedAt: issueThreadInteractions.resolvedAt,
        updatedAt: issueThreadInteractions.updatedAt,
      })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, companyId),
          eq(issueThreadInteractions.issueId, issueId),
          eq(issueThreadInteractions.status, "accepted"),
          inArray(issueThreadInteractions.continuationPolicy, ["wake_assignee", "wake_assignee_on_accept"]),
        ),
      )
      .orderBy(desc(sql`coalesce(${issueThreadInteractions.resolvedAt}, ${issueThreadInteractions.updatedAt})`), desc(issueThreadInteractions.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!latest) return null;
    // BLO-67760: the run drops a voided plan approval, so no run is ever recorded under its id and
    // replaying it would never stop.
    const voided = await findStandingPlanRejection(db, companyId, issueId);
    return voided?.has(latest.id) ? null : latest;
  }

  async function hasSuccessfulIssueRunSince(
    companyId: string,
    issueId: string,
    since: Date,
    interactionId?: string | null,
  ) {
    return db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.status, "succeeded"),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          interactionId
            ? sql`${heartbeatRuns.contextSnapshot} ->> 'interactionId' = ${interactionId}`
            : sql`true`,
          or(gte(heartbeatRuns.createdAt, since), gte(heartbeatRuns.finishedAt, since)),
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  async function getLatestIssueRunSince(
    companyId: string,
    issueId: string,
    since: Date,
    interactionId: string,
  ): Promise<LatestIssueRun> {
    return db
      .select(LATEST_ISSUE_RUN_COLUMNS)
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          sql`${heartbeatRuns.contextSnapshot} ->> 'interactionId' = ${interactionId}`,
          or(gte(heartbeatRuns.createdAt, since), gte(heartbeatRuns.finishedAt, since)),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  // GGU-809: visible-progress signal for stranded-recovery escalation guard.
  // Returns true if the assignee posted a comment, OR any attachment was added
  // to the issue, within `windowMs`. Used to suppress false-positive recovery
  // issues for batch workflows that genuinely advance every heartbeat.
  async function hasRecentVisibleProgress(
    companyId: string,
    issueId: string,
    assigneeAgentId: string,
    windowMs: number,
  ) {
    const since = new Date(Date.now() - windowMs);
    const [comment, attachment] = await Promise.all([
      db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(
          and(
            eq(issueComments.companyId, companyId),
            eq(issueComments.issueId, issueId),
            eq(issueComments.authorAgentId, assigneeAgentId),
            gt(issueComments.createdAt, since),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: issueAttachments.id })
        .from(issueAttachments)
        .where(
          and(
            eq(issueAttachments.companyId, companyId),
            eq(issueAttachments.issueId, issueId),
            gt(issueAttachments.createdAt, since),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);
    return Boolean(comment || attachment);
  }

  async function enqueueStrandedIssueRecovery(input: {
    issueId: string;
    agentId: string;
    reason: "issue_assignment_recovery" | "issue_continuation_needed" | "issue_zero_token_session_reset" | typeof EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON;
    retryReason: "assignment_recovery" | "issue_continuation_needed" | "zero_token_session_reset" | typeof EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON;
    source: string;
    retryOfRunId?: string | null;
    extraContext?: Record<string, unknown>;
    // BLO-19160: when this recovery follows a checkout-handover observation,
    // the lock/owner values it was decided on. If an adoption committed in the
    // meantime a live run owns this issue now, and queuing a wake would put
    // competing work against it.
    expectedLockOwnerState?: IssueLockOwnerState | null;
  }) {
    if (await issueLockOwnerStateChanged(input.issueId, input.expectedLockOwnerState)) return null;

    const queued = await deps.enqueueWakeup(input.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: input.reason,
      payload: withRecoveryModelProfileHint({
        issueId: input.issueId,
        ...(input.retryOfRunId ? { retryOfRunId: input.retryOfRunId } : {}),
        ...(input.extraContext ?? {}),
      }, "normal_model"),
      requestedByActorType: "system",
      requestedByActorId: null,
      contextSnapshot: withRecoveryModelProfileHint({
        issueId: input.issueId,
        taskId: input.issueId,
        wakeReason: input.reason,
        retryReason: input.retryReason,
        source: input.source,
        ...(input.retryOfRunId ? { retryOfRunId: input.retryOfRunId } : {}),
        ...(input.extraContext ?? {}),
      }, "normal_model"),
      retryOfRunId: input.retryOfRunId,
      expectedLockOwnerState: input.expectedLockOwnerState,
      scheduledRetryAttempt:
        typeof input.extraContext?.scheduledRetryAttempt === "number"
          ? input.extraContext.scheduledRetryAttempt
          : undefined,
    });
    return queued;
  }

  async function enqueueInitialAssignedTodoDispatch(
    issue: typeof issues.$inferSelect,
    agentId: string,
    expectedLockOwnerState?: IssueLockOwnerState | null,
  ) {
    // BLO-19160: see `enqueueStrandedIssueRecovery` — on the handover path this
    // dispatch must not race a freshly committed adoption.
    if (await issueLockOwnerStateChanged(issue.id, expectedLockOwnerState)) return null;
    return deps.enqueueWakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: withRecoveryModelProfileHint({
        issueId: issue.id,
        mutation: "assigned_todo_liveness_dispatch",
      }, "normal_model"),
      requestedByActorType: "system",
      requestedByActorId: null,
      contextSnapshot: withRecoveryModelProfileHint({
        issueId: issue.id,
        taskId: issue.id,
        wakeReason: "issue_assigned",
        source: "issue.assigned_todo_liveness_dispatch",
      }, "normal_model"),
      expectedLockOwnerState,
    });
  }

  async function enqueueWithAssignmentRecoveryCapacity<T>(
    issue: Pick<typeof issues.$inferSelect, "companyId">,
    agentId: string,
    enqueue: () => Promise<T | null | undefined>,
  ): Promise<T | null> {
    // Reserve under the cross-replica lock, then release the transaction's
    // connection before enqueueWakeup acquires its own connection.
    const reservationId = await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${issue.companyId} || ':assignment_recovery:' || ${agentId}, 0))`,
      );

      await tx.delete(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, issue.companyId),
        eq(agentWakeupRequests.agentId, agentId),
        eq(agentWakeupRequests.status, ASSIGNMENT_RECOVERY_CAPACITY_RESERVATION_STATUS),
        lt(agentWakeupRequests.updatedAt, new Date(Date.now() - ASSIGNMENT_RECOVERY_CAPACITY_RESERVATION_TTL_MS)),
      ));

      const liveAssignmentRecoveryRuns = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, issue.companyId),
          eq(heartbeatRuns.agentId, agentId),
          inArray(heartbeatRuns.status, ["queued", "scheduled_retry", "running"]),
          or(
            sql`${heartbeatRuns.contextSnapshot} ->> 'retryReason' = 'assignment_recovery'`,
            sql`${heartbeatRuns.contextSnapshot} ->> 'source' = 'issue.assigned_todo_liveness_dispatch'`,
          ),
        ))
        .then((rows) => Number(rows[0]?.count ?? 0));

      const activeReservations = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(agentWakeupRequests)
        .where(and(
          eq(agentWakeupRequests.companyId, issue.companyId),
          eq(agentWakeupRequests.agentId, agentId),
          eq(agentWakeupRequests.status, ASSIGNMENT_RECOVERY_CAPACITY_RESERVATION_STATUS),
        ))
        .then((rows) => Number(rows[0]?.count ?? 0));

      if (
        liveAssignmentRecoveryRuns + activeReservations >=
        ISSUE_ASSIGNMENT_RECOVERY_PER_AGENT_SWEEP_LIMIT
      ) {
        return null;
      }

      return tx
        .insert(agentWakeupRequests)
        .values({
          companyId: issue.companyId,
          agentId,
          source: "automation",
          triggerDetail: "system",
          reason: "issue_assignment_recovery_capacity_reservation",
          status: ASSIGNMENT_RECOVERY_CAPACITY_RESERVATION_STATUS,
        })
        .returning({ id: agentWakeupRequests.id })
        .then((rows) => rows[0]?.id ?? null);
    });

    if (!reservationId) return null;

    try {
      return await enqueue() ?? null;
    } finally {
      await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.id, reservationId));
    }
  }

  async function isInvocationBudgetBlocked(issue: typeof issues.$inferSelect, agentId: string) {
    const budgetBlock = await timePassPhase(
      "candidate.invocationBudgetBlock",
      () => budgets.getInvocationBlock(issue.companyId, agentId, {
        issueId: issue.id,
        projectId: issue.projectId,
      }),
    );
    return Boolean(budgetBlock);
  }

  async function reconcileUnassignedBlockingIssues() {
    const candidates = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        status: issues.status,
        createdByAgentId: issues.createdByAgentId,
      })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(
        and(
          eq(issueRelations.type, "blocks"),
          inArray(issues.status, ["todo", "blocked"]),
          isNull(issues.assigneeAgentId),
          isNull(issues.assigneeUserId),
          sql`${issues.createdByAgentId} is not null`,
          sql`exists (
            select 1
            from issues blocked_issue
            where blocked_issue.id = ${issueRelations.relatedIssueId}
              and blocked_issue.company_id = ${issues.companyId}
              and blocked_issue.status not in ('done', 'cancelled')
          )`,
        ),
      );

    let assigned = 0;
    let skipped = 0;
    const issueIds: string[] = [];
    const seen = new Set<string>();

    for (const candidate of candidates) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);

      const creatorAgentId = candidate.createdByAgentId;
      if (!creatorAgentId) {
        skipped += 1;
        continue;
      }
      const creatorAgent = await getAgent(creatorAgentId);
      if (!creatorAgent || creatorAgent.companyId !== candidate.companyId || !(await isAgentInvokable(creatorAgent))) {
        skipped += 1;
        continue;
      }

      const relations = await issuesSvc.getRelationSummaries(candidate.id);
      const blockingLinks = formatIssueLinksForComment(relations.blocks);
      const updated = await issuesSvc.update(candidate.id, {
        assigneeAgentId: creatorAgent.id,
        assigneeUserId: null,
      });
      if (!updated) {
        skipped += 1;
        continue;
      }

      await issuesSvc.addComment(
        candidate.id,
        [
          "## Assigned Orphan Blocker",
          "",
          `Paperclip found this issue is blocking ${blockingLinks} but had no assignee, so no heartbeat could pick it up.`,
          "",
          "- Assigned it back to the agent that created the blocker.",
          "- Next action: resolve this blocker or reassign it to the right owner.",
        ].join("\n"),
        {},
      );

      await logActivity(db, {
        companyId: candidate.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.updated",
        entityType: "issue",
        entityId: candidate.id,
        details: {
          identifier: candidate.identifier,
          assigneeAgentId: creatorAgent.id,
          source: "recovery.reconcile_unassigned_blocking_issue",
        },
      });

      const queued = await deps.enqueueWakeup(creatorAgent.id, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: withRecoveryModelProfileHint({
          issueId: candidate.id,
          mutation: "unassigned_blocker_recovery",
        }, "normal_model"),
        requestedByActorType: "system",
        requestedByActorId: null,
        contextSnapshot: withRecoveryModelProfileHint({
          issueId: candidate.id,
          taskId: candidate.id,
          wakeReason: "issue_assigned",
          source: "issue.unassigned_blocker_recovery",
        }, "normal_model"),
      });

      if (queued) {
        assigned += 1;
        issueIds.push(candidate.id);
      } else {
        skipped += 1;
      }
    }

    return { assigned, skipped, issueIds };
  }

  // Runs on the caller's transaction when one is open. Two callers hold
  // `lockIssueParentMutationCompany` (the company-wide issue-graph lock) when
  // they get here; taking a second pool connection under that lock starved the
  // 10-connection pool once the lock had enough waiters, and the holder then
  // idled until a waiter hit lock_timeout (BLO-34207).
  async function getCompanyIssuePrefix(companyId: string, dbOrTx: Db | DbTransaction = db) {
    return dbOrTx
      .select({ issuePrefix: companies.issuePrefix })
      .from(companies)
      .where(eq(companies.id, companyId))
      .then((rows) => rows[0]?.issuePrefix ?? "PAP");
  }

  function staleActiveRunOriginFingerprint(companyId: string, runId: string) {
    return `stale_active_run:${companyId}:${runId}`;
  }

  function isRecoveryOriginIssue(issue: typeof issues.$inferSelect) {
    return Object.values(RECOVERY_ORIGIN_KINDS).includes(
      issue.originKind as typeof RECOVERY_ORIGIN_KINDS[keyof typeof RECOVERY_ORIGIN_KINDS],
    );
  }

  function silenceStartedAtForRun(run: Pick<typeof heartbeatRuns.$inferSelect, "lastOutputAt" | "lastUsefulActionAt" | "processStartedAt" | "startedAt" | "createdAt">) {
    const progressTimes = [run.lastOutputAt, run.lastUsefulActionAt]
      .filter((value): value is Date => value instanceof Date)
      .map((value) => value.getTime());
    const progressAt = progressTimes.length > 0 ? new Date(Math.max(...progressTimes)) : null;
    return progressAt ?? run.processStartedAt ?? run.startedAt ?? run.createdAt ?? null;
  }

  function silenceAgeMsForRun(run: Pick<typeof heartbeatRuns.$inferSelect, "lastOutputAt" | "lastUsefulActionAt" | "processStartedAt" | "startedAt" | "createdAt">, now = new Date()) {
    const startedAt = silenceStartedAtForRun(run);
    return startedAt ? Math.max(0, now.getTime() - startedAt.getTime()) : null;
  }

  async function latestActiveOutputQuietUntilDecision(companyId: string, runId: string, now = new Date()) {
    const [row] = await db
      .select()
      .from(heartbeatRunWatchdogDecisions)
      .where(
        and(
          eq(heartbeatRunWatchdogDecisions.companyId, companyId),
          eq(heartbeatRunWatchdogDecisions.runId, runId),
          inArray(heartbeatRunWatchdogDecisions.decision, ["snooze", "continue"]),
          gt(heartbeatRunWatchdogDecisions.snoozedUntil, now),
        ),
      )
      .orderBy(desc(heartbeatRunWatchdogDecisions.createdAt))
      .limit(1);
    return row ?? null;
  }

  async function findOpenStaleRunEvaluation(companyId: string, runId: string) {
    const [row] = await db
      .select({
        id: issues.id,
        identifier: issues.identifier,
        status: issues.status,
        priority: issues.priority,
        assigneeAgentId: issues.assigneeAgentId,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND),
          eq(issues.originId, runId),
          visibleIssueCondition(),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  // BLO-7113: the most-recent wrapper for this run that was closed
  // (done/cancelled) within the re-fire cooldown. Window is measured from the
  // STABLE close timestamp (completed_at/cancelled_at), NOT updated_at — posting
  // the suppression tally comment bumps updated_at, so keying off it would let
  // the window slide indefinitely and never re-surface a genuinely-stuck run.
  async function findRecentClosedStaleRunEvaluation(companyId: string, runId: string, now: Date) {
    const cutoff = new Date(now.getTime() - STALE_ACTIVE_RUN_EVALUATION_REFIRE_COOLDOWN_MS);
    const [row] = await db
      .select({
        id: issues.id,
        identifier: issues.identifier,
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        completedAt: issues.completedAt,
        cancelledAt: issues.cancelledAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND),
          eq(issues.originId, runId),
          isNull(issues.hiddenAt),
          inArray(issues.status, ["done", "cancelled"]),
          sql`coalesce(${issues.completedAt}, ${issues.cancelledAt}, ${issues.updatedAt}) > ${cutoff.toISOString()}::timestamptz`,
          visibleIssueCondition(),
        ),
      )
      .orderBy(
        sql`coalesce(${issues.completedAt}, ${issues.cancelledAt}, ${issues.updatedAt}) desc`,
      )
      .limit(1);
    return row ?? null;
  }

  // BLO-7113: has the agent engaged this run's wrapper via a `continue`/`snooze`
  // watchdog decision within the cooldown? If so, the re-arm mechanism (which
  // deliberately re-surfaces a fresh wrapper after its quiet window) owns
  // re-creation — the re-fire cooldown must NOT suppress that. This scopes
  // suppression to the pure close-as-false-positive-then-auto-refire noise mode
  // (BLO-7090/7099/7109), where no such decision exists.
  async function hasRecentStaleRunWatchdogDecision(companyId: string, runId: string, since: Date) {
    const [row] = await db
      .select({ id: heartbeatRunWatchdogDecisions.id })
      .from(heartbeatRunWatchdogDecisions)
      .where(
        and(
          eq(heartbeatRunWatchdogDecisions.companyId, companyId),
          eq(heartbeatRunWatchdogDecisions.runId, runId),
          inArray(heartbeatRunWatchdogDecisions.decision, ["snooze", "continue"]),
          gt(heartbeatRunWatchdogDecisions.createdAt, since),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  // BLO-7113: count the suppression tally comments already recorded on a closed
  // wrapper within the escalation window. These are system-authored comments
  // whose body starts with the stable re-fire marker; once we have recorded
  // STALE_ACTIVE_RUN_EVALUATION_ESCALATION_THRESHOLD of them the detector
  // escalates by reopening instead of suppressing again.
  // PEN-2432: also return the EARLIEST matched fire so the caller can measure
  // how long the fires actually span. The count alone cannot distinguish a
  // 55-second burst from a genuinely persistent wedge.
  async function countRecentStaleRunRefireComments(issueId: string, since: Date) {
    const [row] = await db
      .select({
        count: sql<number>`count(*)::int`,
        firstAt: sql<Date | null>`min(${issueComments.createdAt})`,
      })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.issueId, issueId),
          eq(issueComments.authorType, "system"),
          gt(issueComments.createdAt, since),
          sql`${issueComments.body} like ${`${STALE_ACTIVE_RUN_EVALUATION_REFIRE_COMMENT_MARKER}%`}`,
        ),
      );
    // Drivers disagree on whether an aggregate over a timestamptz comes back as
    // a Date or an ISO string, so normalize rather than trusting the declared type.
    const firstAt = row?.firstAt ? new Date(row.firstAt) : null;
    return {
      count: row?.count ?? 0,
      firstAt: firstAt && !Number.isNaN(firstAt.getTime()) ? firstAt : null,
    };
  }

  // PCL-2571 (2026-05-25 RCA): when an active run is silent past the
  // suspicion threshold and the detector files a `stale_active_run_evaluation`
  // review, but moments later the heartbeat reaper finalizes the run to
  // `failed`/`cancelled` (process_lost is the dominant case), the silence
  // is fully explained by the termination and no operator review is needed.
  // Without this cleanup hook the review stayed `todo` on the CTO inbox
  // indefinitely — 11 stuck reviews accumulated in 5 days at the time of
  // this writing. Callers in the heartbeat reaper / cancellation paths
  // invoke this AFTER setRunStatus has flipped the run to its terminal
  // state, so a fresh detector sweep on the same run would no longer
  // create a new review either.
  async function dismissStaleEvaluationOnRunTerminated(input: {
    companyId: string;
    runId: string;
    agentId: string | null;
    terminalStatus: "failed" | "cancelled" | "timed_out";
    errorCode: string | null;
    errorMessage: string | null;
  }) {
    const evaluation = await findOpenStaleRunEvaluation(input.companyId, input.runId);
    if (!evaluation) return { kind: "none" as const };
    if (isTerminalIssueStatus(evaluation.status)) return { kind: "none" as const };
    const now = new Date();
    const [cancelledEvaluation] = await db
      .update(issues)
      .set({
        status: "cancelled",
        cancelledAt: now,
        checkoutRunId: null,
        executionRunId: null,
        executionAgentNameKey: null,
        executionLockedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(issues.id, evaluation.id),
          eq(issues.companyId, input.companyId),
          eq(issues.originKind, STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND),
          eq(issues.originId, input.runId),
          isNull(issues.hiddenAt),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      )
      .returning({
        id: issues.id,
        identifier: issues.identifier,
      });
    if (!cancelledEvaluation) return { kind: "none" as const };

    const blockedSources = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        status: issues.status,
      })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
      .where(
        and(
          eq(issueRelations.companyId, input.companyId),
          eq(issueRelations.issueId, cancelledEvaluation.id),
          eq(issueRelations.type, "blocks"),
          isNull(issues.hiddenAt),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );

    let detachedBlockedSources = 0;
    for (const source of blockedSources) {
      const nextBlockerIds = (await existingBlockerIssueIds(source.companyId, source.id))
        .filter((blockerId) => blockerId !== cancelledEvaluation.id);
      await db
        .delete(issueRelations)
        .where(
          and(
            eq(issueRelations.companyId, source.companyId),
            eq(issueRelations.issueId, cancelledEvaluation.id),
            eq(issueRelations.relatedIssueId, source.id),
            eq(issueRelations.type, "blocks"),
          ),
        );
      const { blockerIssueIds: unresolvedAfterDetach } = await unresolvedBlockerHumanDecisionEscalationState(source.companyId, source.id);
      let restoredSourceStatus = false;
      let restoreSkippedReason: string | null = null;
      if (source.status === "blocked" && unresolvedAfterDetach.length === 0) {
        try {
          const restored = await issuesSvc.update(source.id, { status: "todo" });
          restoredSourceStatus = restored?.status === "todo";
        } catch (err) {
          restoreSkippedReason = err instanceof Error ? err.message : String(err);
          logger.warn(
            { err, issueId: source.id, companyId: source.companyId, evaluationIssueId: cancelledEvaluation.id },
            "detached stale active run evaluation blocker but could not restore source issue status",
          );
        }
      }
      detachedBlockedSources += 1;
      await logActivity(db, {
        companyId: source.companyId,
        actorType: "system",
        actorId: "system",
        agentId: input.agentId,
        runId: input.runId,
        action: "heartbeat.output_stale_blocker_detached_on_termination",
        entityType: "issue",
        entityId: source.id,
        details: {
          source: "recovery.dismiss_on_run_terminated",
          evaluationIssueId: cancelledEvaluation.id,
          evaluationIssueIdentifier: cancelledEvaluation.identifier,
          remainingBlockerCount: nextBlockerIds.length,
          remainingUnresolvedBlockerCount: unresolvedAfterDetach.length,
          restoredSourceStatus,
          restoreSkippedReason,
        },
      });
    }

    const bodyLines = [
      `Auto-cancelled: source run finalized to \`${input.terminalStatus}\`${
        input.errorCode ? ` (errorCode: \`${input.errorCode}\`)` : ""
      }.`,
      "",
      "The output silence that prompted this review was explained by the heartbeat reaper rather than requiring operator intervention.",
    ];
    if (input.errorMessage) {
      bodyLines.push("", `> ${input.errorMessage}`);
    }
    await issuesSvc.addComment(evaluation.id, bodyLines.join("\n"), { runId: input.runId });
    await logActivity(db, {
      companyId: input.companyId,
      actorType: "system",
      actorId: "system",
      agentId: input.agentId,
      runId: input.runId,
      action: "heartbeat.output_stale_auto_dismissed_on_termination",
      entityType: "issue",
      entityId: evaluation.id,
      details: {
        source: "recovery.dismiss_on_run_terminated",
        terminalStatus: input.terminalStatus,
        errorCode: input.errorCode,
        evaluationIssueIdentifier: cancelledEvaluation.identifier,
        detachedBlockedSources,
      },
    });
    return { kind: "dismissed" as const, evaluationIssueId: cancelledEvaluation.id };
  }

  // Returns true when a reviewer has already dismissed this run's silence as a false positive.
  // Used to prevent re-filing after a deliberate close — while still allowing legitimate
  // re-arm after a "continue" decision's snooze window expires.
  async function hasDismissedFalsePositiveDecision(companyId: string, runId: string) {
    const [row] = await db
      .select({ id: heartbeatRunWatchdogDecisions.id })
      .from(heartbeatRunWatchdogDecisions)
      .where(
        and(
          eq(heartbeatRunWatchdogDecisions.companyId, companyId),
          eq(heartbeatRunWatchdogDecisions.runId, runId),
          eq(heartbeatRunWatchdogDecisions.decision, "dismissed_false_positive"),
        ),
      )
      .limit(1);
    return row != null;
  }

  async function buildRunOutputSilence(
    run: Pick<
      typeof heartbeatRuns.$inferSelect,
      "id" | "companyId" | "status" | "lastOutputAt" | "lastOutputSeq" | "lastOutputStream" | "lastUsefulActionAt" | "processStartedAt" | "startedAt" | "createdAt"
    >,
    now = new Date(),
  ): Promise<RunOutputSilenceSummary> {
    const [quietUntilDecision, evaluation] = await Promise.all([
      latestActiveOutputQuietUntilDecision(run.companyId, run.id, now),
      findOpenStaleRunEvaluation(run.companyId, run.id),
    ]);
    const silenceStartedAt = silenceStartedAtForRun(run);
    const silenceAgeMs = run.status === "running" ? silenceAgeMsForRun(run, now) : null;
    const level = run.status !== "running"
      ? "not_applicable"
      : quietUntilDecision
        ? "snoozed"
        : (silenceAgeMs ?? 0) >= ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS
          ? "critical"
          : (silenceAgeMs ?? 0) >= ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS
            ? "suspicious"
            : "ok";
    return {
      lastOutputAt: run.lastOutputAt ?? null,
      lastOutputSeq: run.lastOutputSeq ?? 0,
      lastOutputStream: (run.lastOutputStream === "stdout" || run.lastOutputStream === "stderr")
        ? run.lastOutputStream
        : null,
      silenceStartedAt,
      silenceAgeMs,
      level,
      suspicionThresholdMs: ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS,
      criticalThresholdMs: ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS,
      snoozedUntil: quietUntilDecision?.snoozedUntil ?? null,
      evaluationIssueId: evaluation?.id ?? null,
      evaluationIssueIdentifier: evaluation?.identifier ?? null,
      evaluationIssueAssigneeAgentId: evaluation?.assigneeAgentId ?? null,
    };
  }

  function redactWatchdogEvidenceText(value: string, currentUserRedactionOptions: Awaited<ReturnType<typeof getCurrentUserRedactionOptions>>) {
    return redactSensitiveText(redactCurrentUserText(value, currentUserRedactionOptions));
  }

  function truncateEvidenceText(value: string, maxChars = 4000) {
    if (value.length <= maxChars) return value;
    return `${value.slice(value.length - maxChars)}\n[truncated earlier evidence]`;
  }

  async function readRunLogTailForEvidence(run: typeof heartbeatRuns.$inferSelect) {
    // PEN-2106: do NOT gate on `run.logBytes`. `logStore`/`logRef` are written
    // immediately after runLogStore.begin(), but `logBytes` is only written back
    // on finalize — so it is null/0 for exactly the runs this detector fires on,
    // and requiring it made the card's evidence block unconditionally empty for
    // every stale-run wrapper ever minted. The store already stat()s and clamps
    // the range to the real file, so the hint is advisory in both directions.
    if (!run.logStore || !run.logRef) return "";
    const sizeHint = Number(run.logBytes ?? 0);
    let offset = Number.isFinite(sizeHint) && sizeHint > ACTIVE_RUN_OUTPUT_EVIDENCE_TAIL_BYTES
      ? sizeHint - ACTIVE_RUN_OUTPUT_EVIDENCE_TAIL_BYTES
      : 0;
    let tail = "";
    let scanned = 0;
    try {
      while (scanned < ACTIVE_RUN_OUTPUT_EVIDENCE_MAX_SCAN_BYTES) {
        const limitBytes = Math.min(
          ACTIVE_RUN_OUTPUT_EVIDENCE_SCAN_CHUNK_BYTES,
          ACTIVE_RUN_OUTPUT_EVIDENCE_MAX_SCAN_BYTES - scanned,
        );
        const result = await runLogStore.read(
          { store: run.logStore as "local_file", logRef: run.logRef },
          { offset, limitBytes },
        );
        scanned += Buffer.byteLength(result.content, "utf8");
        // Keep only the trailing window: the last lines are the diagnostic ones
        // (an adapter timeout on stderr is typically the final entry).
        tail = (tail + result.content).slice(-ACTIVE_RUN_OUTPUT_EVIDENCE_TAIL_BYTES);
        // `nextOffset` is undefined once the store has served the final byte.
        // The `<= offset` guard keeps a misbehaving store from looping forever.
        if (result.nextOffset == null || result.nextOffset <= offset) break;
        offset = result.nextOffset;
      }
      return tail;
    } catch (err) {
      logger.warn({ err, runId: run.id }, "failed to read stale-run watchdog evidence tail");
      // A partial tail is strictly better evidence than none.
      return tail;
    }
  }

  async function resolveStaleRunSourceIssue(run: typeof heartbeatRuns.$inferSelect) {
    const issueId = issueIdFromRunContext(run.contextSnapshot);
    if (!issueId) return null;
    const [issue] = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, run.companyId), eq(issues.id, issueId), visibleIssueCondition()))
      .limit(1);
    return issue ?? null;
  }

  async function latestSameRunSourceTerminalEvidence(input: {
    run: typeof heartbeatRuns.$inferSelect;
    sourceIssue: typeof issues.$inferSelect;
    evidenceAfter: Date | null;
  }) {
    if (!isTerminalIssueStatus(input.sourceIssue.status)) return null;
    const after = input.evidenceAfter ?? input.run.startedAt ?? input.run.createdAt ?? null;
    const activityPredicates = [
      eq(activityLog.companyId, input.run.companyId),
      eq(activityLog.runId, input.run.id),
      eq(activityLog.action, "issue.updated"),
      eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, input.sourceIssue.id),
      sql`${activityLog.details} ->> 'status' = ${input.sourceIssue.status}`,
    ];
    if (after) {
      activityPredicates.push(gte(activityLog.createdAt, after));
    }

    const activity = await db
      .select({
        id: activityLog.id,
        createdAt: activityLog.createdAt,
        action: activityLog.action,
      })
      .from(activityLog)
      .where(and(...activityPredicates))
      .orderBy(desc(activityLog.createdAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);

    if (activity) {
      return {
        kind: "activity" as const,
        id: activity.id,
        createdAt: activity.createdAt,
        action: activity.action,
      };
    }
    return null;
  }

  async function nextRunEventSeq(runId: string) {
    const [row] = await db
      .select({ maxSeq: sql<number | null>`max(${heartbeatRunEvents.seq})` })
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId));
    return Number(row?.maxSeq ?? 0) + 1;
  }

  async function appendRecoveryRunEvent(
    run: typeof heartbeatRuns.$inferSelect,
    event: {
      level: "info" | "warn" | "error";
      message: string;
      payload?: Record<string, unknown>;
    },
  ) {
    await db.insert(heartbeatRunEvents).values({
      companyId: run.companyId,
      runId: run.id,
      agentId: run.agentId,
      seq: await nextRunEventSeq(run.id),
      eventType: "lifecycle",
      stream: "system",
      level: event.level,
      message: event.message,
      payload: event.payload ?? null,
    });
  }

  async function cleanupSourceResolvedRunProcess(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
  }) {
    if (!SESSIONED_LOCAL_ADAPTERS.has(input.runningAgent.adapterType)) {
      return {
        attempted: false,
        outcome: "skipped_non_local_adapter",
        adapterType: input.runningAgent.adapterType,
      };
    }

    const running = runningProcesses.get(input.run.id);
    const pid = running?.child.pid ?? input.run.processPid ?? null;
    const processGroupId = running?.processGroupId ?? input.run.processGroupId ?? null;
    if (typeof pid !== "number" && typeof processGroupId !== "number") {
      return {
        attempted: false,
        outcome: "no_process_metadata",
        adapterType: input.runningAgent.adapterType,
      };
    }

    const wasAlive =
      (typeof pid === "number" && isPidAlive(pid)) ||
      (typeof processGroupId === "number" && isProcessGroupAlive(processGroupId));
    if (!wasAlive) {
      runningProcesses.delete(input.run.id);
      return {
        attempted: false,
        outcome: "not_running",
        adapterType: input.runningAgent.adapterType,
        pid,
        processGroupId,
      };
    }

    try {
      await terminateLocalService(
        {
          pid: typeof pid === "number" && Number.isInteger(pid) && pid > 0
            ? pid
            : (processGroupId ?? 0),
          processGroupId: typeof processGroupId === "number" && Number.isInteger(processGroupId) && processGroupId > 0
            ? processGroupId
            : null,
        },
        running ? { forceAfterMs: Math.max(1, running.graceSec) * 1000 } : undefined,
      );
      runningProcesses.delete(input.run.id);
      const stillAlive =
        (typeof pid === "number" && isPidAlive(pid)) ||
        (typeof processGroupId === "number" && isProcessGroupAlive(processGroupId));
      return {
        attempted: true,
        outcome: stillAlive ? "termination_sent_still_running" : "terminated",
        adapterType: input.runningAgent.adapterType,
        pid,
        processGroupId,
      };
    } catch (error) {
      return {
        attempted: true,
        outcome: "failed",
        adapterType: input.runningAgent.adapterType,
        pid,
        processGroupId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function finalizeAgentAfterSourceResolvedRun(run: typeof heartbeatRuns.$inferSelect, status: "succeeded" | "cancelled") {
    const [runningCountRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.status, "running")));
    const runningCount = Number(runningCountRow?.count ?? 0);
    const nextStatus = runningCount > 0 ? "running" : status === "succeeded" || status === "cancelled" ? "idle" : "error";
    await db
      .update(agents)
      .set({
        status: nextStatus,
        lastHeartbeatAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(agents.id, run.agentId), notInArray(agents.status, ["paused", "terminated"])));
  }

  async function foldSourceResolvedStaleRun(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
    sourceIssue: typeof issues.$inferSelect;
    evidence: Awaited<ReturnType<typeof latestSameRunSourceTerminalEvidence>>;
    existingEvaluation: Awaited<ReturnType<typeof findOpenStaleRunEvaluation>>;
    silenceStartedAt: Date | null;
    silenceAgeMs: number | null;
    now: Date;
  }) {
    if (!input.evidence) return { kind: "skipped" as const };
    const cleanup = await cleanupSourceResolvedRunProcess({ run: input.run, runningAgent: input.runningAgent });
    const finalRunStatus = input.sourceIssue.status === "cancelled" ? "cancelled" : "succeeded";
    // PEN-3153: spreads the stored adapter `resultJson` forward through a
    // direct UPDATE that never reaches the heartbeat status writers.
    const resultJson = redactRunResultJson({
      ...parseObject(input.run.resultJson),
      sourceResolvedWatchdogFold: {
        sourceIssueId: input.sourceIssue.id,
        sourceIssueIdentifier: input.sourceIssue.identifier,
        sourceIssueStatus: input.sourceIssue.status,
        sameRunEvidenceKind: input.evidence.kind,
        sameRunEvidenceId: input.evidence.id,
        sameRunEvidenceAt: input.evidence.createdAt.toISOString(),
        silenceStartedAt: input.silenceStartedAt?.toISOString() ?? null,
        silenceAgeMs: input.silenceAgeMs,
        evaluationIssueId: input.existingEvaluation?.id ?? null,
        evaluationIssueIdentifier: input.existingEvaluation?.identifier ?? null,
        cleanup,
      },
    });
    // PEN-6577: the checkout-restore inside this transaction may clear a monitor
    // and log it on `tx`; its live event waits for the commit below.
    const restoredMonitorClearPublishes: ActivityPublish[] = [];
    const finalizedRun = await db.transaction(async (tx) => {
      // Lock order: issues before heartbeat_runs.
      //
      // sweepStaleIssueLocks takes `issues` FOR UPDATE and then `heartbeat_runs`
      // FOR UPDATE; releaseIssueExecutionAndPromote likewise locks issues first
      // and documents the ordering explicitly. This transaction used to update
      // the run row first and the issue row last, so the two paths acquired the
      // same two rows in opposite orders — and they contend on precisely the
      // pair the sweep exists to reconcile: an execution lock whose holder is
      // finalizing. Under that race Postgres aborts one side with
      // deadlock_detected (40P01) instead of either completing, which is the
      // failure the sweep is supposed to prevent.
      //
      // Taking the issue row up front removes the inversion without changing
      // semantics: the conditional UPDATE below still no-ops when the lock has
      // already moved to another run, and a missing issue row simply locks
      // nothing, exactly as before.
      await tx
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.id, input.sourceIssue.id), eq(issues.companyId, input.run.companyId)))
        .for("update");

      const [updatedRun] = await tx
        .update(heartbeatRuns)
        .set({
          status: finalRunStatus,
          finishedAt: input.now,
          error: null,
          errorCode: null,
          resultJson,
          updatedAt: input.now,
        })
        .where(and(eq(heartbeatRuns.id, input.run.id), eq(heartbeatRuns.companyId, input.run.companyId), eq(heartbeatRuns.status, "running")))
        .returning();
      if (!updatedRun) return null;

      if (input.run.wakeupRequestId) {
        await tx
          .update(agentWakeupRequests)
          .set({
            status: finalRunStatus === "succeeded" ? "completed" : "cancelled",
            finishedAt: input.now,
            error: null,
            updatedAt: input.now,
          })
          .where(and(eq(agentWakeupRequests.id, input.run.wakeupRequestId), eq(agentWakeupRequests.companyId, input.run.companyId)));
      }

      await releaseIssueRunOwnership(tx, {
        issueId: input.sourceIssue.id,
        companyId: input.run.companyId,
        runId: input.run.id,
        updatedAt: input.now,
      });

      // The run is finalized; if it never wrote a status of its own, undo the
      // `in_progress` its checkout wrote (BLO-20649).
      await restoreCheckoutPromotedStatus(tx, {
        issueId: input.sourceIssue.id,
        companyId: input.run.companyId,
      }, { deferredPublishes: restoredMonitorClearPublishes });

      return updatedRun;
    });
    // Drained before the early return: the transaction committed either way, so
    // a skipped outcome must not swallow an event for a clear that did happen.
    for (const publish of restoredMonitorClearPublishes) {
      try {
        await publish();
      } catch (err) {
        logger.warn({ err }, "failed to publish restored-monitor clear activity event");
      }
    }
    if (!finalizedRun) return { kind: "skipped" as const };

    if (input.existingEvaluation && !isTerminalIssueStatus(input.existingEvaluation.status)) {
      await issuesSvc.update(input.existingEvaluation.id, { status: "done" });
      await issuesSvc.addComment(input.existingEvaluation.id, [
        "Source-resolved watchdog fold.",
        "",
        `- Source issue: ${input.sourceIssue.identifier ?? input.sourceIssue.id}`,
        `- Run: \`${input.run.id}\``,
        `- Same-run evidence: \`${input.evidence.kind}:${input.evidence.id}\` at ${input.evidence.createdAt.toISOString()}`,
        "- Outcome: false positive; the source issue already reached a terminal disposition from this run.",
      ].join("\n"), { runId: input.run.id });
    }

    // Only resolve the active recovery action if process cleanup is
    // confirmed terminal. Outcomes `termination_sent_still_running` and
    // `failed` mean we may have a zombie local process: marking the
    // recovery as resolved would hide that from operators. The source
    // issue did reach a terminal disposition, so the run/watchdog
    // finalization above is still correct — but the OS-level cleanup
    // concern must remain operator-visible.
    const cleanupConfirmed =
      !cleanup.attempted ||
      cleanup.outcome === "terminated" ||
      cleanup.outcome === "not_running" ||
      cleanup.outcome === "no_process_metadata" ||
      cleanup.outcome === "skipped_non_local_adapter";
    const activeRecoveryAction = await recoveryActionsSvc.getActiveForIssue(input.run.companyId, input.sourceIssue.id);
    if (activeRecoveryAction?.kind === "active_run_watchdog" && cleanupConfirmed) {
      await recoveryActionsSvc.resolveActiveForIssue({
        companyId: input.run.companyId,
        sourceIssueId: input.sourceIssue.id,
        actionId: activeRecoveryAction.id,
        status: "resolved",
        outcome: "false_positive",
        resolutionNote: "Source issue reached a terminal disposition through durable same-run activity; watchdog folded as source-resolved.",
      });
    }

    const [decision] = await db
      .insert(heartbeatRunWatchdogDecisions)
      .values({
        companyId: input.run.companyId,
        runId: input.run.id,
        evaluationIssueId: input.existingEvaluation?.id ?? null,
        decision: "dismissed_false_positive",
        reason: "Source issue already reached a terminal disposition through durable same-run activity.",
        createdByRunId: input.run.id,
      })
      .returning();

    await appendRecoveryRunEvent(finalizedRun, {
      // Promote to warn whenever process cleanup is unconfirmed (not just on
      // hard `failed`): `termination_sent_still_running` is equally operator-
      // visible because a local process may still be alive.
      level: cleanupConfirmed ? "info" : "warn",
      message: cleanupConfirmed
        ? "Source-resolved watchdog fold finalized stale active run"
        : "Source-resolved watchdog fold finalized stale active run; recovery action kept open due to unconfirmed process cleanup",
      payload: resultJson.sourceResolvedWatchdogFold,
    });
    await logActivity(db, {
      companyId: input.run.companyId,
      actorType: "system",
      actorId: "system",
      agentId: input.run.agentId,
      runId: input.run.id,
      action: "heartbeat.output_stale_source_resolved",
      entityType: "heartbeat_run",
      entityId: input.run.id,
      details: {
        source: "recovery.scan_silent_active_runs",
        sourceIssueId: input.sourceIssue.id,
        sourceIssueIdentifier: input.sourceIssue.identifier,
        sourceIssueStatus: input.sourceIssue.status,
        evaluationIssueId: input.existingEvaluation?.id ?? null,
        watchdogDecisionId: decision.id,
        sameRunEvidenceKind: input.evidence.kind,
        sameRunEvidenceId: input.evidence.id,
        sameRunEvidenceAt: input.evidence.createdAt.toISOString(),
        cleanup,
      },
    });
    await finalizeAgentAfterSourceResolvedRun(finalizedRun, finalRunStatus);
    return { kind: "folded" as const, evaluationIssueId: input.existingEvaluation?.id ?? null };
  }

  async function resolveStaleRunOwnerAgentId(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
    sourceIssue: typeof issues.$inferSelect | null;
  }) {
    const candidateIds: string[] = [];
    if (input.sourceIssue?.assigneeAgentId) {
      const sourceAssignee = await getAgent(input.sourceIssue.assigneeAgentId);
      if (sourceAssignee?.reportsTo) candidateIds.push(sourceAssignee.reportsTo);
    }
    if (input.runningAgent.reportsTo) candidateIds.push(input.runningAgent.reportsTo);
    const roleCandidates = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, input.run.companyId), inArray(agents.role, ["cto", "ceo"])))
      .orderBy(sql`case when ${agents.role} = 'cto' then 0 else 1 end`, asc(agents.createdAt));
    candidateIds.push(...roleCandidates.map((agent) => agent.id));

    const seen = new Set<string>();
    for (const agentId of candidateIds) {
      if (seen.has(agentId)) continue;
      seen.add(agentId);
      const candidate = await getAgent(agentId);
      if (!candidate || candidate.companyId !== input.run.companyId) continue;
      const budgetBlock = await budgets.getInvocationBlock(input.run.companyId, candidate.id, {
        issueId: input.sourceIssue?.id ?? null,
        projectId: input.sourceIssue?.projectId ?? null,
      });
      if ((await isAgentInvokable(candidate)) && !budgetBlock) return candidate.id;
    }

    return null;
  }

  async function collectStaleRunEvidence(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
    sourceIssue: typeof issues.$inferSelect | null;
    prefix: string;
    now: Date;
  }) {
    const [tail, recentEvents, childIssues, blockers] = await Promise.all([
      readRunLogTailForEvidence(input.run),
      db
        .select({
          eventType: heartbeatRunEvents.eventType,
          level: heartbeatRunEvents.level,
          message: heartbeatRunEvents.message,
          createdAt: heartbeatRunEvents.createdAt,
        })
        .from(heartbeatRunEvents)
        .where(and(eq(heartbeatRunEvents.companyId, input.run.companyId), eq(heartbeatRunEvents.runId, input.run.id)))
        .orderBy(desc(heartbeatRunEvents.id))
        .limit(8),
      input.sourceIssue
        ? db
          .select({ id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status })
          .from(issues)
          .where(and(eq(issues.companyId, input.run.companyId), eq(issues.parentId, input.sourceIssue.id), visibleIssueCondition()))
          .orderBy(desc(issues.updatedAt))
          .limit(8)
        : Promise.resolve([]),
      input.sourceIssue
        ? db
          .select({ id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status })
          .from(issueRelations)
          .innerJoin(issues, eq(issueRelations.issueId, issues.id))
          .where(
            and(
              eq(issueRelations.companyId, input.run.companyId),
              eq(issueRelations.relatedIssueId, input.sourceIssue.id),
              eq(issueRelations.type, "blocks"),
            ),
          )
          .limit(8)
        : Promise.resolve([]),
    ]);
    const currentUserRedactionOptions = await getCurrentUserRedactionOptions();
    const safeTail = truncateEvidenceText(redactWatchdogEvidenceText(tail, currentUserRedactionOptions));
    const silenceAgeMs = silenceAgeMsForRun(input.run, input.now);
    return {
      safeTail,
      silenceAgeMs,
      recentEvents: recentEvents.reverse().map((event) => ({
        eventType: event.eventType,
        level: event.level,
        createdAt: event.createdAt.toISOString(),
        message: event.message ? truncateEvidenceText(redactWatchdogEvidenceText(event.message, currentUserRedactionOptions), 300) : null,
      })),
      childIssues,
      blockers,
    };
  }

  function buildStaleRunEvaluationDescription(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
    sourceIssue: typeof issues.$inferSelect | null;
    prefix: string;
    evidence: Awaited<ReturnType<typeof collectStaleRunEvidence>>;
    level: "suspicious" | "critical";
    now: Date;
  }) {
    const sourceIssue = input.sourceIssue
      ? issueUiLink({ identifier: input.sourceIssue.identifier, id: input.sourceIssue.id }, input.prefix)
      : "none";
    const recentEvents = input.evidence.recentEvents.length > 0
      ? input.evidence.recentEvents.map((event) =>
        `- ${event.createdAt} \`${event.eventType}\`${event.level ? ` ${event.level}` : ""}: ${event.message ?? "(no message)"}`,
      ).join("\n")
      : "- none";
    const childIssues = input.evidence.childIssues.length > 0
      ? input.evidence.childIssues.map((issue) =>
        `- ${issueUiLink({ identifier: issue.identifier, id: issue.id }, input.prefix)} \`${issue.status}\`: ${issue.title}`,
      ).join("\n")
      : "- none detected";
    const blockers = input.evidence.blockers.length > 0
      ? input.evidence.blockers.map((issue) =>
        `- ${issueUiLink({ identifier: issue.identifier, id: issue.id }, input.prefix)} \`${issue.status}\`: ${issue.title}`,
      ).join("\n")
      : "- none detected";
    // PEN-2432: paperclip only records pid/process-group/process-start when IT
    // spawned the process (onSpawn -> persistRunProcessMetadata). Adapters that
    // spawn their own client — the acpx path on claude_local, per #1396 — never
    // run that hook, so these columns are null on 12/12 recent Summarizer runs
    // INCLUDING all 9 that succeeded. Rendering "pid `unknown`, process group
    // `unknown`, in-memory handle `no`" next to a silence complaint reads as
    // evidence the process died while carrying none of that information.
    // Keyed on the values, not on an adapter allowlist: adapter types are
    // `| (string & {})` and the k8s ones are plugin-registered at runtime, so
    // any hardcoded list would misclassify (PEN-2432's own warning).
    const hasInMemoryHandle = runningProcesses.has(input.run.id);
    // All three columns are written together by persistRunProcessMetadata, so
    // any one of them present means the hook DID run and the block is real
    // evidence. Requiring all three would let a partial row print the
    // non-diagnostic label over a value that was actually recorded, hiding the
    // very instrumentation defect the label is meant to leave visible.
    const processMetadataRecorded =
      input.run.processPid !== null ||
      input.run.processGroupId !== null ||
      input.run.processStartedAt !== null ||
      hasInMemoryHandle;
    // The empty branch is keyed on the VALUES, so it also catches a failed
    // metadata write and an adapter that was never instrumented. We have not
    // established this adapter's capability here, so the text must not claim
    // one — it says the absence carries no signal AND that it cannot identify
    // the cause, rather than asserting the benign explanation.
    const processMetadataLine = processMetadataRecorded
      ? `- Process metadata: pid \`${input.run.processPid ?? "unknown"}\`, process group \`${input.run.processGroupId ?? "unknown"}\`, in-memory handle \`${hasInMemoryHandle ? "yes" : "no"}\``
      : "- Process metadata: none recorded. NOT DIAGNOSTIC — paperclip records pid/process group only when it spawned the process itself, so on an adapter that spawns its own client these columns are expected to be empty and say nothing about whether the process is alive. This branch is keyed on the absent values rather than on a capability established for this adapter, so it cannot tell that expected case apart from an instrumentation gap (a failed metadata write, or a new adapter that was never wired up). Treat the absence as evidence in neither direction, and if this adapter is supposed to report process metadata, investigate the gap separately.";
    // Same hook writes processStartedAt, so "unknown" there is the same
    // non-signal rather than a process that failed to start.
    const processStartedAtLine = input.run.processStartedAt
      ? `- Process started at: ${input.run.processStartedAt.toISOString()}`
      : "- Process started at: not recorded (see process metadata below)";
    return [
      `Paperclip detected ${input.level} output silence on an active heartbeat run.`,
      "",
      "## Run",
      "",
      `- Run: ${runUiLink(input.run, input.prefix)}`,
      `- Agent: ${input.runningAgent.name} (${input.runningAgent.adapterType})`,
      `- Invocation: ${input.run.invocationSource}${input.run.triggerDetail ? ` / ${input.run.triggerDetail}` : ""}`,
      `- Source issue: ${sourceIssue}`,
      `- Started at: ${input.run.startedAt?.toISOString() ?? "unknown"}`,
      processStartedAtLine,
      `- Last output at: ${input.run.lastOutputAt?.toISOString() ?? "none recorded"}`,
      `- Last output sequence: ${input.run.lastOutputSeq ?? 0}`,
      `- Silent for: ${formatDuration(input.evidence.silenceAgeMs)}`,
      `- Thresholds: suspicious after ${formatDuration(ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS)}, critical after ${formatDuration(ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS)}`,
      processMetadataLine,
      "",
      "## Last Output Excerpt",
      "",
      input.evidence.safeTail ? `\`\`\`text\n${input.evidence.safeTail}\n\`\`\`` : "_No run-log tail was available._",
      "",
      "## Recent Run Events",
      "",
      recentEvents,
      "",
      "## Related Work",
      "",
      "Active child issues:",
      childIssues,
      "",
      "Current source blockers:",
      blockers,
      "",
      "## Decision Checklist",
      "",
      "- Continue or snooze if the run is intentionally quiet.",
      "- Ask the run owner for context if work may be delegated outside the transcript.",
      "- Preserve artifacts, branch state, and useful output before cancellation.",
      "- Cancel or recover through the explicit run recovery controls when authorized.",
      "- Close this issue as a false positive only after recording the reason.",
    ].join("\n");
  }

  function isUniqueStaleRunEvaluationConflict(error: unknown) {
    const maybe = unwrapDatabaseConflictError(error);
    if (!maybe) return false;
    return maybe.code === "23505" &&
      (
        maybe.constraint === "issues_active_stale_run_evaluation_uq" ||
        maybe.constraint_name === "issues_active_stale_run_evaluation_uq" ||
        typeof maybe.message === "string" && maybe.message.includes("issues_active_stale_run_evaluation_uq")
      );
  }

  function isUniqueStrandedIssueRecoveryConflict(error: unknown) {
    const maybe = unwrapDatabaseConflictError(error);
    if (!maybe) return false;
    return maybe.code === "23505" &&
      (
        maybe.constraint === "issues_active_stranded_issue_recovery_uq" ||
        maybe.constraint_name === "issues_active_stranded_issue_recovery_uq" ||
        typeof maybe.message === "string" && maybe.message.includes("issues_active_stranded_issue_recovery_uq")
      );
  }

  async function ensureSourceIssueCommentedForStaleEvaluation(input: {
    sourceIssue: typeof issues.$inferSelect | null;
    evaluationIssue: { id: string; identifier: string | null };
    run: typeof heartbeatRuns.$inferSelect;
  }) {
    if (!input.sourceIssue || ["done", "cancelled"].includes(input.sourceIssue.status)) return false;
    // Idempotency guard: if we've already emitted the escalation comment for this
    // (sourceIssue, evaluationIssue) pair, skip. Without this, every subsequent scan
    // cycle while the evaluation issue is still open re-fires the comment and spams
    // the source-issue thread. The activity log row written below is the persistence
    // record we check against — a single row per pair is enough to suppress repeats
    // even after process restarts.
    const [priorEscalation] = await db
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, input.sourceIssue.companyId),
          eq(activityLog.action, "heartbeat.output_stale_escalated"),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, input.sourceIssue.id),
          sql`${activityLog.details} ->> 'evaluationIssueId' = ${input.evaluationIssue.id}`,
        ),
      )
      .limit(1);
    if (priorEscalation) return false;
    // Evaluation issues are observability-only — do NOT add them to blockedByIssueIds.
    // They are already parented under the source issue. Adding them as hard blockers
    // creates a self-amplifying loop: block → silence → new alert → block again.
    await issuesSvc.addComment(input.sourceIssue.id, [
      "Paperclip detected critical output silence on this issue's active run.",
      "",
      `- Evaluation issue: ${input.evaluationIssue.identifier ?? input.evaluationIssue.id}`,
      `- Run: \`${input.run.id}\``,
      "",
      "Review the evaluation issue above. The active run has not been cancelled.",
    ].join("\n"), { runId: input.run.id });
    await logActivity(db, {
      companyId: input.sourceIssue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: input.run.id,
      action: "heartbeat.output_stale_escalated",
      entityType: "issue",
      entityId: input.sourceIssue.id,
      details: {
        source: "recovery.scan_silent_active_runs",
        evaluationIssueId: input.evaluationIssue.id,
      },
    });
    return true;
  }

  // PEN-2106: the BLO-4467 wedge is an EXTERNAL-LIFECYCLE story — a pod/Job died
  // while its run row stayed `running`, and because external-lifecycle agents are
  // clamped to one concurrent run, that row holds the agent's only slot until it
  // is reaped. None of that holds on a sessioned-local adapter: there is no pod
  // and no Job, and `runningCount` already excludes rows silent past
  // RUN_STALE_SILENCE_MS, so a multi-hour-silent row contributes 0 to
  // concurrency and holds no lock. Asserting the k8s mechanism there sends the
  // reader after a pod that does not exist and invites a cancel to "free" a lock
  // nothing is holding. Both the reopen remedy and the suppression note render
  // through here so the two can't drift apart.
  function staleRunOrphanedRowRemedy(adapterType: string) {
    if (RECOVERY_EXTERNAL_LIFECYCLE_ADAPTER_TYPES.has(adapterType)) {
      return {
        mechanism: "the canonical BLO-4467-family wedge (pod already reaped)",
        remedy:
          "Likely the canonical BLO-4467-family wedge: the run row is `running` but the pod/Job is gone. Force-finish the run (reaper) so the agent's concurrency lock releases — do not just re-close this wrapper.",
      };
    }
    return {
      mechanism: `an orphaned \`running\` row on \`${adapterType}\`, which has no external runtime lifecycle`,
      remedy:
        `\`${adapterType}\` has no external runtime lifecycle, so the BLO-4467 wedge does not apply: there is no external workload to force-finish, and a run silent this long is already excluded from the agent's concurrency accounting, so terminating it frees no capacity. The row is simply orphaned \`running\`. The only route to terminal is \`POST /heartbeat-runs/:runId/cancel\`, which is board-gated — an agent assignee cannot perform it, so escalate to the board rather than re-closing this wrapper.`,
    };
  }

  // BLO-7113: reopen the most-recent closed wrapper to `in_progress` and ping
  // its owner (the resolved manager/CTO) instead of opening wrapper #N+1.
  // Once reopened, subsequent detector sweeps find an OPEN wrapper via
  // findOpenStaleRunEvaluation and return `existing`, so this is self-limiting:
  // exactly one wrapper carries the wedge forward for an operator to action.
  async function escalateStaleRunRefire(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
    sourceIssue: typeof issues.$inferSelect | null;
    closedEvaluation: NonNullable<Awaited<ReturnType<typeof findRecentClosedStaleRunEvaluation>>>;
    priorRefires: number;
    observedSpanMs: number;
    now: Date;
  }) {
    const ownerAgentId =
      input.closedEvaluation.assigneeAgentId ??
      (await resolveStaleRunOwnerAgentId({
        run: input.run,
        runningAgent: input.runningAgent,
        sourceIssue: input.sourceIssue,
      }));
    const [reopened] = await db
      .update(issues)
      .set({
        status: "in_progress",
        startedAt: input.now,
        completedAt: null,
        cancelledAt: null,
        assigneeAgentId: ownerAgentId ?? input.closedEvaluation.assigneeAgentId ?? null,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(issues.id, input.closedEvaluation.id),
          eq(issues.companyId, input.run.companyId),
          eq(issues.originKind, STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND),
          isNull(issues.hiddenAt),
          inArray(issues.status, ["done", "cancelled"]),
        ),
      )
      .returning({ id: issues.id, identifier: issues.identifier });
    // Lost the race (a concurrent sweep already reopened, or an operator
    // touched it). Treat the now-open wrapper as the canonical artifact.
    if (!reopened) return { kind: "existing" as const, evaluationIssueId: input.closedEvaluation.id };

    await issuesSvc.addComment(
      reopened.id,
      [
        "## Re-fire escalation — reopening instead of opening a new wrapper",
        "",
        `The \`stale_active_run_evaluation\` detector has now fired ${input.priorRefires + 1} times for run \`${input.run.id}\` (${input.runningAgent.name}) since this wrapper was closed, spanning ${formatDuration(input.observedSpanMs)} of wall clock.`,
        `That is past the ${STALE_ACTIVE_RUN_EVALUATION_ESCALATION_THRESHOLD}-suppressed-fire threshold, and the fires are spread over enough wall clock (at least ${formatDuration(STALE_ACTIVE_RUN_EVALUATION_ESCALATION_MIN_SPAN_MS)}) to show the \`running\` run row is not draining on its own — closing this wrapper as a false-positive is no longer the right disposition.`,
        "",
        "- This wrapper has been reopened to `in_progress` rather than spawning yet another duplicate review.",
        `- ${staleRunOrphanedRowRemedy(input.runningAgent.adapterType).remedy}`,
        "- Refs: BLO-4467 (completed-run-not-reaped), BLO-7113 (this dedupe).",
      ].join("\n"),
      { runId: input.run.id },
    );
    await logActivity(db, {
      companyId: input.run.companyId,
      actorType: "system",
      actorId: "system",
      agentId: ownerAgentId,
      runId: input.run.id,
      action: "heartbeat.output_stale_refire_escalated",
      entityType: "issue",
      entityId: reopened.id,
      details: {
        source: "recovery.scan_silent_active_runs",
        evaluationIssueId: reopened.id,
        priorRefires: input.priorRefires,
        escalationThreshold: STALE_ACTIVE_RUN_EVALUATION_ESCALATION_THRESHOLD,
        escalationWindowMs: STALE_ACTIVE_RUN_EVALUATION_ESCALATION_WINDOW_MS,
        observedSpanMs: input.observedSpanMs,
        escalationMinSpanMs: STALE_ACTIVE_RUN_EVALUATION_ESCALATION_MIN_SPAN_MS,
      },
    });
    if (ownerAgentId) {
      await deps.enqueueWakeup(ownerAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: withRecoveryModelProfileHint(
          { issueId: reopened.id, staleRunId: input.run.id, sourceIssueId: input.sourceIssue?.id ?? null },
          "status_only",
        ),
        requestedByActorType: "system",
        requestedByActorId: null,
        contextSnapshot: withRecoveryModelProfileHint(
          {
            issueId: reopened.id,
            taskId: reopened.id,
            wakeReason: "issue_assigned",
            source: STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND,
            staleRunId: input.run.id,
            sourceIssueId: input.sourceIssue?.id ?? null,
          },
          "status_only",
        ),
      });
    }
    return { kind: "reopened" as const, evaluationIssueId: reopened.id };
  }

  // BLO-7113: the run is silent and there's no OPEN wrapper, but a wrapper for
  // the SAME run was just closed within the cooldown. Don't open a fresh
  // wrapper — record a running tally on the closed one, and once the tally
  // crosses the threshold, escalate by reopening (see escalateStaleRunRefire).
  async function suppressOrEscalateStaleRunRefire(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
    sourceIssue: typeof issues.$inferSelect | null;
    closedEvaluation: NonNullable<Awaited<ReturnType<typeof findRecentClosedStaleRunEvaluation>>>;
    now: Date;
  }) {
    const windowStart = new Date(input.now.getTime() - STALE_ACTIVE_RUN_EVALUATION_ESCALATION_WINDOW_MS);
    const { count: priorRefires, firstAt } = await countRecentStaleRunRefireComments(
      input.closedEvaluation.id,
      windowStart,
    );
    // PEN-2432: measure the span the fires actually cover — from the earliest
    // one still inside the window through this fire — instead of asserting the
    // window constant. With no prior fire recorded there is nothing to span.
    const observedSpanMs = firstAt ? Math.max(0, input.now.getTime() - firstAt.getTime()) : 0;
    const spanIsEvidence = observedSpanMs >= STALE_ACTIVE_RUN_EVALUATION_ESCALATION_MIN_SPAN_MS;

    if (priorRefires >= STALE_ACTIVE_RUN_EVALUATION_ESCALATION_THRESHOLD && spanIsEvidence) {
      return escalateStaleRunRefire({
        run: input.run,
        runningAgent: input.runningAgent,
        sourceIssue: input.sourceIssue,
        closedEvaluation: input.closedEvaluation,
        priorRefires,
        observedSpanMs,
        now: input.now,
      });
    }

    const fireOrdinal = priorRefires + 1;
    await issuesSvc.addComment(
      input.closedEvaluation.id,
      [
        `${STALE_ACTIVE_RUN_EVALUATION_REFIRE_COMMENT_MARKER} (${fireOrdinal} suppressed re-fire${fireOrdinal === 1 ? "" : "s"} in the last ${formatDuration(STALE_ACTIVE_RUN_EVALUATION_ESCALATION_WINDOW_MS)})`,
        "",
        `The \`stale_active_run_evaluation\` detector fired again for run \`${input.run.id}\` (${input.runningAgent.name}), but ${input.closedEvaluation.identifier} was already closed \`${input.closedEvaluation.status}\` within the last ${formatDuration(STALE_ACTIVE_RUN_EVALUATION_REFIRE_COOLDOWN_MS)}.`,
        `Suppressing a fresh wrapper: the orphaned \`running\` row is ${staleRunOrphanedRowRemedy(input.runningAgent.adapterType).mechanism}, so re-opening a new review every ~10-15 min would only burn a triage slot.`,
        `- Reopening to \`in_progress\` requires ${STALE_ACTIVE_RUN_EVALUATION_ESCALATION_THRESHOLD} suppressed re-fires AND those fires spanning at least ${formatDuration(STALE_ACTIVE_RUN_EVALUATION_ESCALATION_MIN_SPAN_MS)} of wall clock; so far they span ${formatDuration(observedSpanMs)}.`,
      ].join("\n"),
      { runId: input.run.id },
      // PEN-2432: stamp the tally with the DETECTOR's clock, not the database's.
      // The span is measured against `input.now`, and countRecentStaleRunRefireComments
      // derives its window `since` from it too, so a tally written at `defaultNow()`
      // would sit in a different clock domain than the arithmetic that reads it.
      // Identical in production (`now` IS the real clock); the domains can only
      // diverge under an injected clock — which is precisely where a silent
      // disagreement would hide.
      { createdAt: input.now },
    );
    await logActivity(db, {
      companyId: input.run.companyId,
      actorType: "system",
      actorId: "system",
      agentId: input.run.agentId,
      runId: input.run.id,
      action: "heartbeat.output_stale_refire_suppressed",
      entityType: "issue",
      entityId: input.closedEvaluation.id,
      details: {
        source: "recovery.scan_silent_active_runs",
        evaluationIssueId: input.closedEvaluation.id,
        closedStatus: input.closedEvaluation.status,
        suppressedRefireCount: fireOrdinal,
        cooldownMs: STALE_ACTIVE_RUN_EVALUATION_REFIRE_COOLDOWN_MS,
        // PEN-2432: record the measured span so an audit can tell "held below
        // the count" apart from "had the count but not the spacing".
        observedSpanMs,
        escalationMinSpanMs: STALE_ACTIVE_RUN_EVALUATION_ESCALATION_MIN_SPAN_MS,
      },
    });
    return { kind: "suppressed" as const, evaluationIssueId: input.closedEvaluation.id };
  }

  async function createOrUpdateStaleRunEvaluation(input: {
    run: typeof heartbeatRuns.$inferSelect;
    now: Date;
  }) {
    const runningAgent = await getAgent(input.run.agentId);
    if (!runningAgent || runningAgent.companyId !== input.run.companyId) return { kind: "skipped" as const };
    const sourceIssue = await resolveStaleRunSourceIssue(input.run);
    if (sourceIssue && sourceIssue.status === "blocked") {
      return { kind: "skipped" as const };
    }
    const existing = await findOpenStaleRunEvaluation(input.run.companyId, input.run.id);
    if (sourceIssue && isRecoveryOriginIssue(sourceIssue)) {
      await logActivity(db, {
        companyId: input.run.companyId,
        actorType: "system",
        actorId: "system",
        agentId: input.run.agentId,
        runId: input.run.id,
        action: "heartbeat.output_stale_recovery_recursion_refused",
        entityType: "heartbeat_run",
        entityId: input.run.id,
        details: {
          source: "recovery.scan_silent_active_runs",
          sourceIssueId: sourceIssue.id,
          sourceIssueIdentifier: sourceIssue.identifier,
          sourceIssueOriginKind: sourceIssue.originKind,
          existingEvaluationIssueId: existing?.id ?? null,
        },
      });
      return { kind: "skipped" as const };
    }
    const silenceStartedAt = silenceStartedAtForRun(input.run);
    if (sourceIssue && isTerminalIssueStatus(sourceIssue.status)) {
      const terminalEvidence = await latestSameRunSourceTerminalEvidence({
        run: input.run,
        sourceIssue,
        evidenceAfter: silenceStartedAt,
      });
      if (terminalEvidence) {
        return foldSourceResolvedStaleRun({
          run: input.run,
          runningAgent,
          sourceIssue,
          evidence: terminalEvidence,
          existingEvaluation: existing,
          silenceStartedAt,
          silenceAgeMs: silenceAgeMsForRun(input.run, input.now),
          now: input.now,
        });
      }
    }

    // Idle output is expected when the source issue is blocked — skip ticket creation entirely.
    if (sourceIssue?.status === "blocked") return { kind: "skipped" as const };

    // Dedup: if a reviewer has dismissed this run's silence as a false positive, don't re-file.
    // A "continue" decision with a snooze window is allowed to re-arm normally — only an
    // explicit dismissed_false_positive blocks all further alerts for this run.
    if (await hasDismissedFalsePositiveDecision(input.run.companyId, input.run.id)) {
      return { kind: "skipped" as const };
    }

    const prefix = await getCompanyIssuePrefix(input.run.companyId);
    const evidence = await collectStaleRunEvidence({
      run: input.run,
      runningAgent,
      sourceIssue,
      prefix,
      now: input.now,
    });
    const level = (evidence.silenceAgeMs ?? 0) >= ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS ? "critical" : "suspicious";
    if (existing) {
      if (level === "critical" && existing.priority !== "high") {
        await issuesSvc.update(existing.id, {
          priority: "high",
        });
        await issuesSvc.addComment(existing.id, [
          "Critical output silence threshold crossed.",
          "",
          `- Run: \`${input.run.id}\``,
          `- Silent for: ${formatDuration(evidence.silenceAgeMs)}`,
          `- Last output at: ${input.run.lastOutputAt?.toISOString() ?? "none recorded"}`,
        ].join("\n"), { runId: input.run.id });
        await ensureSourceIssueCommentedForStaleEvaluation({
          sourceIssue,
          evaluationIssue: existing,
          run: input.run,
        });
        return { kind: "escalated" as const, evaluationIssueId: existing.id };
      }
      if (level === "critical") {
        await ensureSourceIssueCommentedForStaleEvaluation({
          sourceIssue,
          evaluationIssue: existing,
          run: input.run,
        });
      }
      return { kind: "existing" as const, evaluationIssueId: existing.id };
    }

    // BLO-7113: no OPEN wrapper, but if one for this same run was closed within
    // the cooldown, suppress a fresh wrapper (the re-fire-on-reaped-row noise
    // mode) and tally it instead — escalating by reopen after the threshold.
    const recentlyClosed = await findRecentClosedStaleRunEvaluation(input.run.companyId, input.run.id, input.now);
    if (recentlyClosed) {
      // Defer to the continue/re-arm mechanism when the agent explicitly chose
      // to keep watching — that path is meant to re-create after its window.
      const cooldownSince = new Date(input.now.getTime() - STALE_ACTIVE_RUN_EVALUATION_REFIRE_COOLDOWN_MS);
      const rearmed = await hasRecentStaleRunWatchdogDecision(input.run.companyId, input.run.id, cooldownSince);
      if (!rearmed) {
        return suppressOrEscalateStaleRunRefire({
          run: input.run,
          runningAgent,
          sourceIssue,
          closedEvaluation: recentlyClosed,
          now: input.now,
        });
      }
    }

    const ownerAgentId = await resolveStaleRunOwnerAgentId({ run: input.run, runningAgent, sourceIssue });
    const description = buildStaleRunEvaluationDescription({
      run: input.run,
      runningAgent,
      sourceIssue,
      prefix,
      evidence,
      level,
      now: input.now,
    });
    let evaluation: Awaited<ReturnType<typeof issuesSvc.create>>;
    try {
      evaluation = await issuesSvc.create(input.run.companyId, {
        title: `Review silent active run for ${runningAgent.name}`,
        description,
        status: "todo",
        priority: level === "critical" ? "high" : "medium",
        parentId: sourceIssue && !["done", "cancelled"].includes(sourceIssue.status) ? sourceIssue.id : null,
        projectId: sourceIssue?.projectId ?? null,
        goalId: sourceIssue?.goalId ?? null,
        billingCode: sourceIssue?.billingCode ?? null,
        assigneeAgentId: ownerAgentId,
        assigneeAdapterOverrides: recoveryAssigneeAdapterOverrides("status_only"),
        originKind: STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND,
        originId: input.run.id,
        originRunId: input.run.id,
        originFingerprint: staleActiveRunOriginFingerprint(input.run.companyId, input.run.id),
      });
    } catch (error) {
      if (!isUniqueStaleRunEvaluationConflict(error)) throw error;
      const raced = await findOpenStaleRunEvaluation(input.run.companyId, input.run.id);
      if (!raced) throw error;
      return { kind: "existing" as const, evaluationIssueId: raced.id };
    }

    await logActivity(db, {
      companyId: input.run.companyId,
      actorType: "system",
      actorId: "system",
      agentId: ownerAgentId,
      runId: input.run.id,
      action: "heartbeat.output_stale_detected",
      entityType: "issue",
      entityId: evaluation.id,
      details: {
        source: "recovery.scan_silent_active_runs",
        level,
        sourceIssueId: sourceIssue?.id ?? null,
        silenceAgeMs: evidence.silenceAgeMs,
        lastOutputAt: input.run.lastOutputAt?.toISOString() ?? null,
      },
    });
    if (level === "critical") {
      await ensureSourceIssueCommentedForStaleEvaluation({
        sourceIssue,
        evaluationIssue: evaluation,
        run: input.run,
      });
    }
    if (ownerAgentId) {
      await deps.enqueueWakeup(ownerAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: withRecoveryModelProfileHint({
          issueId: evaluation.id,
          staleRunId: input.run.id,
          sourceIssueId: sourceIssue?.id ?? null,
        }, "status_only"),
        requestedByActorType: "system",
        requestedByActorId: null,
        contextSnapshot: withRecoveryModelProfileHint({
          issueId: evaluation.id,
          taskId: evaluation.id,
          wakeReason: "issue_assigned",
          source: STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND,
          staleRunId: input.run.id,
          sourceIssueId: sourceIssue?.id ?? null,
        }, "status_only"),
      });
    }
    return { kind: "created" as const, evaluationIssueId: evaluation.id };
  }

  async function scanSilentActiveRuns(opts?: { now?: Date; companyId?: string; issueCreatedAtGte?: Date | null }) {
    const now = opts?.now ?? new Date();
    const suspicionBefore = new Date(now.getTime() - ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS);
    let candidates = await db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          opts?.companyId ? eq(heartbeatRuns.companyId, opts.companyId) : undefined,
          eq(heartbeatRuns.status, "running"),
          sql`coalesce(
            case when ${heartbeatRuns.lastOutputAt} is not null or ${heartbeatRuns.lastUsefulActionAt} is not null then
              greatest(
                coalesce(${heartbeatRuns.lastOutputAt}, 'epoch'::timestamptz),
                coalesce(${heartbeatRuns.lastUsefulActionAt}, 'epoch'::timestamptz)
              )
            end,
            ${heartbeatRuns.processStartedAt},
            ${heartbeatRuns.startedAt},
            ${heartbeatRuns.createdAt}
          ) <= ${suspicionBefore.toISOString()}::timestamptz`,
          // Exclude lifecycle markers and adapter invocations; only flag on meaningful tool/log output.
          sql`not exists (
            select 1
            from ${heartbeatRunEvents}
            where ${heartbeatRunEvents.companyId} = ${heartbeatRuns.companyId}
              and ${heartbeatRunEvents.runId} = ${heartbeatRuns.id}
              and ${heartbeatRunEvents.eventType} not in ('lifecycle', 'adapter.invoke', 'error')
              and ${heartbeatRunEvents.createdAt} > ${suspicionBefore.toISOString()}::timestamptz
          )`,
        ),
      )
      .orderBy(asc(heartbeatRuns.createdAt))
      .limit(100);

    if (opts?.issueCreatedAtGte) {
      const issueIds = [...new Set(candidates.flatMap((run) => {
        const context = parseObject(run.contextSnapshot);
        const issueId = context.issueId ?? context.taskId;
        return typeof issueId === "string" && issueId.length > 0 ? [issueId] : [];
      }))];
      const eligibleIssueIds = new Set(
        issueIds.length > 0
          ? (await db.select({ id: issues.id }).from(issues).where(and(
              inArray(issues.id, issueIds),
              gte(issues.createdAt, opts.issueCreatedAtGte),
            ))).map((issue) => issue.id)
          : [],
      );
      candidates = candidates.filter((run) => {
        const context = parseObject(run.contextSnapshot);
        const issueId = context.issueId ?? context.taskId;
        return typeof issueId === "string" && eligibleIssueIds.has(issueId);
      });
    }

    const result = {
      scanned: candidates.length,
      created: 0,
      existing: 0,
      escalated: 0,
      folded: 0,
      snoozed: 0,
      suppressed: 0,
      reopened: 0,
      skipped: 0,
      evaluationIssueIds: [] as string[],
    };

    for (const run of candidates) {
      if (await latestActiveOutputQuietUntilDecision(run.companyId, run.id, now)) {
        result.snoozed += 1;
        continue;
      }
      const outcome = await createOrUpdateStaleRunEvaluation({ run, now });
      if (outcome.kind === "created") result.created += 1;
      else if (outcome.kind === "existing") result.existing += 1;
      else if (outcome.kind === "escalated") result.escalated += 1;
      else if (outcome.kind === "folded") result.folded += 1;
      else if (outcome.kind === "suppressed") result.suppressed += 1;
      else if (outcome.kind === "reopened") result.reopened += 1;
      else result.skipped += 1;
      if ("evaluationIssueId" in outcome && outcome.evaluationIssueId) {
        result.evaluationIssueIds.push(outcome.evaluationIssueId);
      }
    }

    return result;
  }

  async function recordWatchdogDecision(input: {
    runId: string;
    actor: WatchdogDecisionActor;
    decision: "snooze" | "continue" | "dismissed_false_positive";
    evaluationIssueId?: string | null;
    reason?: string | null;
    snoozedUntil?: Date | null;
    createdByRunId?: string | null;
    now?: Date;
  }) {
    const [run] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, input.runId))
      .limit(1);
    if (!run) throw notFound("Heartbeat run not found");

    let evaluationIssue: {
      id: string;
      assigneeAgentId: string | null;
      companyId: string;
      originKind: string;
      originId: string | null;
      hiddenAt: Date | null;
      status: string;
    } | null = null;
    if (input.evaluationIssueId) {
      evaluationIssue = await db
        .select({
          id: issues.id,
          assigneeAgentId: issues.assigneeAgentId,
          companyId: issues.companyId,
          originKind: issues.originKind,
          originId: issues.originId,
          hiddenAt: issues.hiddenAt,
          status: issues.status,
        })
        .from(issues)
        .where(and(eq(issues.id, input.evaluationIssueId), eq(issues.companyId, run.companyId)))
        .then((rows) => rows[0] ?? null);
      if (!evaluationIssue) throw notFound("Evaluation issue not found");
    }

    const boardActor = input.actor.type === "board";
    const assignedRecoveryOwner =
      input.actor.type === "agent" &&
      Boolean(input.actor.agentId) &&
      evaluationIssue !== null &&
      evaluationIssue.originKind === STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND &&
      evaluationIssue.originId === run.id &&
      evaluationIssue.hiddenAt === null &&
      !["done", "cancelled"].includes(evaluationIssue.status) &&
      evaluationIssue?.assigneeAgentId === input.actor.agentId;
    if (!boardActor && !assignedRecoveryOwner) {
      throw forbidden("Only the board or the assigned recovery owner can record watchdog decisions");
    }

    if (evaluationIssue && (
      evaluationIssue.originKind !== STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND ||
      evaluationIssue.originId !== run.id
    )) {
      throw forbidden("Watchdog decision evaluation issue is not bound to the target run");
    }

    if (input.actor.type === "agent" && !evaluationIssue) {
      throw forbidden("Agent watchdog decisions require the target evaluation issue");
    }

    const createdByRunId = input.actor.type === "agent"
      ? input.actor.runId ?? input.createdByRunId ?? null
      : input.actor.type === "board"
        ? input.actor.runId ?? input.createdByRunId ?? null
        : null;
    if (createdByRunId) {
      const [creatorRun] = await db
        .select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, createdByRunId))
        .limit(1);
      const sameCompany = creatorRun?.companyId === run.companyId;
      const sameAgent = input.actor.type !== "agent" || creatorRun?.agentId === input.actor.agentId;
      if (!creatorRun || !sameCompany || !sameAgent) {
        throw forbidden("createdByRunId is not valid for this watchdog decision actor");
      }
    }

    const decisionNow = input.now ?? new Date();
    const effectiveSnoozedUntil = input.decision === "snooze"
      ? input.snoozedUntil ?? null
      : input.decision === "continue"
        ? input.snoozedUntil && input.snoozedUntil > decisionNow
          ? input.snoozedUntil
          : new Date(decisionNow.getTime() + ACTIVE_RUN_OUTPUT_CONTINUE_REARM_MS)
        : null;

    const [row] = await db
      .insert(heartbeatRunWatchdogDecisions)
      .values({
        companyId: run.companyId,
        runId: run.id,
        evaluationIssueId: input.evaluationIssueId ?? null,
        decision: input.decision,
        snoozedUntil: effectiveSnoozedUntil,
        reason: input.reason ?? null,
        createdByAgentId: input.actor.type === "agent" ? input.actor.agentId ?? null : null,
        createdByUserId: input.actor.type === "board" ? input.actor.userId ?? null : null,
        createdByRunId,
      })
      .returning();

    await logActivity(db, {
      companyId: run.companyId,
      actorType: input.actor.type === "agent" ? "agent" : "user",
      actorId: input.actor.type === "agent"
        ? input.actor.agentId ?? "agent"
        : input.actor.type === "board"
          ? input.actor.userId ?? "board"
          : "unknown",
      agentId: input.actor.type === "agent" ? input.actor.agentId ?? null : null,
      runId: run.id,
      action: input.decision === "snooze" ? "heartbeat.watchdog_snoozed" : "heartbeat.watchdog_decision_recorded",
      entityType: "heartbeat_run",
      entityId: run.id,
      details: {
        source: "recovery.record_watchdog_decision",
        decision: input.decision,
        evaluationIssueId: input.evaluationIssueId ?? null,
        snoozedUntil: effectiveSnoozedUntil?.toISOString() ?? null,
        reason: input.reason ?? null,
      },
    });

    return row;
  }

  async function findOpenStrandedIssueRecoveryIssue(companyId: string, sourceIssueId: string) {
    return db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, STRANDED_ISSUE_RECOVERY_ORIGIN_KIND),
          eq(issues.originId, sourceIssueId),
          visibleIssueCondition(),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      )
      .orderBy(desc(issues.createdAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  // Cooldown after a stranded-recovery issue closes before another can fire
  // for the same source. The active-recovery uniqueness index prevents
  // *concurrent* duplicates but doesn't prevent *sequential* re-firing —
  // BLO-3182 spawned 9 separate recoveries over 4 days, each marked done
  // without changing assignment/status, then re-detected as stranded on the
  // next sweep. The recovery agent's "no-op succeeded" runs aren't enough
  // signal on their own to break the loop. Cooldown gives the operator (or
  // the recovery agent on its next chance) breathing room to take a non-
  // automatic action — a manual reassignment, a hold, or marking blocked —
  // before the sweep papers over the underlying problem with another
  // identical recovery.
  //
  // 6 hours: short enough that genuinely transient stranding (e.g. agent
  // pod crash that the harness recovers from) gets a follow-up recovery
  // within one shift; long enough that a CEO/manual hold has time to
  // propagate before the sweep re-fires.
  const STRANDED_ISSUE_RECOVERY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

  async function findRecentClosedStrandedIssueRecoveryIssue(
    companyId: string,
    sourceIssueId: string,
    now: Date,
  ) {
    const cutoff = new Date(now.getTime() - STRANDED_ISSUE_RECOVERY_COOLDOWN_MS);
    return db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, STRANDED_ISSUE_RECOVERY_ORIGIN_KIND),
          eq(issues.originId, sourceIssueId),
          isNull(issues.hiddenAt),
          inArray(issues.status, ["done", "cancelled"]),
          gt(issues.updatedAt, cutoff),
        ),
      )
      .orderBy(desc(issues.updatedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  function isStrandedIssueRecoveryIssue(issue: typeof issues.$inferSelect) {
    return issue.originKind === STRANDED_ISSUE_RECOVERY_ORIGIN_KIND;
  }

  async function buildNestedStrandedRecoveryLine(issue: typeof issues.$inferSelect, prefix: string) {
    const sourceIssueId = readNonEmptyString(issue.originId);
    const sourceIssue = sourceIssueId
      ? await db
        .select({ id: issues.id, identifier: issues.identifier })
        .from(issues)
        .where(and(eq(issues.companyId, issue.companyId), eq(issues.id, sourceIssueId)))
        .then((rows) => rows[0] ?? null)
      : null;
    const sourceLine = sourceIssue
      ? `- Original source issue: ${issueUiLink(sourceIssue, prefix)}`
      : sourceIssueId
        ? `- Original source issue: \`${sourceIssueId}\``
        : "- Original source issue: unknown";

    return [
      "",
      "- Nested recovery: suppressed because this issue is already a `stranded_issue_recovery` issue.",
      sourceLine,
      "- Next action: the assigned recovery owner or board operator should fix the runtime/adapter problem, resolve or reassign the original source issue, then mark this recovery issue done or cancelled.",
    ].join("\n");
  }

  async function resolveStrandedIssueRecoveryOwnerAgentId(
    issue: typeof issues.$inferSelect,
    preferredOwnerAgentId?: string | null,
    dbOrTx: Db | DbTransaction = db,
    excludeAgentIds: readonly string[] = [],
  ) {
    const candidateIds: string[] = [];
    if (preferredOwnerAgentId) candidateIds.push(preferredOwnerAgentId);
    if (issue.assigneeAgentId) {
      const assignee = await getAgent(issue.assigneeAgentId, dbOrTx);
      if (assignee?.reportsTo) candidateIds.push(assignee.reportsTo);
    }
    if (issue.createdByAgentId) {
      const creator = await getAgent(issue.createdByAgentId, dbOrTx);
      if (creator?.reportsTo) candidateIds.push(creator.reportsTo);
      candidateIds.push(issue.createdByAgentId);
    }

    const roleCandidates = await dbOrTx
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, issue.companyId), inArray(agents.role, ["cto", "ceo"])))
      .orderBy(sql`case when ${agents.role} = 'cto' then 0 else 1 end`, asc(agents.createdAt));
    candidateIds.push(...roleCandidates.map((agent) => agent.id));
    if (issue.assigneeAgentId) candidateIds.push(issue.assigneeAgentId);

    const seen = new Set<string>(excludeAgentIds);
    for (const agentId of candidateIds) {
      if (seen.has(agentId)) continue;
      seen.add(agentId);
      const candidate = await getAgent(agentId, dbOrTx);
      if (!candidate || candidate.companyId !== issue.companyId) continue;
      const budgetBlock = await budgetsOn(dbOrTx).getInvocationBlock(issue.companyId, candidate.id, {
        issueId: issue.id,
        projectId: issue.projectId,
      });
      if ((await isAgentInvokable(candidate, dbOrTx)) && !budgetBlock) return candidate.id;
    }

    return null;
  }

  async function resolveInvokableRecoveryAgentId(
    issue: typeof issues.$inferSelect,
    agentId: string | null | undefined,
    dbOrTx: Db | DbTransaction = db,
  ) {
    if (!agentId) return null;
    const candidate = await getAgent(agentId, dbOrTx);
    if (!candidate || candidate.companyId !== issue.companyId) return null;
    const budgetBlock = await budgetsOn(dbOrTx).getInvocationBlock(issue.companyId, candidate.id, {
      issueId: issue.id,
      projectId: issue.projectId,
    });
    return (await isAgentInvokable(candidate, dbOrTx)) && !budgetBlock ? candidate.id : null;
  }

  async function resolveStrandedRecoveryRouting(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    recoveryCause: StrandedRecoveryCause;
    preferredOwnerAgentId?: string | null;
    existingReturnOwnerAgentId?: string | null;
    existingOwnerAgentId?: string | null;
    jobHolderAgentIds: readonly string[];
  }, dbOrTx: Db | DbTransaction = db) {
    // `originalAgentId` intentionally keeps `latestRun.agentId` as the first candidate:
    // `provider_quota` retries need the agent who actually hit the quota, which can
    // diverge from `issue.assigneeAgentId` once THIS function has already escalated
    // ownership to the manager on an earlier sweep — conflating "current assignee" with
    // "the quota-hit run's agent" would retry the manager against a quota that was never
    // theirs. `returnOwnerAgentId` below (used by the `routeToOriginal` re-dispatch causes)
    // wants the opposite priority.
    const originalAgentId = input.latestRun?.agentId ?? input.issue.assigneeAgentId;
    // BLO-20933: prefer the issue's lock-fresh current assignee over the failed run's
    // `agentId`. The two diverge whenever the issue was reassigned after that run started
    // (or the run predates the current assignment) — routing back to a stale run-agent
    // would hand the re-dispatch to someone who is no longer the owner.
    //
    // The recorded return owner is pinned ONLY when the current assignee is this
    // subsystem's own escalation artifact. Once a prior sweep transferred ownership, it
    // also wrote that owner onto the issue (`assigneeAgentId: action.ownerAgentId` below),
    // so `assignee === existingOwnerAgentId` identifies an assignment WE manufactured —
    // there the recorded return owner is the durable truth and reusing the assignee would
    // make the manager the return owner and lose the original assignee permanently.
    //
    // When the assignee is anyone else, a third party genuinely reassigned the issue after
    // the escalation, and that decision outranks our record. Pinning unconditionally here
    // silently reverted such a reassignment from the second sweep onward — a laundering bug
    // inside the laundering fix, re-introducing exactly the misrouting this issue exists to
    // kill. `existingOwnerAgentId ?? existingReturnOwnerAgentId` is the comparison basis so
    // that owner-less actions (a `provider_quota` wait records only a return owner) are
    // still measured against the owner they effectively named.
    const priorRecoveryOwnerAgentId = input.existingOwnerAgentId ??
      input.existingReturnOwnerAgentId ??
      null;
    const assigneeSupersedesRecoveryOwner = input.issue.assigneeAgentId != null &&
      priorRecoveryOwnerAgentId != null &&
      input.issue.assigneeAgentId !== priorRecoveryOwnerAgentId;
    const returnOwnerAgentId =
      (assigneeSupersedesRecoveryOwner ? null : input.existingReturnOwnerAgentId) ??
      input.issue.assigneeAgentId ??
      originalAgentId;
    const routeToOriginal = input.recoveryCause === "process_lost" ||
      input.recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON ||
      input.recoveryCause === "codex_output_inactivity_monitor" ||
      // BLO-20933: an infra-class `stranded_assigned_issue` (pod eviction/preemption/
      // external delete) is nobody's fault — transferring ownerAgentId up the manager
      // ladder for it concentrates load on the manager for an event the current
      // assignee had no part in. Re-dispatch to the existing assignee instead, same as
      // the other transient causes above.
      //
      // Two tests, deliberately kept separate because they answer the question with
      // different evidence:
      //   * ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES — codes that are infra-class by code
      //     ALONE (`job_failed`, `k8s_pod_schedule_failed`, …). No message needed.
      //   * isInfraClassStrandedFailure — the codes that are ambiguous by code alone.
      //     `claude_truncated` is emitted both for a genuine mid-stream crash and for a
      //     pod that vanished before exit could be read, so only the adapter's
      //     pod-removal wording separates them; `k8s_job_deleted_externally` is
      //     unambiguous but is absent from the set above.
      // Neither subsumes the other, so the union is the correct predicate. BLO-20321 —
      // this ticket's live proof instance — is `claude_truncated` + pod-removal text and
      // is matched ONLY by the second test.
      (input.recoveryCause === "stranded_assigned_issue" &&
        (ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES.has(input.latestRun?.errorCode ?? "") ||
          isInfraClassStrandedFailure(input.latestRun)));
    // Waking the agent whose run may have left a Job would delete it, whichever arm named that agent.
    if (isK8sJobCreateThatMayHaveLanded(input.latestRun?.errorCode, input.latestRun?.error)) {
      return {
        ownerAgentId: await resolveStrandedIssueRecoveryOwnerAgentId(input.issue, null, dbOrTx, input.jobHolderAgentIds),
        returnOwnerAgentId,
        routingFallbackReason: "The failed run's Kubernetes Job may exist, so recovery skipped that run's agent.",
      };
    }
    if (input.recoveryCause === "provider_quota") {
      const retryAgentId = await resolveInvokableRecoveryAgentId(input.issue, originalAgentId, dbOrTx);
      // A holder's quota retry would wake it, and its next run deletes the Job.
      if (!retryAgentId || input.jobHolderAgentIds.includes(retryAgentId)) {
        return {
          ownerAgentId: await resolveStrandedIssueRecoveryOwnerAgentId(input.issue, null, dbOrTx, input.jobHolderAgentIds),
          returnOwnerAgentId: originalAgentId,
          routingFallbackReason: retryAgentId
            ? "The quota-retry agent may hold a Kubernetes Job, so quota recovery fell through to the manager ladder."
            : "The original assignee is not invokable; quota recovery fell through to the manager ladder.",
        };
      }
      return {
        ownerAgentId: null,
        returnOwnerAgentId: retryAgentId,
        routingFallbackReason: null,
      };
    }
    const returnOwnerHoldsJob = returnOwnerAgentId !== null && input.jobHolderAgentIds.includes(returnOwnerAgentId);
    if (routeToOriginal && !returnOwnerHoldsJob) {
      const ownerAgentId = await resolveInvokableRecoveryAgentId(input.issue, returnOwnerAgentId, dbOrTx);
      if (ownerAgentId) {
        return { ownerAgentId, returnOwnerAgentId, routingFallbackReason: null };
      }
      return {
        ownerAgentId: await resolveStrandedIssueRecoveryOwnerAgentId(input.issue, null, dbOrTx, input.jobHolderAgentIds),
        returnOwnerAgentId,
        routingFallbackReason: "The original assignee is not invokable; recovery fell through to the manager ladder.",
      };
    }
    return {
      ownerAgentId: await resolveStrandedIssueRecoveryOwnerAgentId(
        input.issue,
        // A transient failure retries the current assignee when the return owner holds a Job.
        routeToOriginal ? input.issue.assigneeAgentId : input.preferredOwnerAgentId,
        dbOrTx,
        input.jobHolderAgentIds,
      ),
      returnOwnerAgentId,
      routingFallbackReason: routeToOriginal
        ? "The return owner's Kubernetes Job may exist, so recovery did not wake that agent."
        : null,
    };
  }

  function buildStrandedIssueRecoveryDescription(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    previousStatus: StrandedPreviousStatus;
    prefix: string;
    originalAssignee: typeof agents.$inferSelect | null;
    recoveryCause?: StrandedRecoveryCause;
    successfulRunHandoffEvidence?: SuccessfulRunHandoffRecoveryEvidence | null;
    sourceAssignee?: Pick<typeof agents.$inferSelect, "id" | "name"> | null;
  }) {
    const sourceIssue = issueUiLink({ identifier: input.issue.identifier, id: input.issue.id }, input.prefix);
    const runLink = input.latestRun
      ? `[\`${input.latestRun.id}\`](/${input.prefix}/agents/${input.latestRun.agentId}/runs/${input.latestRun.id})`
      : "none";
    if (input.recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON) {
      const sourceRunId = input.successfulRunHandoffEvidence?.sourceRunId;
      const sourceRunLink = sourceRunId && input.latestRun
        ? `[\`${sourceRunId}\`](/${input.prefix}/agents/${input.latestRun.agentId}/runs/${sourceRunId})`
        : "unknown";
      const missingDisposition = input.successfulRunHandoffEvidence?.missingDisposition ?? "clear_next_step";
      return [
        "Paperclip exhausted the bounded corrective handoff for a successful run that still has no valid issue disposition.",
        "",
        "This is not a runtime/adapter crash report. The source run succeeded; the remaining problem is the missing `done`, `in_review`, `blocked`, delegated follow-up, or explicit continuation path.",
        "",
        "## Safe Evidence",
        "",
        `- Source issue: ${sourceIssue}`,
        `- Source run: ${sourceRunLink}`,
        `- Corrective handoff run: ${runLink}`,
        `- Source assignee: ${agentUiLink(input.sourceAssignee ?? null, input.prefix)}`,
        `- Latest issue status: \`${input.issue.status}\``,
        `- Latest handoff run status: \`${input.latestRun?.status ?? "unknown"}\``,
        `- Normalized cause: \`${SUCCESSFUL_RUN_MISSING_STATE_REASON}\``,
        `- Missing disposition: \`${missingDisposition}\``,
        "- Suggested manager action: choose and record a valid issue disposition without copying transcript content.",
        "",
        "## Required Action",
        "",
        "- Inspect the source issue and run metadata, not raw transcript excerpts.",
        "- Choose a valid issue disposition: `done`/`cancelled`, `in_review` with an owner, `blocked` with first-class blockers, delegated follow-up work, or an explicit continuation path.",
        "- When the source issue has a clear owner and disposition, mark this recovery issue done.",
      ].join("\n");
    }

    const retryReason = readNonEmptyString(parseObject(input.latestRun?.contextSnapshot)?.retryReason) ?? "unknown";
    const failureSummary = summarizeRunFailureForIssueComment(input.latestRun);
    const isReviewParticipantRecovery = input.recoveryCause === "execution_review_participant_recovery";
    const detectedInvariant = isReviewParticipantRecovery
      ? "execution_review_participant_recovery"
      : "stranded_assigned_issue";
    const requiredAction = isReviewParticipantRecovery
      ? [
        "- Inspect the latest reviewer run and the pending execution-review stage.",
        // This bullet is rendered into the RECOVERY issue's body, so the builder's
        // own "it resolves this issue's active action" would read as the row the
        // agent is looking at. The rendered path already carries the source id;
        // name the target in prose too, at this one site (Ally on #3760).
        "- Fix the reviewer runtime, restore the source issue to `in_review` with a live participant, or, on the source issue, "
          + buildManualResolutionGuidance(input.issue.id),
        "- When the source issue has a live review path or has been intentionally resolved, mark this recovery issue done.",
      ]
      : [
        "1. **Inspect first**: read the latest run linked above and identify whether the failure is transient or environmental.",
        "2. **Default action — re-wake the original assignee.** Leave the source issue's existing assignee unchanged unless they provably lack a required capability.",
        "3. **Reassign only when the original assignee cannot do the work.** Name the missing tool, MCP, or skill in the source-issue comment.",
        "4. **Mark blocked for environmental failures** that require a human to repair a workspace, runtime, or credential.",
        "5. **When the source issue has a live execution path or has been intentionally resolved, mark this recovery issue done.**",
      ];

    // Surface the original assignee's name + role + MCP keys + capability
    // blurb so the recovery agent can compare to its own (and any candidate
    // replacement's) capabilities BEFORE reassigning. Closes the BLO-3182
    // gap where CTO reassigned UXDesigner → CTO without realizing UXDesigner
    // had webflow + figma MCPs that CTO doesn't.
    const originalMcpKeys = extractAgentMcpKeys(input.originalAssignee);
    const originalCapabilities = summarizeAgentCapabilities(input.originalAssignee);
    const originalAssigneeName = input.originalAssignee?.name ?? "unknown";
    const originalAssigneeRole = input.originalAssignee?.role ?? "unknown";
    const mcpsLine = originalMcpKeys.length > 0
      ? `- Original assignee MCPs: ${originalMcpKeys.map((k) => `\`${k}\``).join(", ")}`
      : "- Original assignee MCPs: none configured";

    return [
      isReviewParticipantRecovery
        ? "Paperclip exhausted automatic recovery for a pending execution-review participant and created this explicit recovery task."
        : "Paperclip exhausted automatic recovery for an assigned issue and created this explicit recovery task.",
      "",
      "## Source",
      "",
      `- Source issue: ${sourceIssue}`,
      `- Previous source status: \`${input.previousStatus}\``,
      `- Latest retry run: ${runLink}`,
      `- Latest retry status: \`${input.latestRun?.status ?? "unknown"}\``,
      `- Detected invariant: \`${detectedInvariant}\``,
      `- Retry reason: \`${retryReason}\``,
      failureSummary ? `- Failure: ${failureSummary.trim()}` : "- Failure: none recorded",
      "",
      "## Original Assignee Capabilities",
      "",
      `- Original assignee: ${originalAssigneeName} (role: \`${originalAssigneeRole}\`)`,
      mcpsLine,
      originalCapabilities ? `- Capability blurb: ${originalCapabilities}` : "- Capability blurb: none recorded",
      "- Compare against your own capabilities before considering reassignment. If the original assignee has MCPs you don't, they probably need re-waking, not replacing.",
      "",
      "## Ownership",
      "",
      "- Selected owner: the first invokable manager/creator/executive candidate with budget available.",
      "- The original assignee is still the right owner for the *source* issue unless they provably can't do the work; this recovery task exists to diagnose, not to take over.",
      "",
      "## Required Action",
      "",
      ...requiredAction,
    ].join("\n");
  }

  async function ensureStrandedIssueRecoveryIssue(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    previousStatus: StrandedPreviousStatus;
    recoveryCause?: StrandedRecoveryCause;
    successfulRunHandoffEvidence?: SuccessfulRunHandoffRecoveryEvidence | null;
  }) {
    if (isStrandedIssueRecoveryIssue(input.issue)) return null;

    // Retry loop tolerates two concurrency outcomes when many reconcile
    // sweeps race for the same source issue: (a) the partial unique index
    // catches the duplicate INSERT (23505), and (b) PostgreSQL kills one
    // of the racing transactions with a deadlock (40P01) when
    // index/parent/heap locks acquire in different orders. Either way the
    // caller treats the winner's issue as the canonical recovery.
    const MAX_ATTEMPTS = 5;
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const existing = await findOpenStrandedIssueRecoveryIssue(input.issue.companyId, input.issue.id);
      if (existing) return existing;

      // Cooldown: if a recovery for this source recently closed (done or
      // cancelled), don't fire another one. Returns the closed recovery so
      // the caller treats it as the current artifact and skips work; logs
      // surface that we suppressed instead of creating fresh.
      const now = new Date();
      const recentlyClosed = await findRecentClosedStrandedIssueRecoveryIssue(
        input.issue.companyId,
        input.issue.id,
        now,
      );
      if (recentlyClosed) {
        logger.info(
          {
            companyId: input.issue.companyId,
            sourceIssueId: input.issue.id,
            recentRecoveryId: recentlyClosed.id,
            recentRecoveryClosedAt: recentlyClosed.updatedAt,
            cooldownMs: STRANDED_ISSUE_RECOVERY_COOLDOWN_MS,
          },
          "stranded-recovery suppressed by cooldown after recent close",
        );
        return recentlyClosed;
      }

      const ownerAgentId = await resolveStrandedIssueRecoveryOwnerAgentId(input.issue);
      if (!ownerAgentId) return null;

      const prefix = await getCompanyIssuePrefix(input.issue.companyId);
      const sourceAssignee = input.issue.assigneeAgentId
        ? await getAgent(input.issue.assigneeAgentId)
        : null;
      const recoveryCause = input.recoveryCause ?? "stranded_assigned_issue";
      let recovery: Awaited<ReturnType<typeof issuesSvc.create>>;
      try {
        recovery = await issuesSvc.create(input.issue.companyId, {
          title: recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON
            ? `Recover missing next step ${input.issue.identifier ?? input.issue.title}`
            : `Recover stalled issue ${input.issue.identifier ?? input.issue.title}`,
          description: buildStrandedIssueRecoveryDescription({
            issue: input.issue,
            latestRun: input.latestRun,
            previousStatus: input.previousStatus,
            prefix,
            originalAssignee: sourceAssignee,
            recoveryCause,
            successfulRunHandoffEvidence: input.successfulRunHandoffEvidence,
            sourceAssignee,
          }),
          status: "todo",
          priority: input.issue.priority,
          parentId: input.issue.id,
          projectId: input.issue.projectId,
          goalId: input.issue.goalId,
          assigneeAgentId: ownerAgentId,
          assigneeAdapterOverrides: recoveryAssigneeAdapterOverrides("status_only"),
          originKind: STRANDED_ISSUE_RECOVERY_ORIGIN_KIND,
          originId: input.issue.id,
          originRunId: input.latestRun?.id ?? null,
          originFingerprint: [
            STRANDED_ISSUE_RECOVERY_ORIGIN_KIND,
            input.issue.companyId,
            input.issue.id,
            recoveryCause,
            input.latestRun?.id ?? "no-run",
          ].join(":"),
          billingCode: input.issue.billingCode,
          inheritExecutionWorkspaceFromIssueId: input.issue.id,
        });
      } catch (error) {
        lastError = error;
        const code = (error as { code?: string })?.code;
        const isRetryable = isUniqueStrandedIssueRecoveryConflict(error) || code === "40P01";
        if (!isRetryable) throw error;
        const raced = await findOpenStrandedIssueRecoveryIssue(input.issue.companyId, input.issue.id);
        if (raced) return raced;
        if (attempt === MAX_ATTEMPTS - 1) break;
        // Jittered backoff so concurrent retriers don't deadlock again on
        // the same lock-acquisition order.
        await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 40));
        continue;
      }

      await deps.enqueueWakeup(ownerAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: withRecoveryModelProfileHint({
          issueId: recovery.id,
          sourceIssueId: input.issue.id,
          strandedRunId: input.latestRun?.id ?? null,
          recoveryCause,
        }, "status_only"),
        requestedByActorType: "system",
        requestedByActorId: null,
        contextSnapshot: withRecoveryModelProfileHint({
          issueId: recovery.id,
          taskId: recovery.id,
          wakeReason: "issue_assigned",
          source: STRANDED_ISSUE_RECOVERY_ORIGIN_KIND,
          sourceIssueId: input.issue.id,
          strandedRunId: input.latestRun?.id ?? null,
          recoveryCause,
        }, "status_only"),
      });

      return recovery;
    }

    throw lastError ?? new Error("ensureStrandedIssueRecoveryIssue: exhausted retries with no winner");
  }

  // BLO-37677 AC3.2: a `Record` over the full cause union, not a ternary chain ending in a
  // bare `stranded_assigned_issue` fallthrough. Four causes — `process_lost`,
  // `provider_quota`, `codex_output_inactivity_monitor`,
  // `execution_review_participant_recovery` — reach that literal today, and did so by
  // omission rather than by decision, so a guard that enumerates `IssueRecoveryActionKind`
  // could never fire on any of them: adding a *cause* changed no *kind*. Adding a cause is
  // now a compile error here instead. Their mapping is deliberately unchanged — this makes
  // the collapse explicit, it does not re-kind anything.
  // `Exclude<…, "pr_review_non_convergence">` rather than the bare kind union: the old `as const`
  // ternary returned a 4-literal type, and widening it to all seven would have let the stranded
  // path start minting the one kind this file makes semantically special. It provably never does —
  // the only `kind: "pr_review_non_convergence"` literal in the repo is `escalateStalledSelfReviewPr`
  // — so the invariant is encoded here instead of asserted. (This does NOT address the BLO-37934
  // clobber, which overwrites *to* `stranded_assigned_issue` on an existing row.)
  const STRANDED_RECOVERY_ACTION_KIND_BY_CAUSE: Record<
    StrandedRecoveryCause,
    Exclude<IssueRecoveryActionKind, "pr_review_non_convergence">
  > = {
    [SUCCESSFUL_RUN_MISSING_STATE_REASON]: "missing_disposition",
    workspace_validation_failed: "workspace_validation",
    configuration_incomplete: "configuration_validation",
    stranded_assigned_issue: "stranded_assigned_issue",
    process_lost: "stranded_assigned_issue",
    provider_quota: "stranded_assigned_issue",
    codex_output_inactivity_monitor: "stranded_assigned_issue",
    execution_review_participant_recovery: "stranded_assigned_issue",
  };

  function strandedRecoveryActionKind(cause: StrandedRecoveryCause) {
    return STRANDED_RECOVERY_ACTION_KIND_BY_CAUSE[cause];
  }

  function strandedRecoveryActionFingerprint(input: {
    issue: typeof issues.$inferSelect;
    recoveryCause: StrandedRecoveryCause;
    latestRun: LatestIssueRun;
    blockerIssueIds?: string[];
  }) {
    const blockerIssueIds = [...new Set(input.blockerIssueIds ?? [])].sort();
    const blockerSignature = blockerIssueIds.length > 0
      ? `:blockers=${blockerIssueIds.join(",")}`
      : "";
    // Without the run, an unchanged ownerless action is reused and the Job warning is never posted.
    const jobSignature = isK8sJobCreateThatMayHaveLanded(input.latestRun?.errorCode, input.latestRun?.error)
      ? `:job-may-exist=${input.latestRun?.id}`
      : "";
    if (input.recoveryCause === "workspace_validation_failed") {
      const workspaceFingerprint = readWorkspaceValidationFingerprint(input.latestRun);
      if (workspaceFingerprint) {
        return [
          "source_scoped_recovery",
          input.issue.companyId,
          input.issue.id,
          input.recoveryCause,
          workspaceFingerprint,
        ].join(":") + blockerSignature;
      }
    }
    return [
      "source_scoped_recovery",
      input.issue.companyId,
      input.issue.id,
      input.recoveryCause,
      // Include assignee so a reassignment is a distinct failure signature. NOTE: this does
      // NOT drive the wake-budget reset, despite what this comment claimed before BLO-18996
      // — escalation reassigns the issue to the recovery owner, so this segment changes on
      // every sweep of an unresolved failure. The budget resets on a change of
      // `ownerAgentId` instead; see `upsertSourceScopedUnlocked`.
      input.issue.assigneeAgentId ?? "unassigned",
    ].join(":") + blockerSignature + jobSignature;
  }

  function buildStrandedRecoveryActionEvidence(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    previousStatus: StrandedPreviousStatus;
    recoveryCause: StrandedRecoveryCause;
    sourceAssignee?: typeof agents.$inferSelect | null;
    successfulRunHandoffEvidence?: SuccessfulRunHandoffRecoveryEvidence | null;
  }) {
    const context = parseObject(input.latestRun?.contextSnapshot);
    const workspaceValidation = input.recoveryCause === "workspace_validation_failed"
      ? readWorkspaceValidationPayload(input.latestRun)
      : null;
    // BLO-33655: the two arms of the infra-class union, kept as separate locals so the
    // recorded union below cannot drift from the arm it is built out of. Deliberately NOT
    // gated on `recoveryCause === "stranded_assigned_issue"` the way the routing union is:
    // this field is documented above as recording the classification independent of which
    // cause bucket the run landed in, and a git-transport `workspace_validation_failed`
    // run has relied on that since BLO-31351.
    const infraClassCauseByMessage = isInfraClassStrandedFailure(input.latestRun);
    const infraClassCauseByErrorCode = ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES.has(
      input.latestRun?.errorCode ?? "",
    );
    return {
      sourceIssueId: input.issue.id,
      sourceIdentifier: input.issue.identifier,
      previousStatus: input.previousStatus,
      latestIssueStatus: input.issue.status,
      latestRunId: input.latestRun?.id ?? null,
      // BLO-20263: whose run failed. `upsertSourceScoped` needs this to tell replay of an
      // earlier agent's failure apart from a recovery owner that has since failed on its
      // own run — owner identity alone reads identically in both, and the handoff grant
      // must refresh for the second and not the first.
      latestRunAgentId: input.latestRun?.agentId ?? null,
      latestRunStatus: input.latestRun?.status ?? null,
      latestRunErrorCode: input.latestRun?.errorCode ?? null,
      latestRunFailureSummary: summarizeRunFailureForIssueComment(input.latestRun),
      retryReason: readNonEmptyString(context.retryReason) ?? null,
      recoveryCause: input.recoveryCause,
      // BLO-20933: audit trail for the routing decision above — records whether the
      // terminal cause was classified infrastructure-class (pod eviction/preemption/
      // external delete) independent of which `recoveryCause` bucket it landed in.
      //
      // BLO-33655: this MUST be the same union `resolveStrandedRecoveryRouting` decides
      // on, not just the message arm. It recorded `isInfraClassStrandedFailure` alone
      // until 2026-09-13, so every row routed infra-class by error code ALONE
      // (`job_failed`, `k8s_pod_schedule_failed`, `adapter_failed`, …) was returned to
      // its lane while its own audit trail read `false`. Two senior lanes independently
      // read that column, correctly concluded the classifier was not discriminating, and
      // escalated it — 101 rows disagreed on one measured census. The field is named for
      // "was this cause infra-class?", so it has to answer that question.
      infraClassCause: infraClassCauseByErrorCode || infraClassCauseByMessage,
      // The message arm on its own, under a name that says so. This is what BLO-20933 and
      // BLO-33223 deliberately narrowed (pod-removal wording; `exit code 137`/
      // `reason=OOMKilled` over the whole `reason=` enum), so collapsing it into the union
      // would make that narrowing unauditable. The error-code arm needs no such field: it
      // is set membership over `latestRunErrorCode`, which is already recorded two lines
      // above, so it stays recomputable from the evidence block alone.
      infraClassCauseByMessage,
      originalAssigneeMcpKeys: extractAgentMcpKeys(input.sourceAssignee),
      originalAssigneeCapabilities: summarizeAgentCapabilities(input.sourceAssignee),
      sourceRunId: input.successfulRunHandoffEvidence?.sourceRunId ?? null,
      correctiveRunId: input.successfulRunHandoffEvidence?.correctiveRunId ?? null,
      missingDisposition: input.successfulRunHandoffEvidence?.missingDisposition ?? null,
      handoffAttempt: input.successfulRunHandoffEvidence?.handoffAttempt ?? null,
      maxHandoffAttempts: input.successfulRunHandoffEvidence?.maxHandoffAttempts ?? null,
      ...(workspaceValidation ? { workspaceValidation } : {}),
    };
  }

  async function ensureSourceScopedStrandedRecoveryAction(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    previousStatus: StrandedPreviousStatus;
    recoveryCause?: StrandedRecoveryCause;
    recoveryOwnerAgentId?: string | null;
    successfulRunHandoffEvidence?: SuccessfulRunHandoffRecoveryEvidence | null;
    blockerIssueIds?: string[];
  }, dbOrTx: Db | DbTransaction = db) {
    const actionSvc = dbOrTx === db ? recoveryActionsSvc : issueRecoveryActionService(dbOrTx);
    const recoveryCause = resolveStrandedRecoveryCause(input.latestRun, input.recoveryCause);
    // Read the existing action before the upsert. Two consumers depend on it:
    //   - `existingReturnOwnerAgentId` below, so a repeat takeover cannot overwrite the
    //     originally-recorded return owner with the current (manager) one;
    //   - `previousAttemptAt` further down, to compare against issue.lastActivityAt and
    //     suppress duplicate non-assignee wakes when nothing changed.
    const existingAction = await actionSvc.getActiveForIssue(input.issue.companyId, input.issue.id);
    // Remembered until the action is resolved, or someone else hands the issue back to that agent.
    const jobHolders = new Set(readJobHolderAgentIds(existingAction?.evidence));
    // Every recent run whose create may have landed, not only the latest: a later run does not clear its Job.
    // Only on the first escalation: afterwards the evidence is the memory, so a hand-back stays removed.
    // shortcut: 24h lookback stands in for the Job's lifetime; raise it if Jobs outlive a day.
    const createFailedRuns = existingAction ? [] : await dbOrTx
      .select({ agentId: heartbeatRuns.agentId, errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, input.issue.companyId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.issue.id}`,
          eq(heartbeatRuns.errorCode, "k8s_job_create_failed"),
          gte(heartbeatRuns.createdAt, new Date(Date.now() - 24 * 60 * 60 * 1000)),
        ),
      );
    for (const run of createFailedRuns) {
      if (isK8sJobCreateThatMayHaveLanded(run.errorCode, run.error)) jobHolders.add(run.agentId);
    }
    const { assigneeAgentId } = input.issue;
    if (assigneeAgentId && existingAction?.ownerAgentId != null && existingAction.ownerAgentId !== assigneeAgentId) {
      jobHolders.delete(assigneeAgentId);
    }
    if (input.latestRun && isK8sJobCreateThatMayHaveLanded(input.latestRun.errorCode, input.latestRun.error)) {
      jobHolders.add(input.latestRun.agentId);
    }
    const jobHolderAgentIds = [...jobHolders];
    const routing = await resolveStrandedRecoveryRouting({
      jobHolderAgentIds,
      issue: input.issue,
      latestRun: input.latestRun,
      recoveryCause,
      preferredOwnerAgentId: input.recoveryOwnerAgentId,
      existingReturnOwnerAgentId: existingAction?.returnOwnerAgentId,
      existingOwnerAgentId: existingAction?.ownerAgentId,
    }, dbOrTx);
    const ownerAgentId = routing.ownerAgentId;
    // BLO-18996: the single predicate for "will any sweep wake an owner for this action".
    // The wake budget and the wake path have to agree, and previously they were written as
    // two separate expressions that disagreed on exactly one shape: `provider_quota` is
    // monitor-only ONLY when it has no owner, but the budget condition excluded the cause
    // outright. `resolveStrandedRecoveryRouting` gives provider-quota a manager-ladder owner
    // whenever the quota-hit agent is not invokable, and that shape takes the `wake_owner`
    // branch below and clears every early return in
    // `enqueueSourceScopedStrandedRecoveryWake` — so it woke an owner forever on a null
    // budget. Deriving all of it from one boolean is what stops that drift recurring.
    const wakesOwner = Boolean(ownerAgentId) &&
      recoveryCause !== "workspace_validation_failed" &&
      recoveryCause !== "configuration_incomplete";
    const sourceAssignee = input.issue.assigneeAgentId
      ? await getAgent(input.issue.assigneeAgentId, dbOrTx)
      : null;
    const now = new Date();
    const boundsAtCreation = wakesOwner ? recoveryActionBoundsAtCreation(now) : null;

    const previousAttemptAt = existingAction?.lastAttemptAt
      ? new Date(existingAction.lastAttemptAt as Date | string)
      : null;
    const hasNewActivitySinceLastAttempt = !previousAttemptAt
      || input.issue.lastActivityAt > previousAttemptAt;

    const isUnchangedAction = existingAction != null &&
      existingAction.cause === recoveryCause &&
      existingAction.fingerprint === strandedRecoveryActionFingerprint({
        issue: input.issue,
        recoveryCause,
        latestRun: input.latestRun,
        blockerIssueIds: input.blockerIssueIds,
      });

    // Neither shape has a wake budget left to spend, so re-upserting an unchanged action
    // would only increment attemptCount and re-run the escalation's side effects on every
    // sweep — including the Slack-forwarded `needs_human_decision`. Reuse it instead. See
    // `shouldReuseStrandedRecoveryAction` for why the owner-equality clause is load-bearing
    // in both directions. Measured on BLO-27999 before this: attemptCount 748 against
    // maxAttempts 5, and 208 `needs_human_decision` emissions in 10.3h.
    if (existingAction && shouldReuseStrandedRecoveryAction({
      existingStatus: existingAction.status,
      existingOwnerAgentId: existingAction.ownerAgentId ?? null,
      routedOwnerAgentId: ownerAgentId ?? null,
      isUnchangedAction,
    })) {
      return { action: existingAction, hasNewActivitySinceLastAttempt, unchangedWithoutWakeBudget: true };
    }

    const action = await actionSvc.upsertSourceScoped({
      companyId: input.issue.companyId,
      sourceIssueId: input.issue.id,
      kind: strandedRecoveryActionKind(recoveryCause),
      ownerType: recoveryCause === "provider_quota" && !ownerAgentId ? "system" : ownerAgentId ? "agent" : "board",
      ownerAgentId,
      previousOwnerAgentId: input.issue.assigneeAgentId,
      returnOwnerAgentId: routing.returnOwnerAgentId,
      cause: recoveryCause,
      fingerprint: strandedRecoveryActionFingerprint({
        issue: input.issue,
        recoveryCause,
        latestRun: input.latestRun,
        blockerIssueIds: input.blockerIssueIds,
      }),
      evidence: {
        ...buildStrandedRecoveryActionEvidence({
          issue: input.issue,
          latestRun: input.latestRun,
          previousStatus: input.previousStatus,
          recoveryCause,
          sourceAssignee,
          successfulRunHandoffEvidence: input.successfulRunHandoffEvidence,
        }),
        failureSummary: summarizeRunFailureForIssueComment(input.latestRun)?.trim() ?? null,
        routingFallbackReason: routing.routingFallbackReason,
        ...(jobHolderAgentIds.length > 0 ? { jobHolderAgentIds } : {}),
      },
      nextAction: recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON
        ? "Choose and record a valid issue disposition without copying transcript content."
        : recoveryCause === "process_lost"
          ? "Retry the original assignee from durable progress without redoing completed steps."
        : recoveryCause === "provider_quota"
          ? "Wait for provider quota recovery, then retry the original assignee; do not wake a takeover owner."
        : recoveryCause === "codex_output_inactivity_monitor"
          ? "Retry the same agent from durable progress after the output-inactivity termination."
        : recoveryCause === "workspace_validation_failed"
          // BLO-19924: reachable via BLO-32628's branch-containment park, which keeps this
          // cause on `provenance.ancestryVerdict: "diverged"` (a positively confirmed
          // divergence). An earlier revision of that change deleted this arm as
          // "unreachable" and broke heartbeat-workspace-branch-containment.test.ts, which
          // is its positive control.
          ? readWorkspaceValidationPayload(input.latestRun)?.reason === "git_worktree_branch_incoherence"
            ? "Repair the source issue git worktree branch incoherence, or choose a new execution workspace, before resuming adapter execution."
            : "Repair the source issue workspace link, project workspace cwd, or git checkout before resuming adapter execution."
        : recoveryCause === "configuration_incomplete"
          ? "Bind the missing secret(s) named in the run failure to the agent/project/routine env before resuming adapter execution."
        : recoveryCause === "execution_review_participant_recovery"
          ? "Repair the failed review participant path, restore the source issue to in_review with a live reviewer, or "
            + buildManualResolutionGuidance(input.issue.id)
        : "Restore a live execution path, fix the runtime/adapter failure, or "
          + buildManualResolutionGuidance(input.issue.id),
      wakePolicy: recoveryCause === "provider_quota" && !ownerAgentId
        ? {
          type: "monitor_only",
          reason: recoveryCause,
        }
        : recoveryCause === "workspace_validation_failed" || recoveryCause === "configuration_incomplete"
        ? {
          type: "manual_repair_required",
          reason: recoveryCause,
          ownerAgentId,
        }
        : ownerAgentId
        ? {
          type: "wake_owner",
          reason: "source_scoped_recovery_action",
          ownerAgentId,
        }
        : {
          type: "board_escalation",
          reason: "no_invokable_recovery_owner",
        },
      monitorPolicy: recoveryCause === "provider_quota" && !ownerAgentId
        ? { type: "wait_recovery", retryAgentId: routing.returnOwnerAgentId }
        : null,
      // Only the wake-owner shape gets creation-time bounds. The monitor-only and
      // manual-repair shapes deliberately remain unbounded because neither path
      // performs an owner wake. `upsertSourceScoped` preserves these fields after
      // insertion, so owner churn cannot turn this into a sliding horizon.
      maxAttempts: boundsAtCreation?.maxAttempts ?? null,
      timeoutAt: boundsAtCreation?.timeoutAt ?? null,
      lastAttemptAt: now,
    });

    return { action, hasNewActivitySinceLastAttempt, unchangedWithoutWakeBudget: false };
  }

  async function enqueueSourceScopedStrandedRecoveryWake(input: {
    action: Awaited<ReturnType<typeof recoveryActionsSvc.upsertSourceScoped>>;
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    // BLO-32566 (review): the id of the newest run on this issue when it carries
    // `statusOnlyDocumentWriteRefusedAt`, else null. Threaded in rather than read
    // off `input.latestRun` — see the gate below for why that read was unsound —
    // and resolved by the caller so the escalation activity row, written inside
    // the escalation transaction that precedes this call, can record the same fact.
    documentWriteRefusedRunId: string | null;
    recoveryCause: StrandedRecoveryCause;
    hasNewActivitySinceLastAttempt: boolean;
    expectedLockOwnerState?: IssueLockOwnerState | null;
  }) {
    if (input.recoveryCause === "provider_quota" && !input.action.ownerAgentId) return;
    if (input.recoveryCause === "workspace_validation_failed" || input.recoveryCause === "configuration_incomplete") return;
    if (!input.action.ownerAgentId) return;
    // BLO-18996 (review follow-up): the attempt this wake spends was already committed.
    // `recoveryActionsSvc` runs on the outer `db`, not on `escalateStrandedAssignedIssue`'s
    // transaction, so `upsertSourceScoped`'s `attemptCount` increment is durable before we
    // get here and the surrounding rollback cannot take it back. Without a refund an enqueue
    // that woke nobody burns budget anyway — five such sweeps retire the action having woken
    // nobody, while the exhaustion notice reports five wakes.
    //
    // "Woke nobody" is NOT just a throw. `enqueueWakeup` returns null on nine separate
    // non-delivery paths — provider-capacity deferral (`checkPenstockAvailabilityForAgent`),
    // an active tree pause hold, heartbeat/wake-on-demand disabled, cooldown, the
    // no-actionable-timer-work skip — and every one of those either writes a *skipped*
    // request row or nothing at all. None of them queues a run. So the budget must be spent
    // on a non-null return only, which is the sole outcome that means a wake reached the
    // queue. (See the same null-is-not-an-error reading at the blockers-resolved backstop
    // below, `result.deferredOrFailed`.)
    //
    // Refunding every null cannot reopen the unbounded loop this PR exists to close: a
    // permanently-deferred owner is still retired by `timeoutAt`, the creation-anchored
    // horizon in `strandedRecoveryWakeAttemptsExhausted`, which no sweep rewrites and which
    // does not depend on `attemptCount` moving at all. Attempts bound delivered-but-
    // unproductive wakes; the horizon bounds wall-clock regardless of delivery.
    const reservedOwnerAgentId = input.action.ownerAgentId;
    const reservedAttemptCount = input.action.attemptCount;
    const refundUnspentWakeAttempt = async (
      cause: "enqueue_threw" | "enqueue_not_delivered",
      error?: unknown,
    ) => {
      const release = () =>
        recoveryActionsSvc.releaseWakeAttempt({
          companyId: input.issue.companyId,
          actionId: input.action.id,
          expectedOwnerAgentId: reservedOwnerAgentId,
          expectedAttemptCount: reservedAttemptCount,
        });
      try {
        await release();
      } catch (firstError) {
        // One retry, because the failure mode this compensates for is a transient database
        // blip and a second attempt is nearly free. If it still fails we must not rethrow —
        // on the `enqueue_threw` path that would mask the enqueue's own error, which is the
        // more diagnostic one. But it must not vanish either: a swallowed refund leaves the
        // attempt spent for a wake nobody received, so record it under a stable message that
        // can be counted. Bounded damage by construction — over-counting is at most one
        // attempt per failed refund against a 5-attempt budget that `timeoutAt` also bounds,
        // so the degradation is a slightly early retirement with a comment on the issue, not
        // a silent loop.
        try {
          await release();
        } catch (secondError) {
          logger.warn(
            {
              err: secondError,
              firstErr: firstError,
              enqueueErr: error,
              cause,
              companyId: input.issue.companyId,
              issueId: input.issue.id,
              recoveryActionId: input.action.id,
              attemptCount: input.action.attemptCount,
              maxAttempts: input.action.maxAttempts,
            },
            "recovery wake attempt refund failed after retry; budget over-counted by one attempt",
          );
        }
      }
    };
    // BLO-19124: the exhaustion gate must refund too, and it has to sit BELOW the closure
    // above so it can reach it. The reserve at `issue-recovery-actions.ts:508` is
    // unconditional — every sweep of an already-exhausted row commits `attemptCount + 1` —
    // while this gate returns without spending a wake. Before this refund the two were
    // asymmetric, so an exhausted row gained +1 per sweep forever: monotonic, unbounded, and
    // the reason a live row read `attemptCount: 30` against `maxAttempts: 5` (~30 sweeps, of
    // which only 5 ever woke anyone). Refunding makes reserve-then-return net zero, so the
    // counter FREEZES at the number of wakes actually delivered instead of counting sweeps.
    //
    // This cannot un-exhaust the row or leak an extra wake. The refund lands on
    // `maxAttempts` and the next sweep's reserve puts it back at `maxAttempts + 1`, which
    // re-trips this same gate before any enqueue — so the delivered-wake ceiling is unchanged
    // at exactly `maxAttempts`, and `timeoutAt` still bounds wall-clock independently.
    if (strandedRecoveryWakeAttemptsExhausted(input.action)) {
      // BLO-19124: `strandedRecoveryWakeAttemptsExhausted` is DISJUNCTIVE — true for the
      // attempt budget OR for `timeoutAt <= now` — so the bound cannot be hardcoded here.
      // It was, and that mislabelled the dominant population rather than an edge case: no
      // production row has ever reached the budget (0 of 245; the distribution caps at 4
      // against a budget of 5) while every observed retirement came from the horizon. A
      // fixed `attempt_budget` therefore reported wall-clock retirements as budget
      // retirements, inverting this ticket's own central finding — that wall-clock, not
      // attempts, is the binding constraint. `retiringBound` is written with `coalesce`, so
      // the first writer wins PERMANENTLY, and `escalateExpiredWakeHorizons` cannot correct
      // it afterwards because that sweep is gated on `status = 'active'` and this row is
      // already `escalated`. The mislabel is unrecoverable, which is why it is discriminated
      // at the call site instead of being repaired downstream.
      //
      // PEN-4013: that invariant holds across all four writers, but only since PEN-4013 —
      // it was previously true of three. `resolveActiveForIssue` matches `escalated` as
      // well as `active`, so a manual discharge used to overwrite an already-written bound
      // with `discharged`. It now coalesces like the rest.
      //
      // The comparison is `>`, not the backstop's `>=`, because this call site reads a row
      // whose attempt is ALREADY RESERVED (`attemptAlreadyReserved` defaults to true).
      // Using `>=` here would attribute the last legitimate wake to the budget.
      const attemptBudgetReached = input.action.maxAttempts !== null &&
        input.action.attemptCount > input.action.maxAttempts;
      const pendingWake = !attemptBudgetReached && await hasPendingRecoveryWakeRun(input.action.id);
      const ceilingMs = recoveryActionBoundsConfig().timeoutMs
        * PENDING_RECOVERY_WAKE_CEILING_TIMEOUT_MULTIPLIER;
      const createdAt = input.action.createdAt instanceof Date
        ? input.action.createdAt
        : new Date(input.action.createdAt ?? NaN);
      const ceilingReached = pendingWake && Number.isFinite(createdAt.getTime())
        && createdAt.getTime() + ceilingMs <= Date.now();
      if (pendingWake && !ceilingReached) {
        await refundUnspentWakeAttempt("enqueue_not_delivered");
        return;
      }
      const retiringBound = attemptBudgetReached
        ? "attempt_budget"
        : (pendingWake && ceilingReached
          ? "pending_wake_ceiling"
          : "timeout_horizon");
      const retireAndRefund = () => recoveryActionsSvc.retireAndReleaseWakeAttempt({
        companyId: input.issue.companyId,
        actionId: input.action.id,
        expectedOwnerAgentId: reservedOwnerAgentId,
        expectedAttemptCount: reservedAttemptCount,
        retiringBound,
      });
      // PEN-3989 (Ally review of #2607): this is the RETURN VALUE of the UPDATE, not "the
      // call did not throw". `retireAndReleaseWakeAttempt`'s predicate is a CAS on owner +
      // attempt count; a sweep that re-homes the action between the reserve above and this
      // call matches zero rows and resolves with no error. Reading the absence of a throw as
      // proof of retirement announced a retirement that had not happened — see that
      // function's doc comment for the three consequences.
      //
      // PEN-4033 (Ally review of #2703): it is also the row ITSELF, not a boolean. Everything
      // the announce below needs — the bound the row carries, its status, its refunded
      // attempt count — is read off whichever of the two sources could prove the retirement,
      // never derived from `input.action`. See the gate for why that distinction has teeth.
      // Structurally the intersection of the two sources — `RetiredWakeAttemptOutcome` from
      // the UPDATE and `IssueRecoveryAction` from the confirm read — narrowed to the three
      // fields the gate and the announce consume, so neither source can smuggle a field in.
      let retiredRow: Pick<IssueRecoveryAction, "status" | "retiringBound" | "attemptCount"> | null = null;
      try {
        retiredRow = await retireAndRefund();
      } catch (firstError) {
        // Two failures with the same shape and opposite meanings, which is why they are
        // caught separately rather than under one `catch` (PEN-4033). Collapsing them logged
        // "retirement/refund failed after retry" for a confirm read that threw — a state in
        // which the retry's UPDATE had already returned cleanly, so the most likely reading
        // is that the row IS retired. Pointing an operator at the retirement half there is
        // pointing them at the half that worked, and this subsystem exists because a horizon
        // retirement can commit and then say nothing (PEN-3989).
        let retryThrew = false;
        try {
          retiredRow = await retireAndRefund();
        } catch (retryError) {
          retryThrew = true;
          logger.warn(
            {
              err: retryError,
              firstErr: firstError,
              companyId: input.issue.companyId,
              issueId: input.issue.id,
              recoveryActionId: input.action.id,
              attemptCount: input.action.attemptCount,
              maxAttempts: input.action.maxAttempts,
            },
            "recovery wake retirement/refund failed after retry",
          );
        }
        if (!retryThrew && !retiredRow) {
          // The retry is for a transient database blip, and a blip can land AFTER the
          // commit — the statement succeeded, the client never saw the reply. The retry's
          // CAS then misses because the first call already decremented `attemptCount`, and
          // reading that as "nothing happened" would re-introduce exactly the silence this
          // row exists to end: the row IS retired, and neither the horizon sweep (gated on
          // `status = 'active'`) nor the backstop (gated on `retiring_bound IS NULL`) can
          // pick it up afterwards.
          //
          // One read disambiguates. It cannot distinguish our own first call from a racer
          // that retired the row in the same window — but it does not need to: the
          // pre-state conjunct below still holds, and announcing under a race costs at most
          // a duplicate counter increment that the marker dedup keeps to one notice. That
          // is the tolerance this call site already accepts, and it is strictly better than
          // dropping the only announcement the row will ever get.
          try {
            // PEN-4159 (Ally review of #2743): keyed on the ACTION, not on the issue. The
            // previous read was `getActiveForIssue(companyId, issue.id)`, which asks "what is
            // this issue's most recently updated active-or-escalated action?" and then
            // recovers identity by comparing ids. That returns our row only because a partial
            // unique index — `issue_recovery_actions_active_source_uq` (migration 0097),
            // `UNIQUE (company_id, source_issue_id) WHERE status IN ('active','escalated')` —
            // admits at most one such row per issue, so the `ORDER BY updated_at DESC LIMIT 1`
            // has nothing to choose between and a sibling cannot outrank us.
            //
            // That invariant holds today and this change is behaviour-preserving while it
            // does (`recovery-expired-wake-horizon.test.ts` pins it, so a migration that
            // relaxes the predicate fails there rather than here). It is still the wrong
            // question to ask: the correctness of a silence-critical confirm should not rest
            // on an index 150 migrations away that neither the read nor this call site names.
            // Keyed on the id it rests on nothing — and the failure direction if that
            // invariant ever did break is the one this lineage exists to prevent, a
            // retirement that committed and announced nothing (PEN-3989).
            const confirmed = await recoveryActionsSvc.getById(
              input.issue.companyId,
              input.action.id,
            );
            // PEN-4033: identity only. The bound comparison that used to live here has moved
            // into the gate below, where it is applied to BOTH sources uniformly — and where
            // it reads the row's bound rather than the one this call meant to write.
            //
            // PEN-4159: KEPT, though the read above now makes it redundant by construction.
            // It costs one comparison and it is the only thing standing between a future
            // mis-keyed read and an announce about someone else's row; a read being exact is
            // not a licence to stop checking that it was.
            if (confirmed?.id === input.action.id) retiredRow = confirmed;
          } catch (confirmError) {
            logger.warn(
              {
                err: confirmError,
                firstErr: firstError,
                companyId: input.issue.companyId,
                issueId: input.issue.id,
                recoveryActionId: input.action.id,
                attemptCount: input.action.attemptCount,
                maxAttempts: input.action.maxAttempts,
              },
              // Deliberately NOT the message above. The retry's UPDATE resolved and reported
              // no match, which is positive evidence that the first call committed and
              // decremented `attemptCount`; what failed is the read that would have proved
              // it. The announce is skipped either way — this records which half is missing,
              // so the operator looks at the row rather than at the write.
              "recovery wake retirement likely committed but could not be confirmed",
            );
          }
        }
      }
      // PEN-3989: the third `timeout_horizon` writer, and it emitted neither observable
      // either. Same cause as the backstop gate above — see
      // `announceRecoveryHorizonRetirement`.
      //
      // Transition evidence here is TWO conjuncts, because neither is sufficient alone:
      //
      //   - `retiredRow` — the UPDATE matched a row (so the reservation CAS on owner plus
      //     attempt count still held), or the confirm read found the row we were retiring.
      //     Without it, a concurrent re-home silently makes the statement a no-op and every
      //     announcement below is about a row that is still `active`. This was the gap Ally
      //     found on #2607; see `retireAndReleaseWakeAttempt`.
      //   - `input.action.retiringBound === null` — the PRE-STATE read from moments earlier
      //     in this same dispatch. Needed because the UPDATE is deliberately idempotent
      //     (`coalesce` on the bound, a `CASE` on the status) so that a re-run still refunds:
      //     a matched row does not by itself prove THIS call did the transition. This is the
      //     one conjunct that must stay pre-state — it is a claim ABOUT the pre-state.
      //
      // PEN-4033 (Ally review of #2703): everything else is read off `retiredRow`, and that
      // is the fix, not a tidy-up. The bound used to come from the local ternary — our
      // INTENT, computed from `input.action` before the write — so a racer that `coalesce`d
      // `attempt_budget` in between left `matched` true and this path announced a
      // `timeout_horizon` retirement the row does not carry. `retireAndReleaseWakeAttempt`
      // now returns what the `coalesce` and the `CASE` actually resolved to, which makes this
      // gate as exact as the backstop's (`retireWakeAction` returns a row only when its
      // `retiring_bound IS NULL` guard matched, and its caller reads the returned bound).
      // `status` is checked for the same reason: the `CASE` leaves a row that was already
      // `escalated` alone, so a matched row is not proof of a transition to it.
      //
      // A racer landing between the pre-state read and the UPDATE can still make both paths
      // announce; the marker dedup inside the helper keeps that to one notice, and a
      // duplicate counter increment is harmless for a `> 0` alert.
      //
      // `attemptCount` likewise comes from the row and not from `input.action`. The refund
      // has already landed, so the row carries `greatest(attemptCount - 1, 0)` and announcing
      // the unrefunded reserve would report `Attempts: 1` on a row that reads 0 — and, worse,
      // flip `neverDelivered` to false and label a never-woken action as `delivered`, the
      // mislabel PEN-3000 exists to prevent. The derived `- 1` that used to stand here was
      // exact on the ordinary path (the CAS pins `attemptCount` to the reserved count) but
      // NOT on the confirm arm, where a racer-caused CAS miss means our own reserve was never
      // refunded and the row holds a different number entirely.
      //
      // PEN-4006: the bound is tested with `isHorizonRetiringBound` rather than against
      // `timeout_horizon` alone, so the `pending_wake_ceiling` retirement is announced from
      // this writer too — the observable depends on the transition, not on which writer
      // committed it. Reading that test off `retiredRow` is what keeps it exact here: a racer
      // can `coalesce` the row onto a bound this dispatch never asked for, and when that bound
      // is `attempt_budget` the announce must NOT fire, which the local `retiringBound` (our
      // intent) cannot see.
      if (
        retiredRow
        && isHorizonRetiringBound(retiredRow.retiringBound)
        && retiredRow.status === "escalated"
        && input.action.retiringBound === null
      ) {
        try {
          await announceRecoveryHorizonRetirement({
            ...input.action,
            status: "escalated",
            retiringBound: retiredRow.retiringBound,
            attemptCount: retiredRow.attemptCount,
          }, { retiredBy: "stranded_recovery_wake_dispatch" });
        } catch (error) {
          logger.warn(
            {
              err: error,
              actionId: input.action.id,
              sourceIssueId: input.issue.id,
            },
            "failed to announce recovery wake horizon expiry from the stranded wake dispatch",
          );
        }
      }
      return;
    }
    // BLO-32566: a status-only wake cannot write an issue document, so when the
    // newest run on this issue was refused exactly that write, dispatching
    // another status-only wake guarantees the identical 403. The issue then
    // cannot self-heal: only a recorded disposition clears the recovery action,
    // and while the action is active every wake on the issue is status-only —
    // the trap the server's own `resumeGuidance` describes. Reproduced four
    // times (BLO-31222 ×3, then on BLO-32566 itself, where a completed and
    // verified instrument revision could not be landed).
    //
    // This is the same escalation BLO-23197 applied to the successful-run-handoff
    // lane (`successful-run-handoff.ts`); that fix deliberately scoped this lane
    // out as follow-up, and this is the follow-up. `planning_only` is the minimum
    // that clears it: normal model with `allowDocumentUpdates: true`, while
    // deliverable and annotation writes stay barred. A run refused a
    // *deliverable* write is intentionally not escalated — that needs a wider
    // grant than this detector should make on its own — which is why the stamp
    // is scoped to documents at the point of refusal (`issues.ts`).
    //
    // Self-limiting rather than a ratchet: the stamp lives on the newest run
    // row, and the escalated wake creates a new row that cannot carry it (a
    // `planning_only` run is not `statusOnly`, and the stamp is only written on
    // the `statusOnly` branch). So one refusal buys one escalated wake. If that
    // escalated run dies without writing, the next wake is status-only again and
    // may re-refuse — an alternation, not a loop, and still bounded by
    // `maxAttempts` and the creation-anchored `timeoutAt` horizon.
    //
    // `Boolean(...)` guards an absent column, not `undefined`: the row type is
    // `Date | null`, so the only way this reads falsy-by-accident is a
    // projection that omits the field. All four `LatestIssueRun` producers now
    // share `LATEST_ISSUE_RUN_COLUMNS` for that reason — before that, two had
    // hand-copied the column list and would have silently disabled this.
    //
    // BLO-32566 (review): this deliberately does NOT read `input.latestRun`. That
    // parameter is the *sweep's classification run*, not the issue's newest run,
    // and callers narrow or null it for reasons unrelated to the refusal stamp:
    // the terminal-dispatch-race and adoption-handover paths pass `null`
    // outright, and two `in_review` sub-lanes substitute
    // `getLatestIssueRunForAgentStage` (participant + stage) or
    // `getLatestIssueRunSince` (filtered on `contextSnapshot ->> 'interactionId'`).
    // A `source_scoped_recovery_action` wake's own context snapshot — built a few
    // lines below — carries no `interactionId` and no stage, so the run that gets
    // *stamped* can never match either scoped producer: on those lanes the gate
    // would have been false by construction and the trap would have stayed open
    // for exactly the statuses this fix is documented to cover. The caller
    // therefore resolves it from a direct newest-run read for this issue, the
    // same thing the backstop site does inline.
    const documentWriteWasRefused = input.documentWriteRefusedRunId !== null;
    const enqueueOrRefundAttempt: typeof deps.enqueueWakeup = async (agentId, opts) => {
      let queued: Awaited<ReturnType<typeof deps.enqueueWakeup>>;
      try {
        queued = await deps.enqueueWakeup(agentId, opts);
      } catch (error) {
        // Refund, then rethrow so the escalation still fails loudly.
        await refundUnspentWakeAttempt("enqueue_threw", error);
        throw error;
      }
      if (!queued) {
        // PEN-3983: a null return means "nobody was woken" for the paths that write a skipped
        // request row or nothing at all — but NOT for the provider-capacity deferral, which
        // commits a durable `scheduled_retry` run and returns null anyway. Refunding there
        // records a wake that is demonstrably still on its way as never delivered, which is
        // what made `attemptCount: 0` the dominant reading on this fleet. See
        // `hasPendingWakeRunForRecoveryAction` for the measurement.
        let wakeIsStillPending = false;
        try {
          wakeIsStillPending = await hasPendingWakeRunForRecoveryAction(
            input.issue.companyId,
            input.action.id,
            agentId,
          );
        } catch (error) {
          // Fall back to the pre-PEN-3983 behaviour and refund. Over-refunding costs at most
          // one attempt of five and `timeoutAt` bounds the row either way, whereas throwing
          // from here would abort an escalation whose status transition has already committed.
          logger.warn(
            {
              err: error,
              companyId: input.issue.companyId,
              issueId: input.issue.id,
              recoveryActionId: input.action.id,
            },
            "could not determine whether a recovery wake run is still pending; refunding the attempt",
          );
        }
        if (wakeIsStillPending) return queued;
        await refundUnspentWakeAttempt("enqueue_not_delivered");
        return queued;
      }
      // BLO-32566 (review): the work class a stranded wake was DELIVERED at is recorded
      // here, after `enqueueWakeup` returned a queued run, and nowhere earlier. The
      // escalation activity row is written inside a transaction that commits before this
      // function runs, so anything it says about delivery is a prediction: the exhaustion
      // gate above, a missing assignee on the fallback branch, and every null/throw path
      // out of `enqueueWakeup` all end with no wake reaching anyone. Writing the claim on
      // the only path that has a run id makes it true by construction, for the same
      // reason the backstop lane writes its row after its enqueue. The escalation row
      // keeps the gate INPUT (`documentWriteRefusedRunId` — a refusal happened); this row
      // is the OUTCOME (a planning-capable wake went out because of it). Read-only
      // consumers correlate the two on `recoveryActionId` + `recoveryActionAttemptCount`.
      //
      // Logging failure must not surface as an escalation failure: the wake is queued and
      // the attempt is correctly spent, so a rethrow here would re-enter the sweep against
      // a delivered wake. Warn and return the run.
      try {
        await logActivity(db, {
          companyId: input.issue.companyId,
          actorType: "system",
          actorId: "system",
          agentId,
          runId: null,
          action: "issue.updated",
          entityType: "issue",
          entityId: input.issue.id,
          details: {
            source: "recovery.stranded_recovery_wake_dispatched",
            identifier: input.issue.identifier,
            wakeupRunId: queued.id,
            recoveryActionId: input.action.id,
            recoveryActionAttemptCount: input.action.attemptCount,
            recoveryCause: input.recoveryCause,
            recoveryOwnerAgentId: reservedOwnerAgentId,
            idempotencyKey: opts?.idempotencyKey ?? null,
            recoveryWorkClass: documentWriteWasRefused ? "planning_only" : "status_only",
            escalatedAfterDocumentWriteRefusal: documentWriteWasRefused,
            documentWriteRefusedRunId: input.documentWriteRefusedRunId,
          },
        });
      } catch (error) {
        logger.warn(
          {
            err: error,
            companyId: input.issue.companyId,
            issueId: input.issue.id,
            recoveryActionId: input.action.id,
            wakeupRunId: queued.id,
          },
          "stranded recovery wake was delivered but its dispatch activity failed to log",
        );
      }
      return queued;
    };
    const ownerIsNonAssignee = input.action.ownerAgentId !== input.issue.assigneeAgentId;
    if (!input.hasNewActivitySinceLastAttempt && ownerIsNonAssignee && input.action.attemptCount > 1) {
      const assigneeAgentId = input.issue.assigneeAgentId;
      if (!assigneeAgentId) {
        await refundUnspentWakeAttempt("enqueue_not_delivered");
        return;
      }
      await enqueueOrRefundAttempt(assigneeAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "source_scoped_recovery_action",
        idempotencyKey: `source_scoped_recovery_action:${input.action.id}:${input.action.attemptCount}:assignee_fallback`,
        payload: withStrandedRecoveryWakeWorkClass({
          issueId: input.issue.id,
          sourceIssueId: input.issue.id,
          recoveryActionId: input.action.id,
          strandedRunId: input.latestRun?.id ?? null,
          recoveryCause: input.recoveryCause,
          suppressedNonAssigneeWake: true,
        }, documentWriteWasRefused),
        requestedByActorType: "system",
        requestedByActorId: null,
        contextSnapshot: withStrandedRecoveryWakeWorkClass({
          issueId: input.issue.id,
          taskId: input.issue.id,
          wakeReason: "source_scoped_recovery_action",
          skipIssueComment: true,
          source: "issue_recovery_action",
          recoveryActionId: input.action.id,
          sourceIssueId: input.issue.id,
          strandedRunId: input.latestRun?.id ?? null,
          recoveryCause: input.recoveryCause,
          suppressedNonAssigneeWake: true,
        }, documentWriteWasRefused),
        expectedLockOwnerState: input.expectedLockOwnerState,
      });
      return;
    }
    // NOTE (BLO-18996): `attemptCount` restarts at 1 whenever the action's owner changes,
    // and refunds decrement it when no wake was delivered. This key can therefore repeat
    // within one owner sequence after refunded attempts, and across owner sequences after
    // reassignment. That is safe today because nothing dedupes this path on `idempotencyKey`:
    // `enqueueWakeup` coalesces on (companyId, agentId, taskKey). If you ever add
    // idempotency-key dedup here, include the owner and a non-refunded delivery sequence first.
    await enqueueOrRefundAttempt(input.action.ownerAgentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "source_scoped_recovery_action",
      idempotencyKey: `source_scoped_recovery_action:${input.action.id}:${input.action.attemptCount}`,
      payload: withStrandedRecoveryWakeWorkClass({
        issueId: input.issue.id,
        sourceIssueId: input.issue.id,
        recoveryActionId: input.action.id,
        strandedRunId: input.latestRun?.id ?? null,
        recoveryCause: input.recoveryCause,
      }, documentWriteWasRefused),
      requestedByActorType: "system",
      requestedByActorId: null,
      contextSnapshot: withStrandedRecoveryWakeWorkClass({
        issueId: input.issue.id,
        taskId: input.issue.id,
        wakeReason: "source_scoped_recovery_action",
        skipIssueComment: true,
        source: "issue_recovery_action",
        recoveryActionId: input.action.id,
        sourceIssueId: input.issue.id,
        strandedRunId: input.latestRun?.id ?? null,
        recoveryCause: input.recoveryCause,
      }, documentWriteWasRefused),
      expectedLockOwnerState: input.expectedLockOwnerState,
    });
  }

  function readProviderQuotaRetryAt(latestRun: LatestIssueRun, now: Date) {
    const result = parseObject(latestRun?.resultJson);
    const context = parseObject(latestRun?.contextSnapshot);
    const raw = result.providerQuotaRetryNotBefore ??
      result.retryNotBefore ??
      result.transientRetryNotBefore ??
      context.providerQuotaRetryNotBefore ??
      context.transientRetryNotBefore;
    if (typeof raw === "string" || typeof raw === "number" || raw instanceof Date) {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > now.getTime()) return parsed;
    }
    return new Date(now.getTime() + PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS);
  }

  async function ensureProviderQuotaWaitRecoveryMonitor(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    actionId: string;
    agentId: string;
  }) {
    const now = new Date();
    const retryAt = readProviderQuotaRetryAt(input.latestRun, now);
    try {
      return await db.transaction(async (tx) => {
        // The escalation has committed, so this second transaction must prove that
        // the issue is still the exact post-escalation state that authorized the
        // monitor. Adoption, reassignment, resolution, or another recovery writer
        // can otherwise leave a retry attached to stale recovery state.
        await lockIssueOwnership(tx, input.issue.companyId, input.issue.id);
        const [freshIssue] = await tx
          .select()
          .from(issues)
          .where(and(
            eq(issues.companyId, input.issue.companyId),
            eq(issues.id, input.issue.id),
          ))
          .limit(1)
          .for("update");
        if (!freshIssue || freshIssue.status !== input.issue.status || !issueLockOwnerStateMatches(
          {
            executionRunId: input.issue.executionRunId,
            checkoutRunId: input.issue.checkoutRunId,
            assigneeAgentId: input.issue.assigneeAgentId,
          },
          {
            executionRunId: freshIssue.executionRunId,
            checkoutRunId: freshIssue.checkoutRunId,
            assigneeAgentId: freshIssue.assigneeAgentId,
          },
        )) {
          return null;
        }

        // Lock the action before checking its routing/evidence. The action is
        // deliberately narrower than ACTIVE_RECOVERY_ACTION_STATUSES here:
        // `escalated` is a terminal human-attention state and must not receive a
        // scheduler monitor as a side effect of an old post-commit callback.
        const [action] = await tx
          .select()
          .from(issueRecoveryActions)
          .where(and(
            eq(issueRecoveryActions.id, input.actionId),
            eq(issueRecoveryActions.companyId, freshIssue.companyId),
            eq(issueRecoveryActions.sourceIssueId, freshIssue.id),
          ))
          .limit(1)
          .for("update");
        if (!action || action.status !== "active" || action.cause !== "provider_quota" ||
          action.ownerAgentId !== null || action.returnOwnerAgentId !== input.agentId) {
          return null;
        }

        // A recovery action records the run that supplied its evidence. If that
        // evidence is present, the post-commit monitor callback must still be for
        // the same run; an older callback must not arm a retry for a newer action
        // generation. Older rows may lack either field, so absent evidence remains
        // compatible with the pre-evidence schema.
        const actionEvidence = parseObject(action.evidence);
        const actionLatestRunId = readNonEmptyString(actionEvidence.latestRunId);
        const actionLatestRunAgentId = readNonEmptyString(actionEvidence.latestRunAgentId);
        if (
          (actionLatestRunId !== null && actionLatestRunId !== input.latestRun?.id) ||
          (actionLatestRunAgentId !== null && actionLatestRunAgentId !== input.latestRun?.agentId)
        ) {
          return null;
        }

        const existing = await tx
          .select()
          .from(heartbeatRuns)
          .where(and(
            eq(heartbeatRuns.companyId, freshIssue.companyId),
            eq(heartbeatRuns.agentId, input.agentId),
            eq(heartbeatRuns.status, "scheduled_retry"),
            eq(heartbeatRuns.scheduledRetryReason, "provider_quota_recovery"),
            or(
              sql`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId' = ${action.id}`,
              // Compatibility for monitors created before the stable action key
              // was introduced. The reason and issue scope keep this fallback
              // from matching unrelated scheduled retries for the same issue.
              and(
                sql`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId' is null`,
                sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${freshIssue.id}`,
              ),
            ),
          ))
          .orderBy(desc(heartbeatRuns.scheduledRetryAt))
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (existing) return existing;

        const recoveryActionId = action.id;
        const stableIdempotencyKey = `provider_quota_recovery:${recoveryActionId}`;
        const wakeup = await tx
          .insert(agentWakeupRequests)
          .values({
            companyId: freshIssue.companyId,
            agentId: input.agentId,
            source: "automation",
            triggerDetail: "system",
            reason: "provider_quota_recovery",
            payload: withRecoveryModelProfileHint({
              issueId: freshIssue.id,
              recoveryActionId,
              retryOfRunId: input.latestRun?.id ?? null,
              retryReason: "provider_quota_recovery",
              providerQuotaRetryNotBefore: retryAt.toISOString(),
            }, "normal_model"),
            status: "queued",
            requestedByActorType: "system",
            requestedByActorId: null,
            idempotencyKey: stableIdempotencyKey,
            updatedAt: now,
          })
          .returning()
          .then((rows) => rows[0]!);
        const scheduledRun = await tx
          .insert(heartbeatRuns)
          .values({
            companyId: freshIssue.companyId,
            agentId: input.agentId,
            invocationSource: "automation",
            triggerDetail: "system",
            status: "scheduled_retry",
            wakeupRequestId: wakeup.id,
            retryOfRunId: input.latestRun?.id ?? null,
            scheduledRetryAt: retryAt,
            scheduledRetryAttempt: 1,
            scheduledRetryReason: "provider_quota_recovery",
            contextSnapshot: withRecoveryModelProfileHint({
              issueId: freshIssue.id,
              taskId: freshIssue.id,
              recoveryActionId,
              wakeReason: "provider_quota_recovery",
              retryReason: "provider_quota_recovery",
              providerQuotaRetryNotBefore: retryAt.toISOString(),
            }, "normal_model"),
            updatedAt: now,
          })
          .returning()
          .then((rows) => rows[0]!);
        await tx
          .update(agentWakeupRequests)
          .set({ runId: scheduledRun.id, updatedAt: now })
          .where(eq(agentWakeupRequests.id, wakeup.id));
        const [updatedAction] = await tx
          .update(issueRecoveryActions)
          .set({
            monitorPolicy: {
              type: "wait_recovery",
              retryAgentId: input.agentId,
              recoveryActionId,
              scheduledRunId: scheduledRun.id,
              retryAt: retryAt.toISOString(),
            },
            timeoutAt: retryAt,
            updatedAt: now,
          })
          .where(and(
            eq(issueRecoveryActions.id, action.id),
            eq(issueRecoveryActions.companyId, freshIssue.companyId),
            eq(issueRecoveryActions.sourceIssueId, freshIssue.id),
            eq(issueRecoveryActions.status, "active"),
            eq(issueRecoveryActions.cause, "provider_quota"),
            isNull(issueRecoveryActions.ownerAgentId),
            eq(issueRecoveryActions.returnOwnerAgentId, input.agentId),
            ...(actionLatestRunId === null
              ? []
              : [sql`${issueRecoveryActions.evidence} ->> 'latestRunId' = ${actionLatestRunId}`]),
            ...(actionLatestRunAgentId === null
              ? []
              : [sql`${issueRecoveryActions.evidence} ->> 'latestRunAgentId' = ${actionLatestRunAgentId}`]),
          ))
          .returning();
        if (!updatedAction) throw new ProviderQuotaMonitorRollback();
        return scheduledRun;
      });
    } catch (error) {
      if (error instanceof ProviderQuotaMonitorRollback) return null;
      throw error;
    }
  }

  function buildRecoveryIssueInPlaceEscalationComment(input: {
    issue: typeof issues.$inferSelect;
    previousStatus: StrandedPreviousStatus;
    latestRun: LatestIssueRun;
    prefix: string;
  }) {
    const runLink = input.latestRun
      ? runUiLink({ id: input.latestRun.id, agentId: input.latestRun.agentId }, input.prefix)
      : "none";
    const retryReason = readNonEmptyString(parseObject(input.latestRun?.contextSnapshot)?.retryReason) ?? "none";
    const failureSummary = summarizeRunFailureForIssueComment(input.latestRun);
    const workspacePreflightCause = describeWorkspacePreflightRecoveryCause(input.latestRun);

    return [
      "Paperclip stopped automatic stranded-work recovery for this recovery issue.",
      "",
      `- Recovery issue: ${issueUiLink({ identifier: input.issue.identifier, id: input.issue.id }, input.prefix)}`,
      `- Previous status: \`${input.previousStatus}\``,
      `- Latest run: ${runLink}`,
      `- Latest run status: \`${input.latestRun?.status ?? "unknown"}\``,
      `- Retry reason: \`${retryReason}\``,
      failureSummary ? `- Failure: ${failureSummary.trim()}` : "- Failure: none recorded",
      "- Guard: recovery issues do not create nested `stranded_issue_recovery` issues.",
      "",
      workspacePreflightCause
        ? `Next action: ${workspacePreflightCause} Then move this recovery issue out of \`blocked\`.`
        : "Next action: the current recovery owner should inspect the failed run evidence, restore a live execution path or record the manual resolution, then move this recovery issue out of `blocked`.",
    ].join("\n");
  }

  async function escalateStrandedRecoveryIssueInPlace(input: {
    issue: typeof issues.$inferSelect;
    previousStatus: StrandedPreviousStatus;
    latestRun: LatestIssueRun;
    expectedLockOwnerState?: IssueLockOwnerState | null;
  }) {
    const result = await db.transaction(async (tx) => {
      await lockIssueOwnership(tx, input.issue.companyId, input.issue.id);

      // Acquire the graph lock before the issue row. `issuesSvc.update` takes
      // this order for status mutations that touch the issue graph; retaining
      // the same order here avoids an inversion with a concurrent blocker
      // update while still keeping the handover decision and its side effects
      // in one transaction.
      await lockIssueParentMutationCompany(input.issue.companyId, tx);
      const [fresh] = await tx
        .select()
        .from(issues)
        .where(eq(issues.id, input.issue.id))
        .limit(1)
        .for("update");
      if (!fresh || fresh.status !== input.previousStatus && fresh.status !== "blocked") return null;
      if (
        input.expectedLockOwnerState &&
        !issueLockOwnerStateMatches(input.expectedLockOwnerState, {
          executionRunId: fresh.executionRunId,
          checkoutRunId: fresh.checkoutRunId,
          assigneeAgentId: fresh.assigneeAgentId,
        })
      ) return null;

      // PEN-6571: hoisted so the audit payload is captured from the PRE-clear
      // row, and folded into this path's existing `issue.updated` row below.
      // That row already recorded the escalation; what it did not record was
      // the monitor note this clear destroys.
      const monitorClear = buildIssueMonitorClear({
        issue: fresh,
        policy: normalizeIssueExecutionPolicy(fresh.executionPolicy ?? null),
        clearReason: "suppressed_by_status",
      });

      const updated = await issuesSvc.update(
        fresh.id,
        {
          status: "blocked",
          ...monitorClear.patch,
          expectedCurrentStatus: fresh.status,
          expectedCurrentAssigneeAgentId: fresh.assigneeAgentId,
          expectedCurrentCheckoutRunId: fresh.checkoutRunId,
          expectedCurrentExecutionRunId: fresh.executionRunId,
        },
        tx,
      );
      if (!updated) return null;

      const prefix = await getCompanyIssuePrefix(fresh.companyId, tx);
      await issuesSvc.addComment(
        fresh.id,
        buildRecoveryIssueInPlaceEscalationComment({
          issue: fresh,
          previousStatus: input.previousStatus,
          latestRun: input.latestRun,
          prefix,
        }),
        {},
        { authorType: "system" },
        tx,
      );

      const publish = await logActivity(tx as unknown as Db, {
        companyId: fresh.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.updated",
        entityType: "issue",
        entityId: fresh.id,
        details: {
          identifier: fresh.identifier,
          status: "blocked",
          previousStatus: input.previousStatus,
          source: "recovery.reconcile_stranded_recovery_issue",
          // PEN-6577: `clearedAudit`, not `audit` — null when `fresh` held no
          // monitor, so this key means the same thing here as it does on the
          // `escalateStrandedAssignedIssue` sibling below, which reports it off
          // the nullable eligibility builder. `buildIssueMonitorClear` is
          // unconditional, so `audit` here would report an all-empty object as
          // a clear on every escalation of a monitor-less row.
          monitorCleared: monitorClear.clearedAudit,
          latestRunId: input.latestRun?.id ?? null,
          latestRunStatus: input.latestRun?.status ?? null,
          latestRunErrorCode: input.latestRun?.errorCode ?? null,
          originKind: fresh.originKind,
          originId: fresh.originId,
        },
      }, { deferPublish: true });

      return { updated, publish };
    });
    if (!result) return null;
    result.publish();
    return result.updated;
  }

  function isWaitingOnReviewContinuationRun(latestRun: LatestIssueRun) {
    const context = parseObject(latestRun?.contextSnapshot);
    return latestRun?.status === "cancelled" &&
      readNonEmptyString(context.retryReason) === "issue_continuation_needed" &&
      latestRun.errorCode === "issue_continuation_waiting_on_review";
  }

  /**
   * `graceMs` is a required parameter rather than a value this function reads for
   * itself, and that is the point.
   *
   * BLO-24782 review (#1330): this predicate previously called
   * `loadConfig().lapsedMonitorGraceMs` inline, and it runs once per candidate inside
   * `reconcileStrandedAssignedIssues` -- twice, on the paths that consult
   * `hasPersistedDurableWaitPath` as well. `loadConfig()` is not memoized: each call
   * re-reads and re-parses the config file and calls `detectTailnetBindHost()`, which
   * `execFileSync`s `tailscale ip -4` with a 3s timeout whenever
   * `PAPERCLIP_TAILNET_BIND_HOST` is unset -- the default. On the ~90-candidate queue
   * this bound was written for that is ~90-180 uncached loads and subprocess attempts
   * per tick, and where the tailscale binary exists but its daemon is unresponsive the
   * sweep blocks for minutes. That is a liveness hazard inside the very sweep the bound
   * exists to protect, so the fix for one stranding mechanism would have introduced
   * another.
   *
   * Taking the grace as an argument makes the hot-path read unrepresentable instead of
   * merely absent today: there is nowhere in here for a config read to creep back into.
   * Callers resolve it once per sweep pass, which keeps the retune-without-restart
   * property the per-call read was there for -- the next tick picks up a new value.
   */
  function hasActiveMonitorPath(issue: typeof issues.$inferSelect, graceMs: number) {
    if (issue.status === "blocked") return false;
    if (isMonitorNextCheckAtLive(issue.monitorNextCheckAt, Date.now())) return true;

    // BLO-18643: a monitor that has already fired (`status: "triggered"`) but has not
    // yet been rescheduled or cleared is still an active watch, not an absent one --
    // the assignee's next continuation run (or the monitor's own scheduler) owns
    // re-arming `monitorNextCheckAt`. Reading "fired, not yet rescheduled" as "no
    // monitor" let the stranded-assigned sweep race the park gate and re-escalate a
    // deliberate review wait to `blocked` (BLO-16146 recurrence).
    //
    // BLO-24782: that belief has to expire. `derivePersistedMonitorState` synthesizes
    // `status: "triggered"` from `monitorLastTriggeredAt` / `monitorAttemptCount`
    // alone, and neither column is ever cleared on the lapse path -- so without a
    // bound, an issue whose monitor has *ever* fired reads as a live wake path
    // forever. Nothing re-arms it when the very wake that would have started the
    // continuation run is what lapsed, so the state is terminal: the sweep never
    // escalates, no `issue_recovery_actions` row is created, and the BLO-19124
    // reaper cannot see the issue even in principle. Measured 2026-08-12: 22 of the
    // CTO's 89 `in_progress` issues in exactly this state, the oldest `critical` and
    // stuck 207h.
    const monitor = derivePersistedMonitorState({
      issue,
      state: parseIssueExecutionState(issue.executionState),
      policy: null,
    });
    if (monitor?.status !== "triggered") return false;
    return isLapsedMonitorStillLive({
      lastTriggeredAt: monitor.lastTriggeredAt,
      now: Date.now(),
      graceMs,
    });
  }

  type ReviewWaitingParkOutcome = "parked" | "already_parked" | "lost_race" | "failed";

  async function parkReviewWaitingContinuationIssue(input: {
    issue: typeof issues.$inferSelect;
    previousStatus: "in_progress";
    latestRun: LatestIssueRun;
    expectedLockOwnerState?: IssueLockOwnerState | null;
    lapsedMonitorGraceMs: number;
  }): Promise<ReviewWaitingParkOutcome> {
    const result = await db.transaction(async (tx) => {
      await lockIssueOwnership(tx, input.issue.companyId, input.issue.id);

      const [fresh] = await tx
        .select()
        .from(issues)
        .where(eq(issues.id, input.issue.id))
        .limit(1)
        .for("update");
      if (!fresh) return { outcome: "lost_race" as const };
      if (fresh.status === "in_review") return { outcome: "already_parked" as const };
      if (
        fresh.status !== input.previousStatus ||
        !hasActiveMonitorPath(fresh, input.lapsedMonitorGraceMs)
      ) {
        return { outcome: "lost_race" as const };
      }

      // BLO-19160: parking to `in_review` is a status mutation on the handover
      // path just as much as an escalation is, so it takes the same CAS.
      if (
        input.expectedLockOwnerState &&
        !issueLockOwnerStateMatches(input.expectedLockOwnerState, {
          executionRunId: fresh.executionRunId,
          checkoutRunId: fresh.checkoutRunId,
          assigneeAgentId: fresh.assigneeAgentId,
        })
      ) {
        return { outcome: "lost_race" as const };
      }

      let updated: Awaited<ReturnType<typeof issuesSvc.update>>;
      try {
        updated = await issuesSvc.update(
          fresh.id,
          {
            status: "in_review",
            expectedCurrentStatus: input.previousStatus,
            expectedCurrentAssigneeAgentId: fresh.assigneeAgentId,
            expectedCurrentCheckoutRunId: fresh.checkoutRunId,
            expectedCurrentExecutionRunId: fresh.executionRunId,
          },
          tx,
        );
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) {
          return { outcome: "lost_race" as const };
        }
        throw error;
      }
      if (!updated) return { outcome: "lost_race" as const };

      const activeRecoveryAction = await recoveryActionsSvc.resolveActiveForIssue({
        companyId: fresh.companyId,
        sourceIssueId: fresh.id,
        status: "resolved",
        outcome: "restored",
        resolutionNote:
          "Continuation retry was intentionally cancelled because the issue is waiting on review/CI, and the source issue has an active monitor path.",
      }, tx);

      const publish = await logActivity(tx as unknown as Db, {
        companyId: fresh.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.updated",
        entityType: "issue",
        entityId: fresh.id,
        details: {
          identifier: fresh.identifier,
          status: "in_review",
          previousStatus: input.previousStatus,
          source: "recovery.reconcile_review_waiting_continuation",
          latestRunId: input.latestRun?.id ?? null,
          latestRunStatus: input.latestRun?.status ?? null,
          latestRunErrorCode: input.latestRun?.errorCode ?? null,
          recoveryActionId: activeRecoveryAction?.id ?? null,
        },
      }, { deferPublish: true });

      return { outcome: "parked" as const, publish };
    });
    if (result.outcome === "parked") {
      result.publish();
      return "parked";
    }
    return result.outcome;
  }

  async function parkNoDependencyReviewWaitingIssue(input: {
    issue: typeof issues.$inferSelect;
    previousStatus: "in_progress";
    latestRun: LatestIssueRun;
    expectedLockOwnerState?: IssueLockOwnerState | null;
  }): Promise<ReviewWaitingParkOutcome> {
    // BLO-16146: a continuation that deliberately parked for review/approval, with no
    // dependency to convert into a `blocked` wait (resolveContinuationWaitingOnReview
    // returned null) and no active monitor path (the monitor-path park earlier in the
    // reconcile arm did not fire). Park it `in_review` — the designated "waiting on a
    // reviewer/approver" status — instead of escalating it to `blocked` as if its live
    // execution were lost. It resumes on the next reviewer/approver response (or linked
    // PR update); there is nothing to retry in the meantime. Mirrors
    // parkReviewWaitingContinuationIssue minus the monitor-path requirement, plus a
    // plain-language comment (no monitor path guarantees a re-poke, so the wait must be
    // visible in the thread).
    const result = await db.transaction(async (tx) => {
      await lockIssueOwnership(tx, input.issue.companyId, input.issue.id);

      const [fresh] = await tx
        .select()
        .from(issues)
        .where(eq(issues.id, input.issue.id))
        .limit(1)
        .for("update");
      if (!fresh) return "lost_race";
      if (fresh.status === "in_review") return "already_parked";
      if (fresh.status !== input.previousStatus) return "lost_race";

      if (input.expectedLockOwnerState && !issueLockOwnerStateMatches(input.expectedLockOwnerState, {
        executionRunId: fresh.executionRunId,
        checkoutRunId: fresh.checkoutRunId,
        assigneeAgentId: fresh.assigneeAgentId,
      })) {
        return "lost_race";
      }

      // The in_review transition runs an evidence gate (issues.ts) that throws
      // `unprocessable` when the issue has no reviewable evidence yet (analysis-only
      // work: no PR, branch, or commits). Catch it so a single un-reviewable issue
      // cannot abort the whole recovery sweep — bail and let the caller fall through to
      // `blocked` escalation, the correct disposition when there is nothing to review.
      // Any other transient failure degrades the same safe way.
      let updated: Awaited<ReturnType<typeof issuesSvc.update>>;
      try {
        updated = await issuesSvc.update(
          fresh.id,
          {
            status: "in_review",
            expectedCurrentStatus: input.previousStatus,
            expectedCurrentAssigneeAgentId: fresh.assigneeAgentId,
            expectedCurrentCheckoutRunId: fresh.checkoutRunId,
            expectedCurrentExecutionRunId: fresh.executionRunId,
          },
          tx,
        );
      } catch (err) {
        if (err instanceof HttpError && err.status === 409) return "lost_race";
        logger.warn(
          { err, issueId: fresh.id, identifier: fresh.identifier },
          "parkNoDependencyReviewWaitingIssue: in_review park rejected; escalating instead",
        );
        return "failed";
      }
      if (!updated) return "lost_race";

      const activeRecoveryAction = await recoveryActionsSvc.resolveActiveForIssue({
        companyId: fresh.companyId,
        sourceIssueId: fresh.id,
        status: "resolved",
        outcome: "restored",
        resolutionNote:
          "Continuation retry was intentionally cancelled because the issue is waiting on review/approval " +
          "with no dependency to wait on; parked in_review to await a reviewer/approver response.",
      }, tx);

      await issuesSvc.addComment(
        fresh.id,
        "Paused for review/approval. The latest run reported it was waiting on a reviewer or approver, and there " +
          "is no dependency to wait on — so it is now `in_review` rather than flagged as stuck. It will resume " +
          "automatically when a reviewer or approver responds (or the linked pull request updates); there's nothing " +
          "to retry in the meantime.",
        {},
        { authorType: "system" },
        tx,
      );

      const publish = await logActivity(tx as unknown as Db, {
        companyId: fresh.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.updated",
        entityType: "issue",
        entityId: fresh.id,
        details: {
          identifier: fresh.identifier,
          status: "in_review",
          previousStatus: input.previousStatus,
          source: "recovery.reconcile_review_waiting_no_dependency_park",
          latestRunId: input.latestRun?.id ?? null,
          latestRunStatus: input.latestRun?.status ?? null,
          latestRunErrorCode: input.latestRun?.errorCode ?? null,
          recoveryActionId: activeRecoveryAction?.id ?? null,
        },
      }, { deferPublish: true });

      return { outcome: "parked" as const, publish };
    });
    if (typeof result === "object" && result.outcome === "parked") result.publish();
    return typeof result === "string" ? result : result.outcome;
  }

  async function existingBlockerIssueIds(companyId: string, issueId: string) {
    return db
      .select({ blockerIssueId: issueRelations.issueId })
      .from(issueRelations)
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.relatedIssueId, issueId),
          eq(issueRelations.type, "blocks"),
        ),
      )
      .then((rows) => rows.map((row) => row.blockerIssueId));
  }

  async function findCycleFormingBlockerIssueIds(
    companyId: string,
    issueId: string,
    blockerIssueIds: string[],
    dbOrTx: Db | DbTransaction = db,
  ) {
    const candidates = new Set(blockerIssueIds);
    const cycleForming = new Set<string>();
    if (candidates.size === 0) return cycleForming;

    const rows = await dbOrTx
      .select({
        blockerIssueId: issueRelations.issueId,
        blockedIssueId: issueRelations.relatedIssueId,
      })
      .from(issueRelations)
      .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks")));

    const adjacency = new Map<string, string[]>();
    for (const row of rows) {
      const blocked = adjacency.get(row.blockerIssueId) ?? [];
      blocked.push(row.blockedIssueId);
      adjacency.set(row.blockerIssueId, blocked);
    }

    const queue = [...(adjacency.get(issueId) ?? [])];
    const visited = new Set<string>([issueId]);
    while (queue.length > 0 && cycleForming.size < candidates.size) {
      const current = queue.shift()!;
      if (candidates.has(current)) {
        cycleForming.add(current);
      }
      if (visited.has(current)) continue;
      visited.add(current);
      queue.push(...(adjacency.get(current) ?? []));
    }

    return cycleForming;
  }

  async function unresolvedBlockerHumanDecisionEscalationState(
    companyId: string,
    issueId: string,
    dbOrTx: Db | DbTransaction = db,
  ) {
    const blockerRows = await dbOrTx
      .select({
        blockerIssueId: issueRelations.issueId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
      })
      .from(issueRelations)
      .innerJoin(
        issues,
        and(
          eq(issues.companyId, issueRelations.companyId),
          eq(issues.id, issueRelations.issueId),
        ),
      )
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.relatedIssueId, issueId),
          eq(issueRelations.type, "blocks"),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );

    const blockerIssueIds = blockerRows.map((row) => row.blockerIssueId);
    const needsHumanDecision = blockerRows.length === 0 || blockerRows.every(
      (row) => row.assigneeAgentId && !row.assigneeUserId,
    );
    return { blockerIssueIds, needsHumanDecision };
  }

  async function emitNeedsHumanDecisionEscalationEvent(input: {
    issue: typeof issues.$inferSelect;
    assigneeAgentName: string | null;
    blockedByIssueIds: string[];
  }) {
    const transitionedAt = new Date().toISOString();
    await logActivity(db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: null,
      action: "issue.escalation.needs_human_decision",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        issueId: input.issue.id,
        identifier: input.issue.identifier,
        title: input.issue.title,
        assigneeAgentId: input.issue.assigneeAgentId,
        assigneeAgentName: input.assigneeAgentName,
        blockedByIssueIds: input.blockedByIssueIds,
        originSweep: "recovery.reconcile_stranded_assigned_issue",
        transitionedAt,
      },
    });
  }

  async function existingUnresolvedBlockerIssues(
    companyId: string,
    issueId: string,
    dbOrTx: Db | DbTransaction = db,
  ) {
    return dbOrTx
      .select({ id: issues.id, identifier: issues.identifier })
      .from(issueRelations)
      .innerJoin(
        issues,
        and(
          eq(issues.companyId, issueRelations.companyId),
          eq(issues.id, issueRelations.issueId),
        ),
      )
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.relatedIssueId, issueId),
          eq(issueRelations.type, "blocks"),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );
  }

  // BLO-19160: `expectedLockOwnerState` is the handover-observation CAS. This
  // helper mutates the issue to `blocked` and writes blocker relations, so it
  // is an escalation side effect exactly like `escalateStrandedAssignedIssue`
  // even though it is not one of the four enqueue/escalate helpers — which is
  // precisely how the original "all N call sites guarded" audit missed it. Any
  // audit of this path has to enumerate *mutations*, not helper names.
  async function resolveContinuationWaitingOnReview(
    issue: typeof issues.$inferSelect,
    expectedLockOwnerState?: IssueLockOwnerState | null,
  ) {
    const result = await db.transaction(async (tx) => {
      await lockIssueOwnership(tx, issue.companyId, issue.id);
      // All issue-graph writers take this company lock before issue row locks.
      // Holding it across blocker discovery, cycle filtering, and the update
      // makes the dependency decision atomic with the relation mutation.
      await lockIssueParentMutationCompany(issue.companyId, tx);
      const [fresh] = await tx
        .select()
        .from(issues)
        .where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id)))
        .limit(1)
        .for("update");
      if (!fresh || fresh.status !== issue.status) return null;
      if (
        expectedLockOwnerState &&
        !issueLockOwnerStateMatches(expectedLockOwnerState, {
          executionRunId: fresh.executionRunId,
          checkoutRunId: fresh.checkoutRunId,
          assigneeAgentId: fresh.assigneeAgentId,
        })
      ) return null;

      const existingBlockers = await existingUnresolvedBlockerIssues(fresh.companyId, fresh.id, tx);
      const openChildren = await tx
        .select({ id: issues.id, identifier: issues.identifier })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, fresh.companyId),
            eq(issues.parentId, fresh.id),
            visibleIssueCondition(),
            notInArray(issues.status, ["done", "cancelled"]),
          ),
        );
      const blockerRowsById = new Map<string, { id: string; identifier: string | null; source: string }>();
      for (const row of existingBlockers) {
        blockerRowsById.set(row.id, { ...row, source: "existing_unresolved_blocker" });
      }
      for (const row of openChildren) {
        if (!blockerRowsById.has(row.id)) {
          blockerRowsById.set(row.id, { ...row, source: "open_child" });
        }
      }

      let blockedByIssueIds = [...blockerRowsById.keys()];
      if (blockedByIssueIds.length === 0) return null;
      const cycleFormingBlockerIds = await findCycleFormingBlockerIssueIds(
        fresh.companyId,
        fresh.id,
        blockedByIssueIds,
        tx,
      );
      if (cycleFormingBlockerIds.size > 0) {
        const skippedBlockers = [...cycleFormingBlockerIds]
          .map((id) => blockerRowsById.get(id))
          .filter((row): row is { id: string; identifier: string | null; source: string } => Boolean(row));
        logger.warn(
          {
            companyId: fresh.companyId,
            issueId: fresh.id,
            identifier: fresh.identifier,
            skippedBlockerIssueIds: skippedBlockers.map((row) => row.id),
            skippedBlockerIdentifiers: skippedBlockers.map((row) => row.identifier).filter(Boolean),
            skippedBlockerSources: skippedBlockers.map((row) => ({ id: row.id, source: row.source })),
          },
          "skipping cycle-forming review-wait blocker relations",
        );
        blockedByIssueIds = blockedByIssueIds.filter((id) => !cycleFormingBlockerIds.has(id));
        if (blockedByIssueIds.length === 0) return null;
      }

      let updated: Awaited<ReturnType<typeof issuesSvc.update>>;
      try {
        await deps.beforeContinuationReviewBlockerUpdateForTest?.({
          issueId: fresh.id,
          blockedByIssueIds,
        });
        updated = await issuesSvc.update(
          fresh.id,
          {
            status: "blocked",
            blockedByIssueIds,
            expectedCurrentStatus: fresh.status,
            expectedCurrentAssigneeAgentId: fresh.assigneeAgentId,
            expectedCurrentCheckoutRunId: fresh.checkoutRunId,
            expectedCurrentExecutionRunId: fresh.executionRunId,
          },
          tx,
        );
      } catch (error) {
        if (!isBlockingRelationCycleError(error)) throw error;
        logger.warn(
          {
            companyId: fresh.companyId,
            issueId: fresh.id,
            identifier: fresh.identifier,
            blockedByIssueIds,
          },
          "review-wait blocker write raced a concurrent relation update and formed a cycle; parking without dependency",
        );
        return null;
      }
      if (!updated) return null;

      const waitingOn = formatIssueLinksForComment(
        blockedByIssueIds
          .map((id) => blockerRowsById.get(id))
          .filter((row): row is { id: string; identifier: string | null; source: string } => Boolean(row)),
      );
      await issuesSvc.addComment(
        fresh.id,
        `This task is waiting on ${waitingOn} to finish. ` +
          "It will continue automatically when that work is done - there's nothing you need to do. " +
          "(It was paused because the latest run reported it was waiting for review/approval; " +
          "Paperclip turned that into a normal dependency wait instead of flagging it as stuck.)",
        {},
        { authorType: "system" },
        tx,
      );
      const publish = await logActivity(tx as unknown as Db, {
        companyId: fresh.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.updated",
        entityType: "issue",
        entityId: fresh.id,
        details: {
          identifier: fresh.identifier,
          status: "blocked",
          previousStatus: issue.status,
          source: "recovery.reconcile_continuation_waiting_on_review",
          blockedByIssueIds,
        },
      }, { deferPublish: true });
      return { updated, publish };
    });
    if (!result) return null;
    result.publish();
    return result.updated;
  }

  // BLO-19954: cancel a routine-execution issue whose only run was suppressed
  // as a dispatch-lock duplicate, instead of escalating it. `cancelled` is the
  // correct terminal status — the issue performed no scan and never will, the
  // lock owner is already continuing the work — so there is nothing for a
  // recovery owner to repair and no wake to raise.
  async function cancelDuplicateSuppressedRoutineExecutionIssue(
    issue: typeof issues.$inferSelect,
    latestRun: LatestIssueRun,
  ) {
    const result = await db.transaction(async (tx) => {
      await lockIssueOwnership(tx, issue.companyId, issue.id);

      const [fresh] = await tx
        .select()
        .from(issues)
        .where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id)))
        .limit(1)
        .for("update");
      if (!fresh || isTerminalIssueStatus(fresh.status)) return null;

      // BLO-27572: explicitly suppress the scheduler-side failure heartbeat that
      // the ordinary cancellation transition now posts. This is the one
      // cancellation that must stay silent: the window is NOT dark, because
      // another open execution issue already owns the dispatch lock and is doing
      // the work. A receipt here would manufacture a false dark-window alarm.
      let updated: Awaited<ReturnType<typeof issuesSvc.update>>;
      try {
        updated = await issuesSvc.update(
          fresh.id,
          {
            status: "cancelled",
            suppressRoutineSchedulerFailureHeartbeat: true,
            expectedCurrentStatus: fresh.status,
            expectedCurrentAssigneeAgentId: fresh.assigneeAgentId,
            expectedCurrentCheckoutRunId: fresh.checkoutRunId,
            expectedCurrentExecutionRunId: fresh.executionRunId,
          },
          tx,
        );
      } catch (error) {
        // A concurrent owner/status writer won after the recovery snapshot. This
        // duplicate is no longer ours to cancel; importantly, do not append the
        // cancellation activity or comment for a mutation that did not happen.
        if (error instanceof HttpError && error.status === 409) return null;
        throw error;
      }
      if (!updated) return null;

      const publish = await logActivity(tx as unknown as Db, {
        companyId: fresh.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.updated",
        entityType: "issue",
        entityId: fresh.id,
        details: {
          identifier: fresh.identifier,
          status: "cancelled",
          previousStatus: fresh.status,
          source: "recovery.routine_execution_duplicate_suppressed",
          latestRunId: latestRun?.id ?? null,
          latestRunErrorCode: latestRun?.errorCode ?? null,
        },
      }, { deferPublish: true });

      await issuesSvc.addComment(
        fresh.id,
        "Paperclip cancelled this routine-execution issue instead of escalating it to `blocked`. Its run was " +
          `cancelled with \`${ROUTINE_EXECUTION_DUPLICATE_SUPPRESSED_ERROR_CODE}\` because another open ` +
          "routine-execution issue already owns this dispatch lock. Under `always_enqueue` with a single-owner " +
          "dispatcher, that is expected, intentional control flow — the lock owner continues the work. This issue " +
          "performed no scan and never will, so no recovery action or owner wake was raised.",
        {},
        { authorType: "system" },
        tx,
      );

      return { updated, publish };
    });
    if (!result) return null;
    result.publish();
    return result.updated;
  }

  // BLO-27463: incremented by the dependency-wait gate inside
  // `escalateStrandedAssignedIssue`, which has many direct call sites (count them with the
  // grep in `latestRunPredatesLatestUnblock`'s docstring, not here) and no `result` in
  // scope. `reconcileStrandedAssignedIssues` snapshots and diffs it rather than threading
  // an out-param through every caller. Diagnostic only: two overlapping sweeps would split
  // the delta between them, which does not affect any control-flow decision.
  //
  // ⚠ This accounting was documented as resting on an invariant — "every
  // `escalateStrandedAssignedIssue` call site is lexically inside
  // `reconcileStrandedAssignedIssues`" — that does NOT hold, and has not held since before
  // PEN-3636. The direct-call grep covers only internal calls; the function is also
  // re-exported on the object `recoveryService()` returns, and
  //   grep -rn '\.escalateStrandedAssignedIssue(' server/src --include='*.ts' \
  //     | grep -v 'recovery/service.ts' | grep -v '__tests__'
  // returns TWO production callers in `services/heartbeat.ts` (:13274, :34750). Their
  // increments land in whichever sweep happens to be open, so this delta is indicative
  // rather than exact — the same exposure, entering at the same two sites, that the
  // PEN-3636 comment below documents for `activePassTimer`. If these counters ever need
  // to be exact, thread an explicit counter through those callers rather than widening
  // this one.
  let dependencyWaitEscalationSuppressedTotal = 0;
  // BLO-32668: the two sub-tallies that replace the removed per-issue INFO line. Same
  // snapshot/diff accounting, and the same indicative-not-exact caveat, as the total above.
  // `DependencyReady` is the defect shape BLO-27463 cares about (reported
  // `issue_dependencies_blocked` with its blockers already resolved); `Unclassified`
  // is a suppression whose caller had no pre-lock readiness in hand, kept separate so
  // an absent classification can never be read as a resolved-blocker defect.
  let dependencyWaitEscalationSuppressedDependencyReadyTotal = 0;
  let dependencyWaitEscalationSuppressedUnclassifiedTotal = 0;
  // PEN-3636: phase accounting for the open sweep, or `null` when no sweep is running.
  //
  // Threaded the same way, and for the same reason, as the three counters above:
  // `escalateStrandedAssignedIssue` has no `result` in scope and many call sites.
  //
  // ⚠ It is NOT true that every call site is inside the sweep, and an earlier revision
  // of this comment claimed it was. The direct-call grep
  //   grep -nE '= await escalateStrandedAssignedIssue\(\{' server/src/services/recovery/service.ts
  // only covers internal calls; this function is also re-exported on the object
  // `recoveryService()` returns, so an external consumer calls it as a member and matches
  // no direct-call grep at all. That half:
  //   grep -rn '\.escalateStrandedAssignedIssue(' server/src --include='*.ts' | grep -v 'recovery/service.ts'
  // returns 63 calls in `__tests__/issue-recovery-actions.test.ts` and, crucially, TWO
  // production calls in `services/heartbeat.ts` (plan-approval resume failure; blocked
  // PR-review-gate promotion). Both are event-driven and run in this same process, so
  // they CAN interleave with a sweep.
  //
  // What that costs, stated rather than hidden. Control flow: nothing. Every read below
  // is guarded on `activePassTimer` being non-null, so a caller outside a sweep takes the
  // untimed arm rather than crashing — and the 63 test calls are that arm's regression
  // coverage. Accuracy: an interleaved heartbeat escalation adds its own lock waits to the
  // pass's `escalate.*` totals. That is a diagnostic inaccuracy only, and a small one —
  // both call sites are event-driven (one per failed plan-approval resume, one per blocked
  // PR-review-gate promotion), against a sweep that runs the escalate path ~1000 times per
  // pass.
  //
  // ⚠ That last sentence is a DILUTION argument, so it covers `totalMs` (and the mean)
  // and does NOT cover `maxMs` or `calls`. `record()` in `pass-timing.ts` keeps any
  // larger sample (`if (ms > prev.maxMs)`) and increments `calls` unconditionally, so
  // the 1000:1 ratio damps neither: ONE interleaved escalation that waits long on
  // `paperclip:issue-parent:<companyId>` writes its full wait straight into
  // `escalate.lockCompanyIssueGraph.maxMs`. That is the field `PhaseStat` documents as
  // "a phase whose max approaches its total is one slow call, not a slow phase" — i.e.
  // the discriminator for whether to go hunting a pathological lock holder — so the
  // failure mode is a phantom outlier in the exact signal this instrumentation exists
  // to produce, and `calls` is skewed the same way rather than being available to
  // sanity-check it. An operator reading a suspicious `escalate.*` max should rule out
  // a concurrent heartbeat escalation before believing it.
  //
  // Exposure is exactly the three phases below that read this module-scoped timer
  // (`escalate.lockIssueOwnership`, `escalate.lockCompanyIssueGraph`,
  // `escalate.selectIssueForUpdate`). The `prologue.*`, `candidateQuery` and
  // `orphanBlockerSweep` phases take `passTimer` as a parameter and cannot be reached
  // this way at all.
  //
  // If the `escalate.*` numbers ever need to be exact rather than indicative, those two
  // heartbeat sites are where the contamination enters; the structural fix is to thread
  // the timer through this function's existing `input` object so the CALLER selects the
  // timed arm, which costs 22 call-site edits (the in-sweep direct calls, counted with
  // the first grep above) and is not worth it for a diagnostic-accuracy gain until the
  // totals stop being merely indicative.
  let activePassTimer: PassTimer | null = null;
  // BLO-48950: where the next stranded pass resumes after one that ran out of budget.
  // Null after a pass that reached every candidate. See `stranded-sweep-budget.ts`.
  let strandedSweepResumeAfter: StrandedSweepKey | null = null;

  /**
   * Time one per-candidate round-trip against whichever pass is in flight, if any.
   *
   * PEN-3636. #2128 instrumented the sweep's PROLOGUE, and the 2026-10-09 post-deploy
   * reading showed why that is not enough: across 8 production passes the named phases
   * summed to only 36-65% of `elapsedMs`, and **the share FELL as the pass got slower**
   * (64.6% on a 265 s pass, 35.8% on a 1,266 s one). Nearly all pass time is inside
   * candidate spans (`candidates.totalMs` is within 0.3% of `elapsedMs`), so the
   * unattributed remainder is real per-candidate work - ~350 ms/candidate on the slow
   * passes, larger than every named phase combined - and it was invisible.
   *
   * The round-trips wrapped through this helper are each reachable from MANY branches
   * (`getLatestUnblockedAt` from 13 via `latestRunPredatesLatestUnblock`), so wrapping
   * the DEFINITION rather than the call sites is both the smaller diff and the only
   * form that cannot silently miss a branch. That is the same shape
   * `escalateStrandedAssignedIssue` already uses for its three lock/row phases, through
   * this same `activePassTimer` handle.
   *
   * Two reading caveats, both consequences of attributing to a pass-scoped handle rather
   * than to a per-call context:
   *
   * - `activePassTimer` is null outside a sweep and this is then a pass-through, so the
   *   later chain passes cost nothing and record nothing. A phase appearing with FEWER
   *   calls than `candidatesScanned` is expected on any branch-gated site - that is a
   *   branch frequency, not a dropped sample. Only `candidate.getLatestUnblockedAt` and
   *   `candidate.invocationBudgetBlock` are reached from more than one branch.
   * - WARNING, and this is the direction that misleads: attribution is by WALL CLOCK, not
   *   by caller. None of these four helpers is exported, but any future caller that
   *   reaches one while a sweep is in flight is billed to that sweep. The inflation is
   *   silent and reads as the sweep getting slower. If a phase's `calls` ever exceeds
   *   `candidatesScanned`, that has happened - treat the excess as the signal, not as a
   *   counting bug.
   */
  function timePassPhase<T>(phase: string, fn: () => Promise<T>): Promise<T> {
    return activePassTimer ? activePassTimer.time(phase, fn) : fn();
  }

  async function escalateStrandedAssignedIssue(input: {
    issue: typeof issues.$inferSelect;
    previousStatus: StrandedPreviousStatus;
    latestRun: LatestIssueRun;
    comment?: string;
    recoveryCause?: StrandedRecoveryCause;
    recoveryOwnerAgentId?: string | null;
    // BLO-32668: readiness for the dependency-wait gate below, read by the caller
    // BEFORE this transaction opens. That gate is diagnostic-only and fires on the
    // largest population this sweep sees (515 distinct issues per pass, measured
    // 2026-09-07), so reading readiness inside the transaction cost one serialized
    // round-trip per candidate per pass — held under the per-issue advisory lock — to
    // label a row the gate is about to refuse anyway. Taking the caller's
    // already-computed value keeps the classification and drops the lock-held query.
    // `null`/omitted means the caller had none in hand and none is fetched: an
    // unclassified suppression is strictly better than holding a lock to label one.
    dependencyWaitReadiness?: IssueDependencyReadiness | null;
    expectedReviewStage?: {
      stageId: string;
      participantAgentId: string;
      executionRunId: string | null;
    };
    successfulRunHandoffEvidence?: SuccessfulRunHandoffRecoveryEvidence | null;
    // BLO-19160: when this escalation follows a checkout-handover observation,
    // the lock/owner values it was decided on. Re-checked below against the
    // in-transaction re-read, before any side effect — so a *detected* race
    // takes no escalation or reassignment side effect. It is NOT a
    // mutation-time CAS; see the limitation note at that check.
    expectedLockOwnerState?: IssueLockOwnerState | null;
  }) {
    // `isRoutineExecutionDuplicateSuppressedRun` is a type predicate, so the
    // negative branch below narrows `input.latestRun` all the way to `null`.
    // Capture the unnarrowed value first — the scheduler receipt still needs its
    // error code further down.
    const latestRunForReceipt: LatestIssueRun = input.latestRun;

    if (isRoutineExecutionDuplicateSuppressedRun(input.latestRun)) {
      return cancelDuplicateSuppressedRoutineExecutionIssue(input.issue, input.latestRun);
    }

    if (isStrandedIssueRecoveryIssue(input.issue)) {
      return escalateStrandedRecoveryIssueInPlace({
        issue: input.issue,
        previousStatus: input.previousStatus,
        latestRun: input.latestRun,
        expectedLockOwnerState: input.expectedLockOwnerState,
      });
    }

    // BLO-27463: a terminal `issue_dependencies_blocked` run on the *assignee's own
    // execution* is a wait state, never a stranded execution path (see
    // DEPENDENCY_BLOCKED_ERROR_CODE), so it must not open a stranded_assigned_issue
    // action or move ownership up the org chain — regardless of whether the blockers
    // have since cleared.
    //
    // This previously only refused escalation while the issue was *still* not
    // dependency-ready. That predicate cannot fire on the population that actually
    // escalates: heartbeat.ts restores the issue to its pre-checkout status when the
    // dep-blocked retry budget exhausts, so by the time the sweep sees it the
    // blockers have resolved or never existed, and the readiness re-check passes.
    // Measured against the CEO inbox 2026-08-18, of the 24 escalations opened since
    // the readiness guards landed on 2026-08-09: 24/24 had zero unresolved blockers,
    // 23/24 were reassigned up the org chain, and 24/24 came to rest in `blocked`
    // with an empty blocker set — permanently undispatchable per BLO-21523.
    //
    // 14 of those 24 were provider rate-limit/quota parks carrying this error code
    // ("surfaced as `issue_dependencies_blocked`"), which BLO-19889 AC#2 classes as
    // infra-class and equally non-escalating. Refusing on the error code covers both
    // populations at the single gate every escalation caller passes through.
    //
    // Skipping is safe for that population two ways: a dependency-ready issue is left
    // in a dispatchable status for the normal scheduler, and a still-blocked one
    // retains its edge-triggered dependency-resolved wake.
    //
    // Review-participant strands are deliberately excluded, because neither of
    // those safety arguments holds for them. Four of the five review-participant
    // call sites below reach here with a *terminal participant run*, and because
    // DEPENDENCY_BLOCKED_ERROR_CODE is a member of
    // NON_RETRYABLE_CONTINUATION_ERROR_CODES the non-retryable branch catches it
    // first. An `in_review` issue with a pending stage is not re-dispatched by the
    // normal scheduler; and when its blockers have already cleared there is no
    // dependency wake left to retain, because the wait is on the *participant*, not
    // on a dependency. On the `!agentInvokable` branch the participant provably
    // cannot be invoked, so suppressing here would leave the stage with no recovery
    // path at all, silently re-skipped every sweep — strictly worse than the
    // escalation this gate removes, and reachable in production because
    // `claimQueuedRun`'s dependency gate cancels *any* queued run for the issue,
    // participant wakes included. The measurement above covers the
    // assignee-execution population only; whether an `in_review` dependency wait
    // should also stop escalating is a separate question that needs its own evidence.
    //
    // `recoveryOwnerAgentId == null` is that exclusion stated exactly, rather than
    // proxied through `previousStatus !== "in_review"`. All five review-participant sites
    // pass `recoveryOwnerAgentId: participantAgentId`, which the guard at the top of the
    // `issue.status === "in_review"` block has already narrowed to a non-null string; no
    // assignee-lane site passes the field at all. The status proxy was broader than its
    // own justification: three assignee-lane sites forward `previousStatus: issue.status`
    // and `in_review` is a member of STRANDED_ASSIGNED_ISSUE_STATUSES, so it exempted
    // them too.
    //
    // The two predicates are not currently distinguishable in practice. BLO-19123's F2
    // (`3830d7bc`) added an earlier arm keyed on `errorCode === DEPENDENCY_BLOCKED &&
    // (status === "in_review" || !agentInvokable)` that `continue`s before this gate is
    // reached, so no `in_review` strand of either lane arrives here. This gate therefore
    // covers the remaining and much larger population: `todo`/`in_progress` issues with
    // an invokable assignee, which that arm does not match. The exact form is kept
    // regardless — it states the intent instead of encoding an assumption about an
    // upstream arm that may later narrow.
    //
    // PEN-3636: this gate is decided entirely from `input`, so it is evaluated
    // *before* the transaction opens rather than inside it.
    //
    // It used to sit ~150 lines below, after the transaction had taken two
    // advisory locks (one of them `lockIssueParentMutationCompany`, a
    // company-global mutex) and two reads, to evaluate a condition on values it
    // already held — making it the most expensive no-op in the recovery chain.
    // The measurements that motivated the hoist are on PEN-3636; they are not
    // restated here because they date a single production pass and will not be
    // re-verified against this code.
    //
    // Hoisting is return-value-identical for every candidate. The three early
    // returns the transaction can take before reaching this point (`!fresh`, the
    // stale review-stage arm, and the moved-status arm) all `return null`, and so
    // does this gate, so no candidate changes outcome. Nothing is skipped either:
    // the work removed is two lock acquisitions and two reads, none of which
    // write, and advisory locks are xact-scoped so dropping the transaction
    // releases nothing another caller was relying on.
    //
    // ⚠ One observable DOES change, deliberately: the counters below now also
    // count candidates that match this gate *and* would have lost one of those
    // three races. Those are silent `return null`s today, counted in no bucket,
    // so the tally was undercounting the suppressed population by exactly the
    // racing remainder. The value is diagnostic-only (see the increment site's
    // own note) and the new reading is the more faithful one — this gate asks a
    // question about `input`, not about who won a race on the row.
    //
    // The INVARIANT on the three increments is preserved and in fact
    // strengthened: they remain one synchronous block, now with no `await`
    // anywhere near them, so the `...StillBlocked` subtraction still cannot go
    // negative.
    // On `latestRunForReceipt` rather than `input.latestRun`: this is the one
    // thing about the hoist that is not a pure move. `isRoutineExecutionDuplicate\
    // SuppressedRun` is a type predicate, so in its negative branch TypeScript
    // narrows `input.latestRun` to `never` — reading `.errorCode` off it here is a
    // compile error (TS2339). The old site escaped that only because it sat inside
    // the `db.transaction` callback, where narrowing of a mutable property access
    // is discarded and the declared type comes back. `latestRunForReceipt` is the
    // unnarrowed capture taken at the top of this function for precisely this
    // reason, and it holds the identical runtime value, so this is a type-level
    // fix and not a behavioural one.
    if (input.recoveryOwnerAgentId == null && latestRunForReceipt?.errorCode === DEPENDENCY_BLOCKED_ERROR_CODE) {
      // `isDependencyReady` is what separates a still-blocked wait from the
      // defect-shaped "dependency-blocked with nothing blocking it" arm, and that
      // distinction is the visibility this gate trades the escalation for. It is
      // kept, but as a pass-scoped tally rather than a per-issue emission.
      //
      // BLO-32668 moved the readiness read out of the transaction for the same
      // reason this block has now followed it: it serialized a round-trip per
      // candidate while holding a lock that checkout and adoption both contend
      // on. The value is diagnostic-only, so a caller-supplied read is as good.
      //
      // On the `?? null` below: from the two wired lanes it is unreachable, not a
      // real fallback. `listIssueDependencyReadinessMap` pre-seeds a default
      // `IssueDependencyReadiness` for every id it is asked about before it queries
      // `issueRelations` (`services/issues.ts`), so `.get(issue.id)` never returns
      // `undefined` for an id in the request. `...Unclassified` is therefore fed
      // only by call sites that omit `dependencyWaitReadiness` entirely — it is
      // structurally dead from `todo` and `in_progress`. Kept as defence-in-depth so
      // that a future lane which forgets to thread readiness degrades into its own
      // bucket instead of being miscounted as a resolved-blocker defect.
      //
      // INVARIANT: these three increments must stay one synchronous block. The
      // still-blocked arm is not counted here; it is *derived* by subtraction at the
      // end of the pass, which is only non-negative because no sweep can observe a
      // suppression that has been totalled but not yet classified. Inserting an
      // `await` between the total and the classification would make
      // `...StillBlocked` go negative silently.
      dependencyWaitEscalationSuppressedTotal += 1;
      const readiness = input.dependencyWaitReadiness ?? null;
      if (readiness == null) dependencyWaitEscalationSuppressedUnclassifiedTotal += 1;
      else if (readiness.isDependencyReady) dependencyWaitEscalationSuppressedDependencyReadyTotal += 1;
      return null;
    }

    // Serialize escalation per (company, source-issue) so concurrent
    // reconcile sweeps don't fight over the same recovery-action upsert,
    // wakeup, and source-issue UPDATE.
    // The advisory lock is xact-scoped on this tx's connection; once we
    // commit/return, waiting peers wake up and record their next attempt
    // against the same active source-scoped action.
    const escalation = await db.transaction(async (tx) => {
      // PEN-3636: the three awaits below are timed separately, not as one
      // "transaction" bucket. Separating them is the entire diagnostic value —
      // the leading hypothesis was contention on the PER-ISSUE lock, but this
      // path also takes a COMPANY-WIDE one (`paperclip:issue-parent:<companyId>`,
      // contended by every issue-graph writer in the company) and then a row
      // lock. Those three wait on different things, so a combined total cannot
      // say which. `pgAdvisoryXactLock` measures wait, not work: both helpers
      // issue one `pg_advisory_xact_lock(...)` and return, so their latency is
      // queue time plus one round trip.
      await (activePassTimer
        ? activePassTimer.time(
          "escalate.lockIssueOwnership",
          () => lockIssueOwnership(tx, input.issue.companyId, input.issue.id),
        )
        : lockIssueOwnership(tx, input.issue.companyId, input.issue.id));

      // Re-read source issue under the lock so the recovery action records
      // the latest owner/status evidence and repeated sweeps reuse the same
      // source-scoped action instead of creating issue-backed fallbacks.
      // BLO-19160: the handover decision and every durable mutation that depends on it
      // must share this transaction. The checkout/adoption paths take the same advisory
      // lock, so an adoption either commits before this read (and is observed here) or
      // waits until this transaction commits. The row lock then keeps non-advisory issue
      // writers from changing the ownership snapshot while the recovery mutation runs.
      // Keep all issue/action/comment/activity writes on `tx`; using the pooled `db` here
      // would self-block on the row lock while this callback is awaiting that other query.
      // Match `issuesSvc.update`'s graph-lock order: ownership arbitration,
      // company graph lock, then the issue row. Taking the row first here and
      // the graph lock inside `update` would invert against a concurrent
      // blocker/parent mutation (which takes the graph lock before its row).
      await (activePassTimer
        ? activePassTimer.time(
          "escalate.lockCompanyIssueGraph",
          () => lockIssueParentMutationCompany(input.issue.companyId, tx),
        )
        : lockIssueParentMutationCompany(input.issue.companyId, tx));
      const freshQuery = tx
        .select()
        .from(issues)
        .where(eq(issues.id, input.issue.id))
        .limit(1);
      const [fresh] = await (activePassTimer
        ? activePassTimer.time("escalate.selectIssueForUpdate", () => freshQuery.for("update"))
        : freshQuery.for("update"));
      if (!fresh) return null;
      // BLO-18643: mirror the park paths' own re-check (parkReviewWaitingContinuationIssue /
      // parkNoDependencyReviewWaitingIssue both bail if `fresh.status` has moved past the
      // status the candidate was read at). Without this, a park that committed first --
      // under the same per-issue advisory lock, whether from a concurrent transaction or an
      // earlier sweep pass -- gets silently clobbered back to `blocked` here. Whichever side
      // reaches its expected-status re-check second is now a no-op.
      //
      // `blocked` is explicitly allowed through in addition to `previousStatus`: it's this
      // function's own steady-state output, and repeated/concurrent escalation attempts on an
      // already-`blocked` issue are expected to keep updating the same active recovery action
      // (attempt-count bookkeeping, wake suppression) rather than no-op. Only a status this
      // function did NOT produce -- e.g. `in_review` from a park that raced it -- is a signal
      // that some other terminal action already claimed this issue for this cause.
      if (input.expectedReviewStage) {
        const executionState = parseIssueExecutionState(fresh.executionState);
        const participant = executionState?.status === "pending"
          ? executionState.currentParticipant
          : null;
        if (
          fresh.status !== "in_review" ||
          executionState?.currentStageId !== input.expectedReviewStage.stageId ||
          participant?.type !== "agent" ||
          participant.agentId !== input.expectedReviewStage.participantAgentId ||
          fresh.executionRunId !== input.expectedReviewStage.executionRunId
        ) {
          logger.info(
            {
              issueId: fresh.id,
              expectedReviewStage: input.expectedReviewStage,
              actualStatus: fresh.status,
              actualStageId: executionState?.currentStageId ?? null,
              actualParticipantAgentId: participant?.type === "agent" ? participant.agentId : null,
              actualExecutionRunId: fresh.executionRunId,
            },
            "skipping stale review-stage recovery escalation",
          );
          return null;
        }
      } else if (fresh.status !== input.previousStatus && fresh.status !== "blocked") return null;

      // BLO-32566 (review): the stranded wake's escalation gate, resolved from a direct
      // newest-run read for this issue rather than from `input.latestRun`. `input.latestRun`
      // is the sweep's classification run — nulled on two paths and replaced with a
      // stage-scoped or interaction-scoped run on two others — so a gate reading it is
      // structurally false on exactly the lanes the refusal stamp lands in.
      //
      // Read here rather than before the transaction so the value is as fresh as the
      // mutation it feeds: the two lock acquisitions above can block on a contending
      // sweep, and a pre-transaction read would carry a value taken before that wait
      // across it. Both consumers take this one read — the activity row written below,
      // and the wake dispatched after this commits (threaded out via the return).
      //
      // This NARROWS the stale-read window; it does not close it. The stamp writer
      // (`routes/issues.ts`, the `statusOnly && mutationKind === "document"` refusal
      // path) updates `heartbeat_runs` on the pooled connection and takes no advisory
      // lock, so it does not serialize against `lockIssueOwnership` and can still land
      // between this read and this commit. The residue is bounded rather than a dead
      // end: the action stays active, so the next sweep re-enters here, observes the
      // stamp, and escalates then — the cost of losing the race is one status-only wake
      // out of the attempt budget, not a permanent status-only trap.
      // On the caller tx: this runs while `lockIssueOwnership` is held, so a pooled
      // read would take a second connection out of POSTGRES_POOL_MAX while holding
      // the lock (BLO-34207). Freshness is unchanged — these transactions run at
      // READ COMMITTED, where each statement takes its own snapshot at statement
      // start, so the tx read observes exactly the committed rows a pooled read would.
      const newestIssueRun = await getLatestIssueRun(input.issue.companyId, input.issue.id, tx);
      const documentWriteRefusedRunId = newestIssueRun?.statusOnlyDocumentWriteRefusedAt
        ? newestIssueRun.id
        : null;

      // BLO-19160: re-check the handover evidence under the same lock before
      // creating recovery state. This remains useful for callers whose candidate
      // snapshot is already stale; the advisory/row lock closes the mutation-time
      // race with checkout adoption.
      if (
        input.expectedLockOwnerState &&
        !issueLockOwnerStateMatches(input.expectedLockOwnerState, {
          executionRunId: fresh.executionRunId,
          checkoutRunId: fresh.checkoutRunId,
          assigneeAgentId: fresh.assigneeAgentId,
        })
      ) {
        return null;
      }

      const recoveryCause = resolveStrandedRecoveryCause(input.latestRun, input.recoveryCause);
      const {
        blockerIssueIds: blockerIds,
        needsHumanDecision,
      } = await unresolvedBlockerHumanDecisionEscalationState(fresh.companyId, fresh.id, tx);
      const { action, hasNewActivitySinceLastAttempt, unchangedWithoutWakeBudget } = await ensureSourceScopedStrandedRecoveryAction({
        issue: fresh,
        previousStatus: input.previousStatus,
        latestRun: input.latestRun,
        recoveryCause,
        recoveryOwnerAgentId: input.recoveryOwnerAgentId,
        successfulRunHandoffEvidence: input.successfulRunHandoffEvidence,
        blockerIssueIds: blockerIds,
      }, tx);
      if (unchangedWithoutWakeBudget) return null;
      const isProviderQuotaWait = recoveryCause === "provider_quota" &&
        !action.ownerAgentId && Boolean(action.returnOwnerAgentId);

      // Wakes and quota monitors are intentionally deferred until after commit.
      // Both can write issue/run state through another pooled connection and must
      // never publish work for a transaction that later rolls back.

      // BLO-27635: the `blocked`-with-no-blocker signature. See
      // `resolveStrandedEscalationStatus` for the full rationale; in short, a strand
      // with no recovery owner, no quota-monitor park, and no blocker edge is a
      // CAPACITY condition rather than a dependency, and writing `blocked` for it
      // froze a transient state into a permanent park that neither
      // `reconcileStrandedAssignedIssues` (status filter) nor the BLO-21523
      // reconciler (active-recovery-action suppression) will ever drain. Leave such a
      // row dispatchable so it self-heals when capacity returns, and keep every other
      // escalation side effect (recovery action, board-escalation comment, activity
      // record) so the strand stays visible.
      //
      // BLO-30743: `action.status === "escalated"` is the wake-exhaustion signal. The
      // BLO-21523 reconciler suppresses only on `active`, so an escalated action stops
      // holding the row back there while its still-populated `ownerAgentId` kept this
      // call writing `blocked` — the two sweeps then traded the row every 15 minutes.
      // Passing the status in makes both halves test "will anyone be woken" instead of
      // "is an owner named".
      const createMayHaveLanded = isK8sJobCreateThatMayHaveLanded(
        latestRunForReceipt?.errorCode,
        latestRunForReceipt?.error,
      );
      // The second arm keeps an ownerless row from going dispatchable on an agent holding a Job.
      const assigneeAfter = action.ownerAgentId ?? fresh.assigneeAgentId;
      const jobMayExist = createMayHaveLanded ||
        (assigneeAfter !== null && readJobHolderAgentIds(action.evidence).includes(assigneeAfter));
      const { status: escalatedStatus, hasNoRecoveryPath } = resolveStrandedEscalationStatus({
        jobMayExist,
        currentStatus: fresh.status,
        recoveryOwnerAgentId: action.ownerAgentId ?? null,
        isWakeExhaustedEscalation: action.status === "escalated",
        isProviderQuotaWait,
        blockerIssueIds: blockerIds,
        recoveryCause,
        // BLO-19924: the run, not just the cause — a re-routed workspace park carries
        // `stranded_assigned_issue` but must not be released to `todo` on exhaustion.
        latestRunErrorCode: latestRunForReceipt?.errorCode ?? null,
      });

      const escalatedAssigneeAgentId = action.ownerAgentId ?? fresh.assigneeAgentId;
      // PEN-6571: captured from the PRE-clear row and folded into this path's
      // existing escalation activity row below. Keyed on the *computed*
      // `escalatedStatus`, matching the spread it replaces.
      const monitorClear = buildIssueMonitorEligibilityClear({
        ...fresh,
        status: escalatedStatus,
        assigneeAgentId: escalatedAssigneeAgentId,
      });

      const issueUpdate = {
        status: escalatedStatus,
        blockedByIssueIds: blockerIds,
        assigneeAgentId: escalatedAssigneeAgentId,
        // BLO-29974: this is a service-layer write, so it bypasses the route-layer
        // monitor transition — nothing in `issuesSvc.update` clears a monitor that
        // the new status makes undeliverable. Left alone, an armed monitor survives
        // reading `scheduled` with a future `nextCheckAt` while being structurally
        // incapable of firing: a false liveness signal that also makes
        // `hasActiveMonitorPath` skip the row. Measured 2026-09-13 — three rows
        // parked here inside one 58-minute window, all false-live.
        //
        // Keyed on the *computed* `escalatedStatus`, not on `fresh.status`: the
        // BLO-27635 branch deliberately leaves capacity strands dispatchable, and
        // `buildIssueMonitorEligibilityClear` returns `null` whenever the resulting
        // status still allows a monitor, so that path is unaffected.
        ...(monitorClear?.patch ?? {}),
        expectedCurrentStatus: fresh.status,
        // Keep the assignee snapshot as a belt-and-braces write precondition.
        expectedCurrentAssigneeAgentId: fresh.assigneeAgentId,
      };
      // Any failed precondition rolls back the action and comments together with
      // this issue update, so no partial recovery state escapes the transaction.
      const updated = await issuesSvc.update(input.issue.id, issueUpdate, tx);
      if (!updated) throw new RecoveryEscalationRollback();
      if (isProviderQuotaWait) {
        return {
          updated,
          action,
          fresh,
          recoveryCause,
          hasNewActivitySinceLastAttempt,
          needsHumanDecision,
          blockerIds,
          // Carried on this branch too: it also falls through to
          // `enqueueSourceScopedStrandedRecoveryWake` below, so omitting it here would
          // widen the threaded type to `undefined` and silently drop the refusal signal
          // on the provider-quota park.
          documentWriteRefusedRunId,
          // BLO-21395: `null` suppresses the scheduler-side failure heartbeat. A provider
          // capacity park is not a strand the system has committed to — it may still
          // self-heal on retry — so emitting here would post a dark-window receipt about a
          // window that is very likely still live. Non-null on the stranding path below.
          schedulerFailureHeartbeat: null,
        };
      }

      const prefix = await getCompanyIssuePrefix(fresh.companyId, tx);
      const workspacePreflightHandoffCause = describeWorkspacePreflightRecoveryCause(input.latestRun);
      const recoveryOwner = action.ownerAgentId ? await getAgent(action.ownerAgentId, tx) : null;
      const sourceAssignee = fresh.assigneeAgentId ? await getAgent(fresh.assigneeAgentId, tx) : null;
      // The caller's comment may report a retry that never ran and says nothing about the Job.
      const jobCreateMarker = `Job create of run \`${latestRunForReceipt?.id}\``;
      const comment = createMayHaveLanded
        ? `Paperclip queued no follow-up run: the Kubernetes ${jobCreateMarker} ` +
          "failed, but the Job may exist. " +
          "A new run by the same agent would delete that Job as stale and repeat its work. " +
          "Check the Job before resuming or reassigning this issue." +
          (summarizeRunFailureForIssueComment(latestRunForReceipt) ?? "")
        : jobMayExist
          ? `${input.comment}\n\nAn earlier Kubernetes Job create by an agent on this issue may have left a Job. Check it before resuming or reassigning this issue.`
          : input.comment;
      let notice: SuccessfulRunHandoffNotice | null = null;
      // The handoff notice says nothing about the Job, so the Job warning replaces it.
      if (!jobMayExist && recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON && input.successfulRunHandoffEvidence) {
        notice = buildSuccessfulRunHandoffExhaustedNotice({
          issue: fresh,
          sourceRun: input.successfulRunHandoffEvidence.sourceRunId
            ? { id: input.successfulRunHandoffEvidence.sourceRunId, status: "succeeded" }
            : null,
          correctiveRun: input.latestRun ? { id: input.latestRun.id, status: input.latestRun.status } : null,
          sourceAssignee,
          recoveryIssue: null,
          recoveryActionId: action.id,
          recoveryOwner,
          latestIssueStatus: fresh.status,
          latestHandoffRunStatus: input.latestRun?.status ?? "unknown",
          missingDisposition: input.successfulRunHandoffEvidence.missingDisposition,
        });
      }
      // BLO-18860: a recovery escalation that moves the issue to a NEW owner is
      // a transfer of write access away from the previous assignee — after it,
      // that agent's `allow_self` grant is gone and its next PATCH/comment on
      // the issue 403s. Make the transfer legible in the issue history (naming
      // the recovery action AND the cause) instead of only in
      // `activeRecoveryAction`, so the previous owner and any reader can see
      // who owns it now and why. `fresh` was read before the status/assignee
      // update below, so its `assigneeAgentId` is the pre-transfer owner.
      const reassignsAssignee = Boolean(
        action.ownerAgentId && action.ownerAgentId !== fresh.assigneeAgentId,
      );
      // Stable dedup key for the transfer announcement: one comment per
      // (recovery action, new owner), so a repeated escalation to the SAME
      // owner stays silent while a transfer to a new owner is always announced.
      const reassignmentMarker = `Reassigned by recovery action \`${action.id}\` to owner \`${action.ownerAgentId}\``;
      const recoveryLine = action.ownerAgentId
        ? [
          "",
          `- Recovery action: \`${action.id}\` (cause \`${recoveryCause}\`, attempt ${action.attemptCount})`,
          `- Recovery owner: ${agentUiLink(recoveryOwner, prefix)}`,
          ...(reassignsAssignee
            ? [
              `- ${reassignmentMarker}: taken over from ${agentUiLink(sourceAssignee, prefix)}, which can no longer PATCH this issue as its assignee.`,
              // BLO-19124: this line used to say "no longer PATCH or comment",
              // which is false — `agentHasRecoveryHandoffGrantOnIssue`
              // (BLO-18906, TTL BLO-20263) deliberately keeps the comment
              // channel open to exactly this agent. Measured cost of the wrong
              // sentence on BLO-33322: the previous owner went on to complete
              // the work, read "cannot comment", recorded nothing, and the row
              // read as dead for 42 minutes while it was most active.
              `- ${agentUiLink(sourceAssignee, prefix)} CAN still comment here for ${recoveryHandoffCommentGrantTtlHours()} hours after this transfer, and should: post what it already knows and anything it does next, so the recovery owner does not start cold.`,
            ]
            : []),
          workspacePreflightHandoffCause
            ? `- Next action: ${workspacePreflightHandoffCause}`
            : "- Next action: the recovery owner should restore a live execution path, fix the runtime/adapter failure, or "
              + buildManualResolutionGuidance(input.issue.id),
        ].join("\n")
        : [
          "",
          `- Recovery action: \`${action.id}\` (cause \`${recoveryCause}\`, attempt ${action.attemptCount})`,
          "- Recovery owner: board escalation, because Paperclip could not find an invokable manager, creator, or executive owner with budget available.",
          // BLO-27635: say which status this left behind. When there is no owner AND no
          // blocker edge the row is deliberately NOT parked in `blocked` — it stays
          // dispatchable so it resumes on its own once an owner becomes invokable.
          ...(hasNoRecoveryPath
            ? [
              `- Issue status: left \`${escalatedStatus}\` rather than \`blocked\`, because no owner and no blocker edge means a \`blocked\` park here would never be re-swept or drained. It will dispatch again on its own once an invokable owner with budget exists.`,
            ]
            : []),
          "- Next action: a board operator should assign an invokable recovery owner, fix the agent/runtime state, or "
            + buildManualResolutionGuidance(input.issue.id),
        ].join("\n");

      // A later attempt normally stays silent (one comment per action), but a
      // reassignment on that attempt must still be announced. The notice path
      // keeps its own metadata-based dedup, so leave it on the original gate.
      const announcesReassignment = reassignsAssignee && !notice;
      const shouldPostEscalationComment =
        action.attemptCount === 1 ||
        recoveryCause === "workspace_validation_failed" ||
        recoveryCause === "configuration_incomplete" ||
        createMayHaveLanded ||
        announcesReassignment;
      if (shouldPostEscalationComment) {
        // An earlier comment counts only if it carries all of these. The Job warning is per run, so
        // neither a comment on this action nor an announcement of this owner swallows it.
        const requiredMarkers = [
          ...(createMayHaveLanded ? [jobCreateMarker] : []),
          ...(announcesReassignment ? [reassignmentMarker] : []),
        ];
        if (requiredMarkers.length === 0) requiredMarkers.push(`Recovery action: \`${action.id}\``);
        const hasEscalationComment = await tx
          .select({ id: issueComments.id, body: issueComments.body, metadata: issueComments.metadata })
          .from(issueComments)
          .where(and(eq(issueComments.issueId, fresh.id), eq(issueComments.authorType, "system")))
          .orderBy(desc(issueComments.createdAt))
          .limit(50)
          .then((rows) =>
            rows.some((row) =>
              requiredMarkers.every((marker) => (row.body ?? "").includes(marker)) ||
              (!jobMayExist && noticeMetadataReferencesRecoveryAction(row.metadata, action.id)),
            ),
          );

        if (!hasEscalationComment) {
          if (notice) {
            await issuesSvc.addComment(fresh.id, notice.body, {}, {
              authorType: "system",
              presentation: notice.presentation,
              metadata: notice.metadata,
            }, tx);
          } else {
            await issuesSvc.addComment(
              fresh.id,
              `${comment ?? "Automatic stranded-work recovery needs manual attention."}${recoveryLine}`,
              {},
              { authorType: "system" },
              tx,
            );
          }
        }
      }

      // BLO-18996: the wake budget is spent, so no further sweep will wake anyone for
      // this action. Say so once, on the source issue, rather than letting the loop go
      // quiet with no explanation — a silent stop reads exactly like a silent re-fire to
      // whoever is looking at the issue. Keyed on the action id so it lands once per
      // action, not once per subsequent sweep.
      if (strandedRecoveryWakeAttemptsExhausted(action)) {
        // Which bound stopped it, because the operator's next move differs: a spent
        // per-owner budget can be restored by handing the action to a different owner, but
        // the horizon cannot be restored at all — that action is done being auto-worked.
        const attemptBudgetSpent = action.attemptCount > (action.maxAttempts ?? Infinity);
        // Key the dedup marker on whatever starts a new sequence for the bound that fired.
        // The row is reused across reassignments (`upsertSourceScoped` updates the active row
        // in place), so an id-only marker would suppress this notice forever after the first
        // exhaustion — including for a later owner whose budget legitimately reset and was
        // then spent again, hence the owner in the attempt-budget key. The horizon is the
        // opposite case: it fires once and stays fired while ownership churns underneath, so
        // keying it on the owner would re-announce on every ping-pong sweep. Key it on the
        // horizon instant, which is fixed for the life of the action.
        const exhaustionMarker = attemptBudgetSpent
          ? `Recovery wake budget exhausted for action \`${action.id}\` (owner \`${action.ownerAgentId ?? "unassigned"}\`)`
          : `Recovery wake horizon reached for action \`${action.id}\` (horizon \`${
            action.timeoutAt instanceof Date ? action.timeoutAt.toISOString() : String(action.timeoutAt)
          }\`)`;
        // Exact, unbounded marker lookup — deliberately NOT a "scan the latest N comments"
        // window. This notice fires at the END of an action's life, which is precisely when
        // the source issue has accumulated the most automation chatter, so a bounded window
        // is guaranteed to age the marker out and let a later sweep re-announce the same
        // exhaustion. Filtered by issue + author in SQL and capped at one row, so it costs
        // an index seek rather than the 50-row fetch it replaces.
        const alreadyAnnounced = await tx
          .select({ id: issueComments.id })
          .from(issueComments)
          .where(and(
            eq(issueComments.issueId, fresh.id),
            eq(issueComments.authorType, "system"),
            sql`${issueComments.body} LIKE ${`%${escapeLikePattern(exhaustionMarker)}%`} ESCAPE '\\'`,
          ))
          .limit(1)
          .then((rows) => rows.length > 0);
        if (!alreadyAnnounced) {
          await issuesSvc.addComment(
            fresh.id,
            [
              `${exhaustionMarker}.`,
              "",
              attemptBudgetSpent
                ? `Paperclip woke the recovery owner ${action.maxAttempts} times without this action being ` +
                  "discharged, so it has stopped waking anyone for it. The action stays open and needs a human " +
                  "or a board operator to resolve it."
                : "This recovery action passed its auto-recovery horizon without being discharged, so Paperclip " +
                  "has stopped waking anyone for it. Recovery ownership was being reassigned faster than any one " +
                  "owner could spend its attempt budget, which is why the attempt count below is low. The action " +
                  "stays open and needs a human or a board operator to resolve it.",
              "",
              `- Recovery owner: ${agentUiLink(recoveryOwner, prefix)}`,
              `- Attempts: ${action.attemptCount} (budget ${action.maxAttempts})`,
              `- Auto-recovery horizon: ${
                action.timeoutAt instanceof Date ? action.timeoutAt.toISOString() : String(action.timeoutAt ?? "none")
              }`,
              `- Cause: \`${recoveryCause}\``,
              attemptBudgetSpent
                ? "- Next action: discharge or cancel this recovery action, reassign the source issue, or record an " +
                  "intentional manual resolution. Handing the action to a different recovery owner starts a fresh " +
                  "attempt sequence and restores the wake budget; re-running it against the same owner does not."
                : "- Next action: discharge or cancel this recovery action, or record an intentional manual " +
                  "resolution. Reassigning will NOT restore the wake budget — the horizon above is fixed for the " +
                  "life of the action, so a new owner does not get fresh attempts.",
            ].join("\n"),
            {},
            { authorType: "system" },
            tx,
          );
        }
      }

      const publishEscalationActivity = await logActivity(tx as unknown as Db, {
        companyId: fresh.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON
          ? "issue.successful_run_handoff_escalated"
          : "issue.updated",
        entityType: "issue",
        entityId: fresh.id,
        details: {
          identifier: fresh.identifier,
          status: escalatedStatus,
          previousStatus: input.previousStatus,
          // BLO-27635: the before/after pair for THIS write. `previousStatus` above is
          // the caller's classification of how the row was categorised on entry, not the
          // row's own prior status, so it cannot answer "what did this escalation
          // change". `recoveryPathAbsent` makes the rows diverted away from `blocked`
          // queryable without re-deriving the three-way predicate from owner/blocker
          // fields.
          statusBefore: fresh.status,
          statusAfter: escalatedStatus,
          recoveryPathAbsent: hasNoRecoveryPath,
          // PEN-6571: null when the escalated status still allows a monitor, so
          // this key doubles as "did this escalation clear one".
          // PEN-6577: `clearedAudit` is identical to `audit` on this path —
          // `buildIssueMonitorEligibilityClear` returns non-null only when the
          // row held a monitor — but all three sibling payloads now read the
          // same field, so the shared meaning survives a reader who checks one.
          monitorCleared: monitorClear?.clearedAudit ?? null,
          source: recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON
            ? "recovery.reconcile_successful_run_handoff_missing_state"
            : recoveryCause === "workspace_validation_failed"
              ? "recovery.reconcile_workspace_validation_failed"
              : recoveryCause === "configuration_incomplete"
                ? "recovery.reconcile_configuration_incomplete"
                : recoveryCause === "execution_review_participant_recovery"
                  ? "recovery.reconcile_execution_review_participant"
              : "recovery.reconcile_stranded_assigned_issue",
          recoveryCause,
          latestRunId: input.latestRun?.id ?? null,
          latestRunStatus: input.latestRun?.status ?? null,
          latestRunErrorCode: input.latestRun?.errorCode ?? null,
          recoveryActionId: action.id,
          recoveryActionAttemptCount: action.attemptCount,
          // BLO-18996: the fields a "which recovery actions have stopped making progress"
          // query needs, without having to join the actions table. `attemptCount` alone is
          // not enough to spot a stalled action, because owner churn keeps it near 1 — the
          // horizon is what identifies that class.
          recoveryActionMaxAttempts: action.maxAttempts,
          recoveryWakeBudgetExhausted: strandedRecoveryWakeAttemptsExhausted(action),
          recoveryWakeHorizonAt: action.timeoutAt instanceof Date
            ? action.timeoutAt.toISOString()
            : action.timeoutAt ?? null,
          recoveryOwnerAgentId: action.ownerAgentId,
          previousOwnerAgentId: action.previousOwnerAgentId,
          returnOwnerAgentId: action.returnOwnerAgentId,
          blockerIssueIds: blockerIds,
          // BLO-32566 AC: the refusal must be discoverable without reading the blocked
          // issue's own documents — the surface the first two occurrences were reported
          // on and lost. This is the gate INPUT only: the newest run on the issue was
          // refused a document write. Whether a planning-capable wake actually went out
          // because of it (`recoveryWorkClass`, `escalatedAfterDocumentWriteRefusal`) is
          // recorded by `enqueueSourceScopedStrandedRecoveryWake` on the
          // `recovery.stranded_recovery_wake_dispatched` row, after the enqueue returned a
          // run. This row commits before that enqueue runs, so a delivery claim written
          // here would be a prediction — false on the exhaustion gate, on a missing
          // fallback assignee, and on every null/throw path out of `enqueueWakeup`.
          documentWriteRefusedRunId,
        },
      }, {
        // The activity row is transactional; publish only after its commit.
        deferPublish: true,
      });

      return {
        updated,
        action,
        fresh,
        recoveryCause,
        hasNewActivitySinceLastAttempt,
        needsHumanDecision,
        blockerIds,
        publishEscalationActivity,
        // BLO-32566 (review): the wake dispatched below must key off the same locked read
        // this row recorded the refusal from, or the dispatch row and this row name
        // different refused runs for one escalation.
        documentWriteRefusedRunId,
        // BLO-21395: the scheduler-side failure heartbeat is cross-posted after this
        // transaction commits, and `prefix` is only derived in here — threading it out
        // beats a second `getCompanyIssuePrefix` round trip on the same company. Non-null
        // marks this as a real strand, distinguishing it from the provider-quota park above.
        schedulerFailureHeartbeat: { prefix },
      };
    }).catch((error) => {
      if (error instanceof RecoveryEscalationRollback) return null;
      throw error;
    });
    if (!escalation) return null;

    // All durable state is committed now. Publish the activity before independent
    // wake dispatch; a dispatch failure leaves the recovery action for the next sweep.
    escalation.publishEscalationActivity?.();

    // The active recovery action committed above is the durable wake intent.
    // Dispatch after releasing the stage row lock: enqueueWakeup may claim the
    // issue synchronously, and running it inside this transaction would either
    // self-block or publish work that an eventual rollback made inapplicable.
    // A failed dispatch leaves the action active for the next recovery sweep.
    if (escalation.recoveryCause === "provider_quota" && !escalation.action.ownerAgentId && escalation.action.returnOwnerAgentId) {
      await ensureProviderQuotaWaitRecoveryMonitor({
        issue: escalation.updated,
        latestRun: input.latestRun,
        actionId: escalation.action.id,
        agentId: escalation.action.returnOwnerAgentId,
      });
    }
    await enqueueSourceScopedStrandedRecoveryWake({
      action: escalation.action,
      issue: escalation.fresh,
      latestRun: input.latestRun,
      documentWriteRefusedRunId: escalation.documentWriteRefusedRunId,
      recoveryCause: escalation.recoveryCause,
      hasNewActivitySinceLastAttempt: escalation.hasNewActivitySinceLastAttempt,
      expectedLockOwnerState: {
        executionRunId: escalation.updated.executionRunId,
        checkoutRunId: escalation.updated.checkoutRunId,
        assigneeAgentId: escalation.updated.assigneeAgentId,
      },
    });
    if (escalation.needsHumanDecision) {
      const assigneeAgent = escalation.fresh.assigneeAgentId
        ? await db
          .select({ name: agents.name })
          .from(agents)
          .where(and(eq(agents.companyId, escalation.fresh.companyId), eq(agents.id, escalation.fresh.assigneeAgentId)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
        : null;
      await emitNeedsHumanDecisionEscalationEvent({
        issue: escalation.fresh,
        assigneeAgentName: assigneeAgent?.name ?? null,
        blockedByIssueIds: escalation.blockerIds,
      });
    }

    // BLO-21395: cross-post the scheduler-side failure heartbeat to the routine's alert
    // surface, so a window that stranded before its runbook could emit is never silent.
    // Deliberately after commit, next to the other deferred side-effects: this writes a
    // comment to a *different* issue, and inside the transaction a failure to post would
    // roll back an escalation that is otherwise correct and already decided. `null` means
    // the provider-quota park path, which must not emit — see the early return above.
    if (escalation.schedulerFailureHeartbeat) {
      await postRoutineSchedulerFailureHeartbeat(
        { db, addComment: issuesSvc.addComment, logger },
        {
          issue: escalation.fresh,
          disposition: {
            kind: "stranded",
            failureClass: latestRunForReceipt?.errorCode ?? escalation.recoveryCause,
          },
          prefix: escalation.schedulerFailureHeartbeat.prefix,
        },
      );
    }

    return escalation.updated;
  }

  function buildZeroTokenStartupFailureComment(input: {
    previousStatus: "todo" | "in_progress";
    latestRun: LatestIssueRun;
  }) {
    const errorCode = readNonEmptyString(input.latestRun?.errorCode) ?? "context_overflow";
    const verb = input.previousStatus === "todo" ? "dispatch" : "continuation";
    return (
      `Paperclip skipped automatic ${verb} recovery for this assigned \`${input.previousStatus}\` issue ` +
      `because the last run failed with \`${errorCode}\` and burned zero tokens — a structural, pre-model ` +
      "startup wedge (a poisoned/oversized session, or a model-config mismatch), not a transient failure. " +
      "A `stranded_issue_recovery` wrapper would just re-invoke the same wedged session and loop, so none " +
      "was created (see BLO-5681). Moving it to `blocked` so the chain-of-command owner can clear the wedge " +
      "(reset the session, fix the adapter config, or reassign) before work resumes. The invariant will not " +
      "re-fire until the issue leaves `blocked` and a non-zero-token run completes."
    );
  }

  // BLO-5681: when a stranded issue's latest terminal failure is a structural,
  // zero-token pre-model startup wedge (context_overflow / context_length_exceeded
  // / startup_error_pre_model), escalate the source straight to `blocked` WITHOUT
  // a `stranded_issue_recovery` wrapper. A wrapper re-runs the same wedged session
  // and produces another zero-token failed run — the BLO-5378 → BLO-5676 loop
  // (9 zero-token runs in ~1h). Because `reconcileStrandedAssignedIssues` only
  // scans `todo`/`in_progress`, a `blocked` issue is never re-swept, so this
  // escalation fires exactly once until a human moves the issue back; owner
  // attention is then routed through the standard blocked-issue liveness path.
  async function escalateZeroTokenStartupFailureIssue(input: {
    issue: typeof issues.$inferSelect;
    previousStatus: "todo" | "in_progress";
    latestRun: LatestIssueRun;
    expectedLockOwnerState?: IssueLockOwnerState | null;
  }) {
    const result = await db.transaction(async (tx) => {
      // Serialize per (company, source-issue) so racing reconcile sweeps don't
      // double-escalate. Xact-scoped advisory lock, same key shape as
      // escalateStrandedAssignedIssue.
      await lockIssueOwnership(tx, input.issue.companyId, input.issue.id);

      const [fresh] = await tx
        .select()
        .from(issues)
        .where(eq(issues.id, input.issue.id))
        .limit(1)
        .for("update");
      if (!fresh) return null;
      // Peer sweep already escalated this source under the lock.
      if (fresh.status === "blocked") return fresh;
      if (fresh.status !== input.previousStatus) return null;
      if (
        input.expectedLockOwnerState &&
        !issueLockOwnerStateMatches(input.expectedLockOwnerState, {
          executionRunId: fresh.executionRunId,
          checkoutRunId: fresh.checkoutRunId,
          assigneeAgentId: fresh.assigneeAgentId,
        })
      ) return null;

      // PEN-6571: see the sibling escalation above — captured pre-clear and
      // folded into this path's existing `issue.updated` row.
      const monitorClear = buildIssueMonitorClear({
        issue: fresh,
        policy: normalizeIssueExecutionPolicy(fresh.executionPolicy ?? null),
        clearReason: "suppressed_by_status",
      });

      let updated: Awaited<ReturnType<typeof issuesSvc.update>>;
      try {
        updated = await issuesSvc.update(
          fresh.id,
          {
            status: "blocked",
            ...monitorClear.patch,
            expectedCurrentStatus: fresh.status,
            expectedCurrentAssigneeAgentId: fresh.assigneeAgentId,
            expectedCurrentCheckoutRunId: fresh.checkoutRunId,
            expectedCurrentExecutionRunId: fresh.executionRunId,
          },
          tx,
        );
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) return null;
        throw error;
      }
      if (!updated) return null;

      await issuesSvc.addComment(
        fresh.id,
        buildZeroTokenStartupFailureComment({
          previousStatus: input.previousStatus,
          latestRun: input.latestRun,
        }),
        {},
        { authorType: "system" },
        tx,
      );

      const publish = await logActivity(tx as unknown as Db, {
        companyId: fresh.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.updated",
        entityType: "issue",
        entityId: fresh.id,
        details: {
          identifier: fresh.identifier,
          status: "blocked",
          previousStatus: input.previousStatus,
          source: "recovery.reconcile_stranded_assigned_issue.zero_token_startup_failure",
          // PEN-6577: `clearedAudit`, not `audit` — see the sibling escalation
          // above. Same key, same meaning, one definition.
          monitorCleared: monitorClear.clearedAudit,
          latestRunId: input.latestRun?.id ?? null,
          latestRunStatus: input.latestRun?.status ?? null,
          latestRunErrorCode: input.latestRun?.errorCode ?? null,
          recoveryWrapperSuppressed: true,
        },
      }, { deferPublish: true });

      return { updated, publish };
    });
    if (!result) return null;
    if ("publish" in result) result.publish();
    return "updated" in result ? result.updated : result;
  }

  // BLO-10889 (BLO-10866 WS2): defense-in-depth for the zero-token
  // startup-failure wedge. Escalating straight to `blocked` (BLO-5681) is
  // safe but leaves a poisoned session stuck until a human manually resets
  // it or reassigns to a different agent (the only known escape, per
  // BLO-10866/BLO-10777). Now that a persisted task session can be cleared
  // in place, try ONE bounded reset-and-retry first: clear the agent's task
  // session for this issue, then re-dispatch. `escalateZeroTokenStartupFailureIssue`
  // remains the fallback if that retry also fails (see
  // isZeroTokenSessionResetRetryRun above) — so this never loops past one
  // extra attempt. Returns the queued run row, or null if the retry could
  // not be dispatched (caller falls back to `skipped`).
  async function resetSessionAndRetryZeroTokenFailure(input: {
    issue: typeof issues.$inferSelect;
    agent: typeof agents.$inferSelect;
    latestRun: NonNullable<LatestIssueRun>;
  }) {
    const taskKey =
      readNonEmptyString(parseObject(input.latestRun.contextSnapshot).taskKey) ?? input.issue.id;
    const scheduledRetryAttempt = Math.min(
      (input.latestRun.scheduledRetryAttempt ?? 0) + 1,
      SESSION_UNAVAILABLE_RECOVERY_MAX_ATTEMPTS,
    );
    const queued = await enqueueStrandedIssueRecovery({
      issueId: input.issue.id,
      agentId: input.agent.id,
      reason: "issue_zero_token_session_reset",
      retryReason: ZERO_TOKEN_SESSION_RESET_RETRY_REASON,
      source: "issue.zero_token_session_reset_recovery",
      retryOfRunId: input.latestRun?.id ?? null,
      extraContext: { scheduledRetryAttempt, taskKey },
    });
    if (!queued) return null;

    await issuesSvc.addComment(
      input.issue.id,
      "Paperclip detected a zero-token startup wedge on this assigned issue's last run " +
        "(the BLO-10866 poisoned-session signature). Instead of re-invoking the same possibly-poisoned " +
        "session, the agent's persisted task session was reset and a fresh retry was queued. If this " +
        "retry also fails with zero tokens, the issue will move to `blocked` for manual attention.",
      {},
      { authorType: "system" },
    );

    return queued;
  }

  function sessionUnavailableAdapterMismatch(input: {
    latestRun: LatestIssueRun;
    agent: typeof agents.$inferSelect | null;
    historicalAdapterType?: string | null;
  }): { historicalAdapterType: string; currentAdapterType: string } | null {
    if (!input.latestRun || !input.agent || input.latestRun.agentId !== input.agent.id) return null;
    const historicalAdapterType =
      readNonEmptyString(input.historicalAdapterType) ??
      readNonEmptyString(parseObject(input.latestRun.contextSnapshot).adapterType);
    const currentAdapterType = readNonEmptyString(input.agent.adapterType);
    if (
      !historicalAdapterType ||
      !currentAdapterType ||
      historicalAdapterType === currentAdapterType ||
      (input.latestRun.errorCode?.trim() !== "session_unavailable" &&
        !isLegacySessionUnavailableAdapterMismatch({
          run: { ...input.latestRun, adapterType: historicalAdapterType },
          currentAdapterType,
        }))
    ) {
      return null;
    }
    return { historicalAdapterType, currentAdapterType };
  }

  async function resolveSessionUnavailableRunAdapterType(input: {
    issue: typeof issues.$inferSelect;
    latestRun: NonNullable<LatestIssueRun>;
  }) {
    const snapshottedAdapterType = readNonEmptyString(
      parseObject(input.latestRun.contextSnapshot).adapterType,
    );
    if (snapshottedAdapterType || !input.latestRun.sessionIdBefore) {
      return snapshottedAdapterType;
    }
    const taskKey =
      readNonEmptyString(parseObject(input.latestRun.contextSnapshot).taskKey) ?? input.issue.id;

    return db
      .select({ adapterType: agentTaskSessions.adapterType })
      .from(agentTaskSessions)
      .where(
        and(
          eq(agentTaskSessions.companyId, input.issue.companyId),
          eq(agentTaskSessions.agentId, input.latestRun.agentId),
          eq(agentTaskSessions.taskKey, taskKey),
          eq(agentTaskSessions.sessionDisplayId, input.latestRun.sessionIdBefore),
        ),
      )
      .limit(1)
      .then((rows) => readNonEmptyString(rows[0]?.adapterType));
  }

  function buildSessionUnavailableAdapterMismatchComment(input: {
    previousStatus: "todo" | "in_progress";
    historicalAdapterType: string;
    currentAdapterType: string;
  }) {
    const verb = input.previousStatus === "todo" ? "dispatch" : "continuation";
    return (
      `Paperclip detected a \`Session unavailable\` ${verb} failure from ` +
      `\`${input.historicalAdapterType}\`, but the assigned agent now uses ` +
      `\`${input.currentAdapterType}\`. This run is not eligible for the OpenCode ` +
      "session-reset path, and retrying it under the new adapter would reclassify stale " +
      "runtime evidence. Moving it to `blocked` so an operator can restart the work " +
      "intentionally under the current adapter or clear the stale failure."
    );
  }

  async function persistAdapterFailureRecoveryClassification(
    latestRun: NonNullable<LatestIssueRun>,
    classification: NonNullable<AdapterFailureRecoveryClassification>,
  ): Promise<NonNullable<LatestIssueRun>> {
    const classifiedRun = withAdapterFailureRecoveryClassification(latestRun, classification);

    await db
      .update(heartbeatRuns)
      .set({
        errorCode: classifiedRun.errorCode,
        // PEN-3153: re-persists the stored adapter `resultJson` with a recovery
        // classification added, through a direct UPDATE that never reaches the
        // heartbeat status writers where the scrub otherwise sits.
        resultJson: redactRunResultJson(parseObject(classifiedRun.resultJson)),
        updatedAt: new Date(),
      })
      .where(eq(heartbeatRuns.id, latestRun.id));

    return classifiedRun;
  }

  function withAdapterFailureRecoveryClassification(
    latestRun: NonNullable<LatestIssueRun>,
    classification: NonNullable<AdapterFailureRecoveryClassification>,
  ): NonNullable<LatestIssueRun> {
    const resultJson = parseObject(latestRun.resultJson);
    // Enumerated per kind rather than as a binary ternary: the previous shape
    // treated "not provider_quota" as "configuration_incomplete", so any kind
    // added later silently inherited a credential error family and an errorCode
    // equal to its own kind name -- a code no classification set recognizes.
    const classified = classification.kind === "provider_quota"
      ? {
          errorCode: "provider_quota",
          metadata: {
            errorFamily: "provider_quota",
            retryNotBefore: classification.retryAt.toISOString(),
            transientRetryNotBefore: classification.retryAt.toISOString(),
            providerQuotaRetryNotBefore: classification.retryAt.toISOString(),
          },
        }
      : classification.kind === "workspace_git_transport"
      // BLO-31351: stamped with the durable `workspace_validation_failed` code,
      // not with the kind name. That code is what the recovery cause, the
      // manual-repair wake policy and the budget exemption are all keyed on, so
      // labelling the run anything else would leave a later sweep re-deriving a
      // generic default-budget retry for a fault it already understood. The
      // specific cause is preserved in `errorFamily` for diagnosis.
      ? {
          errorCode: "workspace_validation_failed",
          metadata: {
            errorFamily: "workspace_git_transport",
            workspaceGitTransportDetail: classification.detail,
          },
        }
      : {
          errorCode: "configuration_incomplete",
          metadata: { errorFamily: "configuration_incomplete" },
        };
    const errorCode = classified.errorCode;

    return {
      ...latestRun,
      errorCode,
      resultJson: {
        ...resultJson,
        ...classified.metadata,
        recoveryClassification: classification.kind,
      },
    };
  }

  async function scheduleProviderQuotaRecoveryMonitor(input: {
    issue: typeof issues.$inferSelect;
    latestRun: NonNullable<LatestIssueRun>;
    classification: Extract<NonNullable<AdapterFailureRecoveryClassification>, { kind: "provider_quota" }>;
  }) {
    if (input.issue.status !== "in_progress" && input.issue.status !== "in_review") return null;

    const targetAgentId = getAdapterFailureRecoveryTargetAgentId(input.issue);
    if (!targetAgentId || input.latestRun.agentId !== targetAgentId) return null;

    const previousPolicy = normalizeIssueExecutionPolicy(input.issue.executionPolicy ?? null);
    const retryTargetDescription = input.issue.status === "in_review"
      ? "the active review participant"
      : "the original assignee";
    const policy = {
      ...(previousPolicy ?? { mode: "normal" as const, commentRequired: true, stages: [] }),
      monitor: {
        nextCheckAt: input.classification.retryAt.toISOString(),
        notes: input.classification.parsedResetTime
          ? `Provider usage quota reached; retry ${retryTargetDescription} at the provider reset time.`
          : `Provider usage quota reached; retry ${retryTargetDescription} after the default recovery backoff.`,
        scheduledBy: "assignee" as const,
        kind: "external_service" as const,
        serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
        externalRef: input.latestRun.id,
        timeoutAt: null,
        // PEN-3803: this arm used to pass `maxAttempts: null` and rely on the
        // arm-time validator never applying the scheduler's default ceiling.
        // That escape is gone — an arm the scheduler would clear as
        // `max_attempts_exhausted` is now refused 422 — and this call site has
        // no try/catch, so on a row already at the ceiling the refusal would
        // propagate out of the recovery sweep.
        //
        // Granting an explicit budget is also the honest shape here. This is a
        // backoff against a provider reset time, not the self-perpetuating poll
        // loop the ceiling exists to stop, so the extension is legitimate — but
        // it should be recorded and bounded rather than silently unbounded.
        // `null` (no representable renewal, i.e. 100+ attempts already made)
        // means this row has polled far past anything a quota backoff needs;
        // leave it unarmed, log why, and let the caller record a skip.
        // `issues.monitor_attempt_count` is `notNull().default(0)`, so this is
        // the row's real count with no fallback needed.
        maxAttempts: renewedIssueMonitorMaxAttempts(input.issue.monitorAttemptCount),
        recoveryPolicy: "wake_owner" as const,
      },
    };
    if (policy.monitor.maxAttempts === null) {
      // PEN-3803 review follow-up: this is the one `return null` on this path
      // that is NOT a transient failure, and the caller books it as a bare
      // `result.skipped += 1` alongside ~35 other exits. Without this line a row
      // stuck in quota backoff past MAX_ISSUE_MONITOR_MAX_ATTEMPTS simply stops
      // being re-armed and goes dark: no monitor, no activity row, and a skip
      // counter that cannot say which guard produced it. A quota backoff is a
      // wait on a provider reset time, so 100+ attempts means something other
      // than the provider is wrong and a human needs to be able to find it.
      logger.warn(
        {
          issueId: input.issue.id,
          companyId: input.issue.companyId,
          runId: input.latestRun.id,
          attemptCount: input.issue.monitorAttemptCount,
        },
        "provider-quota recovery monitor not re-armed: monitor attempts exhausted beyond any representable renewal",
      );
      return null;
    }
    const transition = applyIssueMonitorPolicyTransition({
      issue: input.issue,
      policy,
      previousPolicy,
      requestedStatus: input.issue.status,
      requestedAssigneePatch: {},
      actor: { agentId: null, userId: null },
      monitorExplicitlyUpdated: true,
    });
    const updated = await issuesSvc.update(input.issue.id, {
      ...transition.patch,
      executionPolicy: policy,
    });
    if (!updated) return null;

    await logActivity(db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "recovery",
      agentId: null,
      runId: input.latestRun.id,
      action: "issue.monitor_scheduled",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        identifier: input.issue.identifier,
        source: "recovery.provider_quota",
        latestRunId: input.latestRun.id,
        errorCode: "provider_quota",
        nextCheckAt: input.classification.retryAt.toISOString(),
        parsedResetTime: input.classification.parsedResetTime,
        targetAgentId,
      },
    });

    return updated;
  }

  function getAdapterFailureRecoveryTargetAgentId(issue: typeof issues.$inferSelect) {
    if (issue.status !== "in_review") return issue.assigneeAgentId;

    const pendingExecutionState = parseIssueExecutionState(issue.executionState);
    const participant = pendingExecutionState?.status === "pending"
      ? pendingExecutionState.currentParticipant
      : null;
    return participant?.type === "agent" ? participant.agentId : null;
  }

  function hasPendingProviderQuotaRecoveryMonitor(
    issue: typeof issues.$inferSelect,
    latestRun: LatestIssueRun,
    now: Date,
  ) {
    if (!latestRun || !issue.monitorNextCheckAt || issue.monitorNextCheckAt.getTime() <= now.getTime()) return false;
    const monitor = parseObject(parseObject(issue.executionPolicy).monitor);
    return readNonEmptyString(monitor.serviceName) === PROVIDER_QUOTA_MONITOR_SERVICE_NAME &&
      readNonEmptyString(monitor.externalRef) === latestRun.id;
  }

  async function reconcileStrandedAssignedIssues(opts?: {
    issueCreatedAtGte?: Date | null;
    // PEN-4381: the chain this pass belongs to, echoed onto the phase-timing
    // line below so it joins to the chain's per-pass lines by KEY rather than
    // by falling inside pass 1's window. Undefined for the startup pass and
    // for tests, which belong to no chain — pino omits the field entirely.
    recoveryChainId?: string;
    // BLO-49596: polled before each candidate. True once the process is
    // shutting down, so the pass stops instead of outliving the termination
    // grace while its holder keeps renewing the scheduler lease. Candidates not
    // reached show up as `candidatesScanned - candidates.count`.
    shouldStop?: () => boolean;
  }) {
    // PEN-3636: published on the pass's own log line below, then cleared in the
    // `finally` so nothing outside a sweep is ever timed into it. Assigned rather
    // than pushed/popped because this sweep is single-flight — `index.ts` will not
    // start a chain while one is in flight — so there is never a second pass to
    // nest. If that gate is ever removed, the CLEAR below is the sharper problem
    // rather than the assignment: whichever pass finishes FIRST sets
    // `activePassTimer = null`, so a still-running pass silently loses all its
    // `escalate.*` timing from that moment on, while the pass that already emitted
    // carries the other's spans. Both are diagnostic inaccuracy only, but read this
    // before concluding the gate is safe to remove.
    //
    // Split into an inner function purely so the `finally` cannot be skipped: the
    // sweep body has many early paths, and a bare try/finally wrapped around all of
    // it would have to be re-indented wholesale.
    const passTimer = createPassTimer();
    activePassTimer = passTimer;
    // Filled by the inner function once the candidate query resolves. `null` means
    // the pass died before it had a population — which is itself the reading, and
    // is why this is not defaulted to 0: a pass that threw in `candidateQuery` and
    // a pass that genuinely found no candidates are different failures.
    const scanned: { candidates: number | null; stoppedForShutdown?: boolean } = { candidates: null };
    let completed = false;
    try {
      const swept = await runStrandedAssignedIssueSweep(opts, passTimer, scanned);
      // BLO-49596: a shutdown-truncated pass is not complete.
      completed = !scanned.stoppedForShutdown;
      return swept;
    } finally {
      activePassTimer = null;
      // PEN-3636: one line per pass, unconditional, emitted HERE in the `finally`
      // rather than at the tail of the inner function.
      //
      // In the `finally` because a pass that THROWS is the one most worth
      // diagnosing, and emitting from the tail would discard its entire
      // accumulated timing. The sweep's per-issue error boundary does not cover
      // this: `candidateQuery`, the `orphanBlockerSweep` and the whole post-loop
      // tail sit outside it, and the sweep body has no top-level try/catch. So a
      // pool timeout or a dropped connection part-way through a pass already
      // measured at up to 86 minutes unwinds straight through here. This is
      // `pass-timing.ts`'s own argument for recording a throwing PHASE in a
      // `finally`, applied one level up to the pass.
      //
      // Unconditional on purpose, unlike the funnel line in the sweep. That one is
      // gated on a non-empty suppressed population so a quiet sweep stays quiet;
      // this one is the record of where a pass's wall clock went, and a FAST pass
      // is exactly the observation the slow ones have to be compared against.
      // Gating it would leave only slow passes in the log and make the comparison
      // impossible.
      //
      // Reading it: `phases` is ordered most-expensive-first, and they are NESTED
      // spans rather than a partition — see `PassTimingSummary.phases`.
      // `candidates.p99Ms` next to `candidates.p50Ms` is the first thing to check:
      // production pass duration varied 15.7x on a workload that varied 9%, so the
      // open question is whether every candidate is uniformly slower or a thin tail
      // dominates, and those two numbers separate those cases. `slowest` then names
      // the tail's issue ids. Check `completed` before comparing across passes.
      //
      // `completed` is the boolean; `candidatesScanned - candidates.count` is the
      // sharper form of the same signal. Every candidate enters a `candidate()`
      // span unconditionally and that span pushes its duration from a `finally`,
      // so a candidate that THROWS is still counted — on a pass that ran the loop
      // to the end the two are necessarily EQUAL. A non-zero difference is
      // therefore an exact count of candidates the pass never reached, not an
      // accounting discrepancy to go chasing. Note the one case where they differ
      // without truncation: `candidatesScanned` is `null` when the pass died in
      // `candidateQuery`, before it had a population at all.
      //
      // Wrapped in its own try/catch because a `finally` that throws during unwind
      // REPLACES the pass's real error. Diagnostics must never mask the fault they
      // exist to explain. The catch is deliberately BARE: the summary is plain numbers
      // and strings, so the realistic failure here is a transport/write error, which
      // would affect a `logger.warn` in this catch identically — and that second throw
      // would unwind out of the `finally` and mask the pass's error, which is the exact
      // thing this guard exists to prevent. Swallowing is the only branch that actually
      // delivers the stated guarantee.
      try {
        logger.info(
          {
            recoveryChainId: opts?.recoveryChainId,
            ...passTimer.summary(),
            candidatesScanned: scanned.candidates,
            // Distinguishes a complete pass from a truncated one. Without it a
            // partial total reads exactly like a whole one, and every phase total
            // beside it would be silently understated.
            completed,
            stoppedForShutdown: scanned.stoppedForShutdown ?? false,
          },
          "stranded assigned issue sweep phase timing",
        );
      } catch {
        // Intentionally empty — see above.
      }
    }
  }

  async function runStrandedAssignedIssueSweep(
    opts: { issueCreatedAtGte?: Date | null; shouldStop?: () => boolean } | undefined,
    passTimer: PassTimer,
    scanned: { candidates: number | null; stoppedForShutdown?: boolean },
  ) {
    const dependencyWaitEscalationSuppressedAtSweepStart = dependencyWaitEscalationSuppressedTotal;
    const dependencyWaitEscalationSuppressedDependencyReadyAtSweepStart =
      dependencyWaitEscalationSuppressedDependencyReadyTotal;
    const dependencyWaitEscalationSuppressedUnclassifiedAtSweepStart =
      dependencyWaitEscalationSuppressedUnclassifiedTotal;
    const orderedCandidates = await passTimer.time("candidateQuery", () => db
      .select()
      .from(issues)
      .where(
        and(
          isNull(issues.assigneeUserId),
          inArray(issues.status, STRANDED_ASSIGNED_ISSUE_STATUSES),
          or(
            sql`${issues.assigneeAgentId} is not null`,
            eq(issues.status, "in_review"),
          ),
          sql`not exists (
            select 1
            from ${heartbeatRuns} live_execution_run
            where live_execution_run.id = ${issues.executionRunId}
              and live_execution_run.status in ('queued', 'running', 'scheduled_retry')
          )`,
          opts?.issueCreatedAtGte ? gte(issues.createdAt, opts.issueCreatedAtGte) : undefined,
        ),
      )
      .orderBy(asc(issues.companyId), asc(issues.assigneeAgentId), asc(issues.createdAt), asc(issues.id)));
    // PEN-4871: drop rows carrying a LIVE deliberate park before anything else looks at
    // them. A park is a structured, attributed claim by a named actor that this row is
    // not being worked until a stated deadline — which is an answer to BOTH limbs of what
    // this sweep does to a candidate, so the exclusion is blanket rather than
    // dispatch-only: re-driving the owner contradicts the claim, and escalating past them
    // for "no progress" penalises a decision the platform asked them to make.
    //
    // Filtered HERE, in TypeScript, rather than as a `parked_until` term in the candidate
    // query above. Three reasons, in order of how much they would cost to get wrong:
    //
    //  1. The decision stays in one place. `isDeliberateParkActive` is the single owner of
    //     the live-park reading (see its docblock); a SQL copy would be a fourth hand-
    //     written statement of a predicate this codebase has already watched drift once on
    //     this exact column (BLO-22660 / BLO-27912). `issue-park-expiry.ts` makes the same
    //     call for the same reason — its SQL "only narrows the scan", and the TS predicate
    //     decides.
    //  2. The suppressed rows stay countable. A SQL term makes them vanish from the
    //     population, and "how many rows did we decline to wake?" is the only signal that
    //     distinguishes this fix working from the sweep quietly matching nothing — which
    //     is the precise failure mode the issue's own implementation notes warn about.
    //  3. They must not consume the loop's wall-clock budget. BLO-48950 bounds the
    //     candidate loop; a parked row that reaches it spends budget that would otherwise
    //     reach a genuinely stranded candidate, so the exclusion has to land BEFORE
    //     `rotateStrandedCandidates` and the budgeted loop, not inside the loop body.
    //
    // A LAPSED park (`parkedUntil <= now`) is deliberately NOT excluded: it must keep
    // dispatching, or this fix becomes a second, silent strand. `isDeliberateParkActive`
    // is the exact negation of the release edge's lapsed arm, so the two cannot both hold
    // and cannot double-wake — and in practice the release edge's wake creates a live
    // execution run, which the candidate query's `not exists (live execution run)` term
    // then excludes. One wake at expiry, from whichever edge gets there first.
    const parkSweepNowMs = Date.now();
    const dispatchableCandidates: typeof orderedCandidates = [];
    let parkSuppressedCount = 0;
    for (const issue of orderedCandidates) {
      if (isDeliberateParkActive(issue.parkedUntil, parkSweepNowMs)) parkSuppressedCount += 1;
      else dispatchableCandidates.push(issue);
    }
    // BLO-48950: start after the candidate the previous, budget-truncated pass reached
    // last, so a run of slow passes still covers the whole set.
    const candidates = rotateStrandedCandidates(dispatchableCandidates, strandedSweepResumeAfter);
    // PEN-3636: published to the wrapper immediately, so a pass that throws later
    // still reports the population it was working against. Read only by the
    // wrapper's `finally`; nothing branches on it.
    scanned.candidates = candidates.length;

    const result = {
      assignmentDispatched: 0,
      dispatchRequeued: 0,
      continuationRequeued: 0,
      productiveContinuationObserved: 0,
      successfulContinuationObserved: 0,
      orphanBlockersAssigned: 0,
      successfulRunHandoffEscalated: 0,
      reviewWaitingParked: 0,
      reviewParticipantRequeued: 0,
      escalated: 0,
      zeroTokenStartupFailureBlocked: 0,
      zeroTokenSessionResetRetried: 0,
      waitingOnReviewResolved: 0,
      dependencyWaitSkipped: 0,
      // BLO-27463: dependency-wait terminal runs whose escalation was refused at the
      // transactional gate. Counted separately from `dependencyWaitSkipped` (the sweep
      // preflight) because a non-zero value here means the issue reported
      // `issue_dependencies_blocked` with its blockers already resolved — a real defect
      // that must stay observable without being escalated up the org chain.
      dependencyWaitEscalationSuppressed: 0,
      // BLO-32668: the classification the removed per-issue INFO line used to carry,
      // as a partition of `dependencyWaitEscalationSuppressed`. These three always sum
      // to it. Exposed on the result rather than only logged: the defect signal this
      // gate exists to provide is `...DependencyReady` being non-zero, and a signal
      // that can only be recovered by scraping log lines is one no test can assert and
      // no metric can read.
      //
      // Reported `issue_dependencies_blocked` with its blockers already resolved — the
      // BLO-27463 defect shape, and the only one of the three worth acting on.
      dependencyWaitEscalationSuppressedDependencyReady: 0,
      // Still genuinely blocked when the caller read readiness: expected, not a defect.
      //
      // Read this bucket as "still-blocked waits that reached the gate", NOT as "all
      // still-blocked waits". Only the `todo` lane can feed it: the `in_progress` lane
      // `continue`s into `dependencyWaitSkipped` whenever `!isDependencyReady`, so a
      // still-blocked `in_progress` row is accounted there and never reaches the gate.
      // A `stillBlockedSuppressed: 0` in the aggregate line is consistent with many
      // still-blocked waits in the same pass.
      dependencyWaitEscalationSuppressedStillBlocked: 0,
      // The caller held no readiness for this issue, so the gate refused without
      // classifying. Kept distinct from both arms above so an absent classification can
      // never be miscounted as a resolved-blocker defect.
      //
      // The partition is best-effort by design, and this is the arm that shows it. The
      // recovery-action call sites pass `recoveryOwnerAgentId: action.ownerAgentId ??
      // null`; when that resolves to a real owner the gate does not fire at all, but
      // when it resolves to `null` the gate fires with no readiness threaded and the
      // suppression lands here rather than in a labelled arm. The two lanes carrying
      // the 515-row bulk are wired, which is what the BLO-27463 signal needs; a
      // non-zero value here means some other lane reached the gate, and is a prompt to
      // thread readiness through it rather than a defect in itself.
      dependencyWaitEscalationSuppressedUnclassified: 0,
      providerQuotaMonitored: 0,
      recentProgressExempted: 0,
      // BLO-28931: per-issue reconcile failures caught at the loop boundary below.
      // Distinct from `skipped` (a deliberate no-op) -- a non-zero value here names a
      // sweep that would previously have aborted at that issue and silently dropped
      // every candidate ordered after it.
      reconcileErrors: 0,
      // PEN-4871: candidates dropped before the loop because a deliberate park is live on
      // them. NOT folded into `skipped`: `skipped` counts rows the loop looked at and
      // declined, and these never enter the loop at all — so adding them there would
      // overstate the loop's population and understate this fix to invisibility. A
      // non-zero value here is the sweep working; a permanent zero on a fleet that parks
      // rows is the signal that it has stopped.
      parkSuppressed: 0,
      // BLO-48950: true when the candidate loop stopped at `STRANDED_SWEEP_BUDGET_MS`;
      // `candidatesReached` is then less than `candidatesScanned`.
      budgetExhausted: false,
      candidatesReached: 0,
      skipped: 0,
      // PEN-3636 — the pass's own cost, which the funnel never reported.
      //
      // This sweep is 85% of the recovery chain (29 m 21 s of a 34 m 31 s chain, measured
      // 2026-09-29), and until now NOTHING it emitted said how much work it took on. Every
      // other field here counts an OUTCOME; none counts an INPUT, so cost-per-candidate —
      // the central quantity of PEN-3636 — was not derivable from a pass at all. The one
      // place `candidates.length` surfaced was inside the dependency-wait log below, which
      // fires only when `dependencyWaitEscalationSuppressed > 0`; a pass that purely skipped
      // reported nothing. Worse, the funnel itself is logged by `index.ts` only when one of
      // seven action counters is non-zero, so a slow pass that changed no state was silent
      // end to end.
      //
      // ⚠️ Do not reconstruct this from `skipped`. `skipped` is one counter incremented at
      // 39 distinct sites, and its arms overlap other fields — a suppressed dependency-wait
      // escalation returns null from `escalateStrandedAssignedIssue` and every call site
      // books that null as `skipped`, so `skipped + dependencyWaitEscalationSuppressed`
      // double-counts. An earlier revision of PEN-3636's own notes made exactly that error.
      candidatesScanned: 0,
      // Candidates that reached the agent-evaluation site, i.e. survived every guard ahead
      // of it. Named separately from `skipped` because it sizes the next per-candidate cost
      // on this path: that site takes TWO round-trips (`getAgent`, then
      // `evaluateAgentInvokabilityFromDb`, which re-reads the whole company agent roster
      // with no id filter). Whether batching those is worth anything depends entirely on
      // this number, and it was previously unobservable — `skipped` lumps the four guards
      // ahead of it together with 35 later exits, so the deep-path population could not be
      // separated from the shallow one.
      agentInvokabilityEvaluated: 0,
      // Company-scoped pause-hold reads taken vs answered from the per-pass memo (PEN-3636,
      // #2194). `pauseHoldPrefilterMemoHits` is precisely the number of round-trips that
      // optimisation removed, which turns its saving from a projection into a reading.
      pauseHoldPrefilterLiveReads: 0,
      pauseHoldPrefilterMemoHits: 0,
      // PEN-3636 increment 2: the company-scoped reads the pause-hold GATE skipped because
      // the prefilter handed it the rows. Separate from the pair above because it counts a
      // different query at a different call site — see `ActivePauseHoldPrefilterStats`.
      // Without it the increment is unobservable: the two counters above are unchanged by
      // it, so a post-merge reading of them alone would say nothing happened.
      pauseHoldGateReadsAvoided: 0,
      // Company-scoped agent-roster reads taken vs answered from the per-pass memo
      // (PEN-3636). Counts the SECOND of the two round-trips `agentInvokabilityEvaluated`
      // sizes; the first (`getAgent`, keyed by agent id) is not memoised and still runs
      // per candidate. Same reason as the pair above: without this the saving is a
      // projection rather than a reading.
      agentRosterMemoLiveReads: 0,
      agentRosterMemoHits: 0,
      // Issue-scoped attendance windows loaded vs lookups answered from one (PEN-3636).
      //
      // ⚠️ NOT in the same unit as the four fields above, and the adjacency invites
      // reading them the same way. There, one memo hit is one round-trip removed. Here
      // the unit is a *lookup*, and each candidate makes two of them (execution path,
      // then wake interaction) against a single window. The honest reading is at the
      // window level: master issued 3 queries per candidate in 2 serialized steps, so
      // the round-trips this pass avoided is
      // `3 * (candidatesScanned - attendancePrefetchLiveReads)`.
      // `attendancePrefetchHits` is best read as a health signal — it should sit near
      // `2 * candidatesScanned` on a healthy database, and collapse toward
      // `candidatesScanned` as windows start expiring on arrival.
      //
      // `attendancePrefetchWindowExpiries` separates a window replaced because the loop
      // walked off its end (intended) from one replaced because its TTL bound (a slow
      // database). A pass where the second approaches `attendancePrefetchLiveReads` is
      // reporting latency, not a mis-sized window — and is also the pass on which the
      // staleness this optimisation trades for is SMALLEST.
      attendancePrefetchLiveReads: 0,
      attendancePrefetchHits: 0,
      attendancePrefetchWindowExpiries: 0,
      // The only counter that answers whether `windowSize` is sized right:
      // `attendancePrefetchIdsLoaded / attendancePrefetchLiveReads` is the mean window
      // actually requested, and comparing it to `candidatesScanned` shows how much of
      // each window the loop went on to use. A window that is mostly unused is rows
      // fetched for candidates the pass never reached; one that is always full means the
      // bound, not the company boundary, is what ended it.
      attendancePrefetchIdsLoaded: 0,
      issueIds: [] as string[],
    };
    // Resolved once for the whole pass, not once per candidate. See
    // `hasActiveMonitorPath` for why: `loadConfig()` shells out to `tailscale` on the
    // default config, so a per-issue read turns this sweep into ~one subprocess per
    // candidate. One read per tick still lets an operator retune the grace without a
    // restart -- the next tick sees the new value -- while making the cost O(1) in the
    // candidate count.
    //
    // PEN-2791 added a second grace to this pass, PEN-3352 a third. All come off ONE
    // `loadConfig()` -- adding a `loadConfig().openPullRequestAttendanceGraceMs` beside
    // the existing line would have doubled exactly the per-tick subprocess cost the
    // single read exists to remove.
    const recoverySweepConfig = loadConfig();
    const lapsedMonitorGraceMs = recoverySweepConfig.lapsedMonitorGraceMs;
    const openPullRequestAttendanceGraceMs = recoverySweepConfig.openPullRequestAttendanceGraceMs;
    const pendingBoardApprovalAttendanceGraceMs =
      recoverySweepConfig.pendingBoardApprovalAttendanceGraceMs;
    // PEN-3636: same shape as `recoverySweepConfig` above — a read whose answer is
    // constant across candidates, hoisted so its cost is O(companies) rather than
    // O(candidates). The pause-hold guard below runs once per candidate and its first
    // query is scoped to the *company*, so a pass that skipped 2,234 candidates issued at
    // least that many reads that are byte-identical within each company. At the measured
    // ~110 ms per round-trip (queueing, not execution — Done-when #2) that is minutes of a
    // single pass spent re-asking one question. Constructed per pass, never module-level,
    // and bounded by its own TTL so a long pass cannot widen the staleness window; see
    // `createActivePauseHoldPrefilter` for the freshness trade this makes. How much it
    // actually removes is no longer projected: `pauseHoldPrefilterMemoHits` counts it.
    // Bound to the pool handle this sweep reads on, which is what keeps a memo entry from
    // crossing into a transactional caller — see `createActivePauseHoldPrefilter`.
    const activePauseHoldPrefilter = createActivePauseHoldPrefilter(treeControlSvc, db, {
      now: deps.perPassMemoClockForTest,
    });
    // The sibling optimisation, on the OTHER per-candidate round-trip. The agent-evaluation
    // site below takes two reads per candidate; this collapses the one keyed by *company*
    // (the roster behind `evaluateAgentInvokabilityFromDb`, which has no id filter) and
    // leaves the per-agent `getAgent` read live. Bound to the same pool handle, for the
    // same reason. See `createAgentRosterMemo` for the freshness trade — it is narrower
    // than the prefilter's, because the subject agent's own row is never memoised.
    const agentRosterMemo = createAgentRosterMemo(db, { now: deps.perPassMemoClockForTest });
    // The third sibling, and the only one keyed by ISSUE rather than by company — so it
    // is a forward window over the candidate list rather than a memo. It stands in for
    // the two attendance reads at the top of every candidate — 3 queries in 2 serialized
    // steps — which the 2026-10-10 phase timing put at 31.9% of a pass together with
    // `prologue.getLatestIssueRun`. See `stranded-attendance-prefetch.ts` for the
    // freshness trade and for why a whole-pass pre-pass was rejected.
    const attendancePrefetch = createStrandedAttendancePrefetch(
      readStrandedAttendanceWindow,
      candidates,
      { now: deps.perPassMemoClockForTest },
    );
    const reconcileStrandedCandidate = async (issue: (typeof candidates)[number]) => {
      const executionState = issue.status === "in_review"
        ? parseIssueExecutionState(issue.executionState)
        : null;
      const pendingExecutionState = executionState?.status === "pending" ? executionState : null;
      const currentParticipant = pendingExecutionState
        ? pendingExecutionState.currentParticipant
        : null;
      const participantAgentId = currentParticipant?.type === "agent" ? currentParticipant.agentId : null;
      const agentId = issue.status === "in_review" && participantAgentId
        ? participantAgentId
        : issue.assigneeAgentId;
      if (!agentId) {
        result.skipped += 1;
        return;
      }

      // PEN-3636: served from the windowed prefetch, so this phase now measures a map
      // lookup on most candidates and one bulk load on the rest. ⚠️ Its mean is
      // therefore NOT comparable to the pre-change mean — the population behind the
      // phase changed, exactly as `prologue.getLatestIssueRun`'s sample count did when
      // #2194 inserted an early return above it. Read `attendancePrefetchLiveReads`
      // against `candidatesScanned` for what the batching actually bought.
      if (await passTimer.time("prologue.hasActiveExecutionPath", () => attendancePrefetch.hasActiveExecutionPath(
        issue.companyId,
        issue.id,
        issue.status === "in_review" ? agentId : null,
      ))) {
        result.skipped += 1;
        return;
      }

      // Shares the window the check above loaded, so on a candidate that reached here
      // this is a map lookup rather than a round-trip — except when the TTL lapses
      // between the two lookups, which reloads. That exception is the point: it is what
      // keeps the freshness bound a wall-clock one rather than a per-candidate one.
      if (await passTimer.time(
        "prologue.hasPendingWakeInteraction",
        () => attendancePrefetch.hasPendingWakeInteraction(issue.companyId, issue.id),
      )) {
        result.skipped += 1;
        return;
      }

      // Merge note (PEN-3636): #2128 landed this guard wrapped in a phase timer with the
      // 4-arg signature; this PR REPLACES the call with the 6-arg prefiltered form. Both
      // changes land on the same statement, so the resolution is replace-then-re-wrap, NOT
      // "take both" — keeping both calls would run the pause-hold guard twice per candidate
      // and cancel this PR's entire saving, while `prologue.pauseHoldGuard` went on
      // reporting a timing that confirmed a fix that had not landed. Nothing catches that
      // automatically: it typechecks, and the `pauseHoldPrefilterLiveReads === 1` assertion
      // still passes because the duplicate would be the un-prefiltered 4-arg form.
      if (await passTimer.time(
        "prologue.pauseHoldGuard",
        () => isAutomaticRecoverySuppressedByPauseHold(
          db,
          issue.companyId,
          issue.id,
          treeControlSvc,
          db,
          activePauseHoldPrefilter,
        ),
      )) {
        result.skipped += 1;
        return;
      }

      const newestIssueRun = await passTimer.time(
        "prologue.getLatestIssueRun",
        () => getLatestIssueRun(issue.companyId, issue.id),
      );
      // Memoised per candidate: the dependency-blocked arm below and the
      // review-participant block can both need readiness for the same issue on
      // the fall-through path this sweep now has (BLO-29604).
      let dependencyReadiness: IssueDependencyReadiness | null = null;
      // `issue_terminal_status` means this queued dispatch was correctly
      // cancelled while the issue was terminal. The candidate query above has
      // already established that the issue is non-terminal now, so this is
      // stale lifecycle evidence rather than a failure to escalate or a reason
      // to keep skipping the issue forever. Clear it before classification,
      // but retain the flag so an `in_progress` issue reaches the normal
      // continuation re-dispatch below instead of the generic no-run skip.
      let latestRun: LatestIssueRun = newestIssueRun;
      const reopenedAfterTerminalDispatchRace = isTerminalDispatchRaceRun(latestRun);
      if (reopenedAfterTerminalDispatchRace) latestRun = null;
      // BLO-18860: never judge an issue on a checkout-adoption cancellation.
      // The adopting run is by construction the assignee's own run, so this
      // issue has continuity, not a lost execution path — but the
      // `hasActiveExecutionPath` check above cannot see that run (it matches on
      // `contextSnapshot ->> 'issueId'`, and the adopting run is scoped to
      // whichever issue its own dispatch was for). Left unhandled, the handover
      // marker is the newest run row for this issue, reads as
      // terminal-unsuccessful, and escalates the issue away from the agent that
      // had just written to it.
      let adoptionHandover: AdoptionHandoverNeutralRecovery | null = null;
      if (isCheckoutAdoptionCancelledRun(newestIssueRun)) {
        adoptionHandover = await timePassPhase(
          "candidate.resolveCheckoutAdoptionHandover",
          () => resolveCheckoutAdoptionHandover(issue, newestIssueRun),
        );
        // Continuity (a live same-assignee adopter holds the lock) or the issue
        // vanished mid-sweep. Either way there is nothing to recover.
        if (!adoptionHandover) {
          result.skipped += 1;
          return;
        }
      }
      // BLO-19160 finding 1: on the handover path this issue is judged with NO
      // run evidence. The handover marker itself is bookkeeping about the run
      // that lost the checkout, and the adopter — once terminal — is by
      // construction scoped to a *different* issue, so its error code,
      // workspace result, quota state, liveness and retry budget all describe
      // that other issue's work. Substituting the adopter as `latestRun` (as
      // this branch used to) let a foreign nonretryable outcome block,
      // reassign, or suppress recovery on an issue for which the condition was
      // never true. Carrying no evidence instead lands the issue on the neutral
      // continuation recovery at the end of the loop: it is known to need a
      // live execution path, and nothing more than that is known.
      //
      // Annotated (rather than inferred) because `isCheckoutAdoptionCancelledRun`
      // is a type predicate: without the annotation TS narrows its *negative*
      // branch to `null` too, and reads every run check below as unreachable.
      if (adoptionHandover) latestRun = null;
      // The marker stays the newest run scoped to this issue forever, so the
      // no-run/no-lock guard below must not read the resulting absence of
      // evidence as "nothing to recover from" and skip the issue on this sweep
      // and every sweep after it.
      const adoptionHandoverNeedsNeutralRecovery = Boolean(adoptionHandover);
      // Provenance for that neutral recovery. The handover marker is the newest
      // run genuinely scoped to THIS issue, which makes it the honest retry
      // parent — unlike the lock columns, which on this path may name a run
      // dispatched for someone else's issue.
      const adoptionHandoverMarkerRunId = adoptionHandover?.markerRunId ?? null;
      // Lock/owner values re-read at the instant the handover was observed.
      // Non-null only on the handover path; every recovery mutation below CASes
      // against it so a lost race takes no side effect.
      const adoptionHandoverLockGuard = adoptionHandover?.lockOwnerState ?? null;
      // BLO-48133: what every BLO-8050 gate does instead of a bare skip. The gate holds
      // back escalation on pre-unblock evidence, but a bare skip never creates the newer
      // run that would release it: the unblock PATCH only wakes on `blocked` -> `todo`, so
      // an unblock to `in_progress`/`in_review` (or an agent's own self-unblock) left the
      // row with no run, no wake and no escalation, forever. Queue one wake instead. Its
      // run postdates the unblock, so the gate stops matching and that run's own outcome
      // -- not the pre-unblock one -- decides any later escalation. Self-limiting for the
      // same reason: once that run exists the gate cannot match again for this unblock.
      // The queued-wake check only stops it stacking on a wake already pending (e.g. the
      // route's own `blocked` -> `todo` wake, not yet claimed).
      const requeueAfterStaleUnblock = async (staleRun: LatestIssueRun) => {
        if (await hasQueuedIssueWake(issue.companyId, issue.id, agentId) ||
          await isInvocationBudgetBlocked(issue, agentId)) {
          result.skipped += 1;
          return;
        }
        const reviewStageId = issue.status === "in_review" ? pendingExecutionState?.currentStageId ?? null : null;
        const reason = reviewStageId ? EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON : "issue_continuation_needed";
        const queued = await enqueueStrandedIssueRecovery({
          expectedLockOwnerState: adoptionHandoverLockGuard,
          issueId: issue.id,
          agentId,
          reason,
          retryReason: reason,
          source: "issue.stale_unblock_recovery",
          retryOfRunId: staleRun?.id ?? null,
          extraContext: reviewStageId
            ? {
              currentStageId: reviewStageId,
              currentStageType: pendingExecutionState?.currentStageType ?? null,
              reviewRecoveryInstruction:
                "This issue was unblocked while its execution-review stage was still pending. Submit the review decision now, or mark the issue blocked with the exact unblock action.",
            }
            : undefined,
        });
        if (queued) {
          if (reviewStageId) result.reviewParticipantRequeued += 1;
          else result.continuationRequeued += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
      };
      // Counted BEFORE the reads, for the same reason the prefilter counts on entry: this
      // sizes the population that reaches the two round-trips below, and a candidate whose
      // `getAgent` throws still paid for one.
      result.agentInvokabilityEvaluated += 1;
      const agent = await passTimer.time("prologue.getAgent", () => getAgent(agentId));
      // Timed apart from `getAgent` on purpose: this one is not a primary-key read.
      // `evaluateAgentInvokabilityFromDb` selects EVERY agent row in the company to
      // evaluate the org chain, and its result depends only on `agent.companyId` —
      // which is constant across a company's whole candidate block, since candidates
      // are ordered by `companyId`. If this phase is a large share of the pass, the
      // fix is a per-pass memo, not an index.
      const agentInvokable = agent && agent.companyId === issue.companyId
        ? await passTimer.time(
          "prologue.isAgentInvokable",
          () => isAgentInvokable(agent, db, agentRosterMemo),
        )
        : false;
      const dependencyBlockedStrand = latestRun?.errorCode === DEPENDENCY_BLOCKED_ERROR_CODE &&
        (issue.status === "in_review" || !agentInvokable);
      if (dependencyBlockedStrand) {
        dependencyReadiness ??= await passTimer.time(
          "prologue.getDependencyReadiness",
          () => issuesSvc.getDependencyReadiness(issue.id),
        );
      }
      // BLO-29604: this arm's contract is "keep the owner and let the dependency
      // machinery do the routing", and BOTH of its outputs need a blocker row to
      // exist — `blocked` is only honest while one is unresolved, and the wake
      // below is keyed on `resolvedBlockerIssueId`. With no blocker rows at all
      // it is provably a no-op that still `continue`s, which is how a
      // review-stage strand ended up with no recovery action, no
      // blockers-resolved wake, and no scheduler dispatch (an `in_review` issue
      // with a pending stage is never re-dispatched). That zero-blocker shape is
      // the common one, not the edge case: `issue_dependencies_blocked` is also
      // the code provider rate-limit/quota parks are finalized under, so it
      // arrives on runs that never had a dependency at all.
      //
      // Consume the issue here only when there is something to consume it for;
      // otherwise fall through and let the review-participant block below own
      // it. For the `!agentInvokable` assignee lane that fall-through is
      // behaviour-preserving by construction — the very next guard skips a
      // non-`in_review` issue whose agent is not invokable — minus the phantom
      // `issueIds` push a no-op used to record.
      if (
        dependencyBlockedStrand && dependencyReadiness &&
        (dependencyReadiness.unresolvedBlockerCount > 0 ||
          (dependencyReadiness.blockerIssueIds.length > 0 && issue.assigneeAgentId !== null))
      ) {
        const readiness = dependencyReadiness;
        const resolvedBlockerIssueId = readiness.blockerIssueIds[0] ?? null;
        // A dependency-ready issue has no blocker wake backstop unless this
        // reconciliation persists one. Do not manufacture a blocked state for
        // that case: the blocked-only reconciler would immediately flip it to
        // todo and this sweep could put it back into blocked on every pass.
        let nextStatus: "blocked" | "todo" | null = readiness.unresolvedBlockerCount > 0
          ? "blocked"
          : null;
        if (readiness.unresolvedBlockerCount === 0 && resolvedBlockerIssueId && issue.assigneeAgentId) {
          // `enqueueWakeup` signals "woke nobody" two different ways, and only one of
          // them is a null return. The benign deferrals (wake-on-demand disabled,
          // cooldown, concurrency gating) return null, but a wholly non-invokable
          // assignee — paused, terminated, invalid org chain — or an exhausted budget
          // THROWS a 409 instead (`heartbeat.ts` invokability and budget guards).
          //
          // That throw is the *expected* shape here, not an anomaly: one of the two
          // ways to reach this branch at all is `!agentInvokable`. Letting it escape
          // would abort the entire sweep mid-loop, so a single paused assignee would
          // strand every issue queued behind it. Treat it exactly like a declined wake:
          // leave `nextStatus` null so the issue keeps the status it already has, and
          // let the blockers-resolved sweep pick it up once the assignee is invokable.
          try {
            const wake = await deps.enqueueWakeup(issue.assigneeAgentId, {
              source: "automation",
              triggerDetail: "system",
              reason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
              payload: {
                issueId: issue.id,
                resolvedBlockerIssueId,
                blockerIssueIds: readiness.blockerIssueIds,
                backstop: "stranded_recovery_reconciliation",
              },
              idempotencyKey: buildIssueBlockersResolvedWakeIdempotencyKey({
                dependentIssueId: issue.id,
                resolvedBlockerIssueId,
              }),
              requestedByActorType: "system",
              requestedByActorId: "stranded_recovery_reconciliation",
              contextSnapshot: {
                issueId: issue.id,
                taskId: issue.id,
                wakeReason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
                source: "recovery.reconcile_stranded_assigned_issue",
                resolvedBlockerIssueId,
                blockerIssueIds: readiness.blockerIssueIds,
              },
            });
            if (wake) nextStatus = "todo";
          } catch (err) {
            logger.warn(
              { err, issueId: issue.id, agentId: issue.assigneeAgentId, resolvedBlockerIssueId },
              "failed to enqueue dependency wake during stranded recovery reconciliation; leaving issue status unchanged",
            );
          }
        }
        const updated = nextStatus === null || issue.status === nextStatus
          ? issue
          : await issuesSvc.update(issue.id, { status: nextStatus });
        if (updated) result.issueIds.push(issue.id);
        result.skipped += 1;
        return;
      }
      if (issue.status !== "in_review" && !agentInvokable) {
        result.skipped += 1;
        return;
      }
      // BLO-27463: a deliberate external-wait yield is admitted here on the same terms
      // as a succeeded run. Both are the assignee leaving the issue attended rather
      // than broken, and neither is positive evidence that anything failed — which is
      // the line `hasPersistedDurableWaitPath`'s docstring draws for consulting it.
      //
      // The predicate is still required to hold: if the monitor the yield armed has
      // since lapsed (and no PR/blocker path replaces it), there really is no wake left
      // and the strand arms below stay reachable. So this suppresses the misclassified
      // population without creating a class of row that can never be recovered.
      if (
        (latestRun?.status === "succeeded" || isExternalWaitYieldRun(latestRun)) &&
        await hasPersistedDurableWaitPath(issue, {
          monitor: lapsedMonitorGraceMs,
          openPullRequest: openPullRequestAttendanceGraceMs,
          pendingBoardApproval: pendingBoardApprovalAttendanceGraceMs,
        })
      ) {
        result.skipped += 1;
        return;
      }
      // BLO-32679: a run that never reached a model call interrupted no turn, so it is
      // not evidence about attendance — only about the runtime. The gate above rests on
      // a real asymmetry and is kept: a run that executed and then died leaves unknown
      // intent, and if the interrupted work was precisely what would have moved the PR,
      // the webhook wake never arrives and the exemption converts a recoverable fault
      // into a silent stall. A run that never started has no such in-flight work — the
      // agent's last real state is whatever the previous run left, and if that was
      // "parked with a fresh open PR", it still holds.
      //
      // Only the two POSITIVE-EVIDENCE disjuncts are admitted here, NOT the whole of
      // `hasPersistedDurableWaitPath`: a lapsed monitor or a blocker edge is a claim the
      // sweep makes from absence, whereas a webhook-written open PR and a pending board
      // approval are both rows some external actor wrote, each bounded by its own
      // freshness grace. Widening further would reintroduce the unbounded belief this
      // scoping exists to prevent.
      //
      // PEN-3352 joined the approval disjunct to the PR one here rather than leaving it
      // on the succeeded-only gate above. The two gates answer one question and PEN-3198
      // forbids them answering it differently; on the criterion this comment already
      // states, a pending card qualifies for the same reason a PR does. The argument
      // transfers verbatim: a run that never started cannot have decided a board card, so
      // if the agent's last real state was "parked on a fresh pending approval", that
      // still holds. Leaving it out would have made an infra-failed run seize exactly the
      // rows the succeeded arm protects — a divergence created by which gate the row
      // happened to enter, not by anything true about it.
      //
      // Keyed on `isInfraFailureRun`, not on error code. Measured 2026-09-16 over the 71
      // live `stranded_assigned_issue` actions on company `aaced805`: 70 never executed,
      // and the single exception is exactly the row an error-code test would have gotten
      // wrong — `adapter_failed` (in `ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES`) that had
      // burned 6,531 input + 3,983 output tokens before dying. That is an interrupted
      // turn wearing an infra error code, and it stays seizable.
      if (
        latestRun && isInfraFailureRun(latestRun) &&
        (await hasOpenPullRequestWakePath(issue, openPullRequestAttendanceGraceMs) ||
          await hasPendingBoardApprovalWakePath(issue, pendingBoardApprovalAttendanceGraceMs))
      ) {
        result.skipped += 1;
        return;
      }
      if (isQuotaExhaustedTerminalRun(latestRun)) {
        result.skipped += 1;
        return;
      }
      const recoveryNow = new Date();
      const participantLatestRunForRecovery = issue.status === "in_review" && participantAgentId &&
          pendingExecutionState?.currentStageId
        ? await getLatestIssueRunForAgentStage(
            issue.companyId,
            issue.id,
            participantAgentId,
            pendingExecutionState.currentStageId,
          )
        : null;
      const providerQuotaMonitorRun = issue.status === "in_review"
        ? participantLatestRunForRecovery
        : latestRun;
      if (hasPendingProviderQuotaRecoveryMonitor(issue, providerQuotaMonitorRun, recoveryNow)) {
        result.skipped += 1;
        return;
      }
      if (isStrandedIssueRecoveryIssue(issue) && isUnsuccessfulTerminalIssueRun(latestRun)) {
        // BLO-7521 (2026-05-25) / BLO-8050 (2026-05-28): if the operator just
        // manually unblocked this recovery-origin issue, give the agent a
        // fresh run window before re-escalating. See
        // `latestRunPredatesLatestUnblock` for the full rationale.
        if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
          await requeueAfterStaleUnblock(latestRun);
          return;
        }
        // BLO-53492: the in-place escalation attaches no blocker edge and no
        // recovery action (nested recovery issues are suppressed), so the
        // BLO-21523 stranded-blocked reconciler flips the row back to `todo` --
        // and it logs `issue.stranded_blocked_reconciled`, which the unblock gate
        // above does not read. Without this check the next sweep re-blocks off the
        // SAME failed run, forever (measured: >=13 cycles/day per row). One
        // escalation per failed run; a deliberate skip, not a requeue: requeueing
        // would trade a free loop for one that burns a run per cycle. The row
        // stays a visible, assigned `todo`.
        if (latestRun && await hasInPlaceRecoveryEscalationForRun(issue.companyId, issue.id, latestRun.id)) {
          result.skipped += 1;
          return;
        }
        const updated = await escalateStrandedRecoveryIssueInPlace({
          expectedLockOwnerState: adoptionHandoverLockGuard,
          issue,
          previousStatus: issue.status as StrandedPreviousStatus,
          latestRun,
        });
        if (updated) {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }

      const adapterFailureClassification = issue.status !== "in_review" && latestRun && isUnsuccessfulTerminalIssueRun(latestRun)
        ? classifyAdapterFailureForRecovery(latestRun, recoveryNow)
        : null;
      if (latestRun && adapterFailureClassification) {
        const targetAgentId = getAdapterFailureRecoveryTargetAgentId(issue);
        if (!targetAgentId || latestRun.agentId !== targetAgentId) {
          result.skipped += 1;
          return;
        }

        if (adapterFailureClassification.kind === "provider_quota") {
          const monitored = await scheduleProviderQuotaRecoveryMonitor({
            issue,
            latestRun,
            classification: adapterFailureClassification,
          });
          if (monitored) {
            latestRun = await persistAdapterFailureRecoveryClassification(latestRun, adapterFailureClassification);
            result.providerQuotaMonitored += 1;
            result.issueIds.push(issue.id);
            return;
          }
          result.skipped += 1;
          return;
        } else {
          // BLO-32819 audit: GATED (was defective). The classification is a pure function of
          // `latestRun` (`now` only feeds the provider_quota retryAt, which never reaches this
          // arm), so after an operator unblock the same terminal run is still newest and this
          // arm would re-flip the issue on evidence already known when they chose to unblock.
          if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
            // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
            await requeueAfterStaleUnblock(latestRun);
            return;
          }
          const isGitTransport = adapterFailureClassification.kind === "workspace_git_transport";
          const updated = await escalateStrandedAssignedIssue({
            expectedLockOwnerState: adoptionHandoverLockGuard,
            issue,
            previousStatus: issue.status as StrandedPreviousStatus,
            latestRun,
            recoveryCause: isGitTransport ? "workspace_validation_failed" : "configuration_incomplete",
            comment: isGitTransport
              // BLO-31351: named as a transport fault, not as corruption. The
              // "possible repository corruption on the remote side" wording git
              // emits here is false, and taking it at face value sends the reader
              // to re-clone a healthy repository while the real cause -- most often
              // a partial-clone source missing objects it cannot pack -- survives.
              ? "Paperclip classified the latest failure as a git transport fault during workspace setup " +
                `(\`${adapterFailureClassification.detail}\`), before the agent ran anything. Moving the issue ` +
                "to `blocked` for workspace repair rather than retrying: the same agent against the same " +
                "source cannot produce a different result, so further attempts are guaranteed-identical " +
                "failures. If git reported \"possible repository corruption on the remote side\", that is " +
                "misleading -- check whether the clone source is a partial clone missing objects " +
                "(`git config --get remote.origin.partialclonefilter`) before treating anything as damaged."
              : "Paperclip classified the latest adapter failure as `configuration_incomplete`. " +
                "Moving the issue to `blocked` with the configuration fix recorded instead of creating a recovery takeover.",
          });
          if (updated) {
            latestRun = await persistAdapterFailureRecoveryClassification(latestRun, adapterFailureClassification);
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }
      }

      const acceptedContinuationInteraction = await getLatestAcceptedContinuationInteraction(issue.companyId, issue.id);
      const acceptedInteractionResolvedAt = acceptedContinuationInteraction
        ? acceptedContinuationInteraction.resolvedAt ?? acceptedContinuationInteraction.updatedAt
        : null;
      if (acceptedContinuationInteraction && acceptedInteractionResolvedAt && !pendingExecutionState) {
        const successfulRunSinceResolution = await hasSuccessfulIssueRunSince(
          issue.companyId,
          issue.id,
          acceptedInteractionResolvedAt,
          acceptedContinuationInteraction.id,
        );

        if (!successfulRunSinceResolution) {
          const latestPostResolutionRun = await getLatestIssueRunSince(
            issue.companyId,
            issue.id,
            acceptedInteractionResolvedAt,
            acceptedContinuationInteraction.id,
          );
          const postResolutionClassification = latestPostResolutionRun &&
              isUnsuccessfulTerminalIssueRun(latestPostResolutionRun)
            ? classifyContinuationFailure(latestPostResolutionRun)
            : null;
          if (postResolutionClassification?.kind === "non_retryable") {
            if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestPostResolutionRun)) {
              await requeueAfterStaleUnblock(latestPostResolutionRun);
              return;
            }
            const failureSummary = summarizeRunFailureForIssueComment(latestPostResolutionRun);
            const updated = await escalateStrandedAssignedIssue({
              issue,
              previousStatus: issue.status as StrandedPreviousStatus,
              latestRun: latestPostResolutionRun,
              comment:
                "Paperclip detected a non-retryable failure after an accepted interaction " +
                `(\`${postResolutionClassification.errorCode}\`). Skipping continuation replay and moving it to ` +
                `\`blocked\` so it is visible for intervention.${failureSummary ?? ""}`,
            });
            if (updated) {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
            return;
          }

          if (!agentInvokable) {
            result.skipped += 1;
            return;
          }

          if (await hasQueuedIssueWake(issue.companyId, issue.id, agentId)) {
            result.skipped += 1;
            return;
          }

          if (await isInvocationBudgetBlocked(issue, agentId)) {
            result.skipped += 1;
            return;
          }

          const failureCode = postResolutionClassification?.errorCode ?? null;
          const waitingOnReview = failureCode === CONTINUATION_WAITING_ON_REVIEW_ERROR_CODE;
          let { consecutive, latestFinishedAt } = await summarizeRecentContinuationRetries(
            issue.companyId,
            issue.id,
            agentId,
            failureCode,
            acceptedInteractionResolvedAt,
            acceptedContinuationInteraction.id,
          );
          // Other cancellations are control-plane decisions, not evidence that a retry would fail again.
          if (
            consecutive >= INTERACTION_CONTINUATION_REQUEUE_MAX_ATTEMPTS && latestPostResolutionRun &&
            (waitingOnReview || latestPostResolutionRun.status !== "cancelled")
          ) {
            const resolved = waitingOnReview &&
              await resolveContinuationWaitingOnReview(issue, adoptionHandoverLockGuard);
            if (resolved) {
              result.waitingOnReviewResolved += 1;
              result.issueIds.push(issue.id);
              return;
            }

            // BLO-32819 audit: GATED (was defective). `summarizeRecentContinuationRetries` is
            // scoped to the interaction resolution, NOT to the unblock, so a `consecutive` count
            // accumulated before an operator unblock survives it. The `non_retryable` sibling
            // above keys off the same run and was already gated.
            if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestPostResolutionRun)) {
              // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
              await requeueAfterStaleUnblock(latestPostResolutionRun);
              return;
            }
            // The gate only covers "nothing has run since the unblock", so the cap must also be
            // reached counting from the unblock alone; otherwise requeue on that smaller count.
            // A run already in flight at the unblock is pre-unblock, as in the gate above.
            const unblockedAt = await getLatestUnblockedAt(issue.companyId, issue.id, { includeRouteWrites: true });
            if (unblockedAt && unblockedAt > acceptedInteractionResolvedAt) {
              ({ consecutive, latestFinishedAt } = await summarizeRecentContinuationRetries(
                issue.companyId,
                issue.id,
                agentId,
                failureCode,
                acceptedInteractionResolvedAt,
                acceptedContinuationInteraction.id,
                unblockedAt,
              ));
            }
            if (consecutive >= INTERACTION_CONTINUATION_REQUEUE_MAX_ATTEMPTS) {
              const updated = await escalateStrandedAssignedIssue({
                expectedLockOwnerState: adoptionHandoverLockGuard,
                issue,
                previousStatus: issue.status as StrandedPreviousStatus,
                latestRun: latestPostResolutionRun,
                comment:
                  `Paperclip stopped requeueing accepted interaction \`${acceptedContinuationInteraction.id}\` after ` +
                  `${consecutive} consecutive continuation wakes ended with \`${failureCode ?? "no error code"}\`. ` +
                  "Moving the issue to `blocked` so the missing execution path is visible for intervention." +
                  (waitingOnReview ? "" : summarizeRunFailureForIssueComment(latestPostResolutionRun) ?? ""),
              });
              if (updated) {
                result.escalated += 1;
                result.issueIds.push(issue.id);
              } else {
                result.skipped += 1;
              }
              return;
            }
          }

          // A passing fault must not spend the whole budget in back-to-back sweeps.
          const backoffMs = postResolutionClassification && latestPostResolutionRun?.status !== "cancelled"
            ? INTERACTION_CONTINUATION_FAILURE_BASE_BACKOFF_MS
            : postResolutionClassification?.baseBackoffMs ?? 0;
          if (
            backoffMs > 0 && consecutive > 0 && latestFinishedAt &&
            Date.now() - latestFinishedAt.getTime() < backoffMs * 2 ** (consecutive - 1)
          ) {
            result.skipped += 1;
            return;
          }

          const queued = await enqueueStrandedIssueRecovery({
            expectedLockOwnerState: adoptionHandoverLockGuard,
            issueId: issue.id,
            agentId,
            reason: "issue_continuation_needed",
            retryReason: "issue_continuation_needed",
            source: "issue.interaction_continuation_recovery",
            retryOfRunId: latestPostResolutionRun?.id ?? acceptedContinuationInteraction.sourceRunId ?? latestRun?.id ?? null,
            extraContext: {
              mutation: "interaction",
              interactionId: acceptedContinuationInteraction.id,
              continuationRecoveryInteractionId: acceptedContinuationInteraction.id,
              interactionKind: acceptedContinuationInteraction.kind,
              interactionStatus: acceptedContinuationInteraction.status,
              interactionContinuationPolicy: acceptedContinuationInteraction.continuationPolicy,
              interactionResolvedAt: acceptedInteractionResolvedAt.toISOString(),
            },
          });
          if (queued) {
            result.continuationRequeued += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }
      }

      if (issue.status === "in_review") {
        if (!participantAgentId || !pendingExecutionState?.currentStageId) {
          result.skipped += 1;
          return;
        }
        const participantLatestRun = participantLatestRunForRecovery;

        if (!participantLatestRun || !isTerminalIssueRun(participantLatestRun)) {
          if (!agentInvokable) {
            // BLO-32819 audit: DELIBERATELY UNGATED. The trigger is present-tense participant
            // availability (`!agentInvokable`), not run evidence, so there is nothing stale to
            // suppress: an unblock does not make a paused or budget-blocked reviewer invokable.
            // (The gate is also inert when the run is null -- it returns false.)
            const updated = await escalateStrandedAssignedIssue({
              expectedLockOwnerState: adoptionHandoverLockGuard,
              issue,
              previousStatus: "in_review",
              latestRun: participantLatestRun,
              comment: buildExecutionReviewParticipantUnavailableComment(participantLatestRun, issue.id),
              recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
              recoveryOwnerAgentId: participantAgentId,
              expectedReviewStage: {
                stageId: pendingExecutionState.currentStageId,
                participantAgentId,
                executionRunId: issue.executionRunId,
              },
            });
            if (updated) {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
          } else {
            result.skipped += 1;
          }
          return;
        }

        const participantContinuationClassification = classifyContinuationFailure(participantLatestRun);
        // BLO-29604: `issue_dependencies_blocked` on a participant run is the
        // dispatcher declining to *start* the reviewer, not the reviewer
        // failing — `claimQueuedRun`'s dependency gate cancels any queued run
        // for the issue, participant wakes included. It sits in
        // NON_RETRYABLE_CONTINUATION_ERROR_CODES so a retry can never burn
        // attempts against a genuinely open blocker, and while one is open that
        // is right. Once readiness is satisfied the refusal has expired and the
        // reviewer is precisely who should run, so treat it as requeueable
        // instead: escalating parks a pending review stage `blocked` under a
        // manager who cannot submit the decision, which is the ownership
        // ratchet BLO-19123 exists to stop. Mirrors the assignee lane's own
        // readiness re-check (BLO-19124) further down this function.
        //
        // Bounded, not a loop: the requeue below stamps retryReason
        // `execution_review_participant_recovery`, so if that run also ends
        // terminal the `didAutomaticRecoveryFail` arm escalates on the next
        // sweep whatever error code it carries.
        const participantDependencyRefusalExpired =
          participantContinuationClassification.errorCode === DEPENDENCY_BLOCKED_ERROR_CODE &&
          (dependencyReadiness ??= await timePassPhase(
            "candidate.getDependencyReadiness",
            () => issuesSvc.getDependencyReadiness(issue.id),
          )).isDependencyReady;
        const queuedParticipantRecovery = agentInvokable
          ? await hasQueuedExecutionReviewParticipantRecoveryWake(
              issue.companyId,
              issue.id,
              participantAgentId,
              pendingExecutionState.currentStageId,
            )
          : false;
        if (
          isUnsuccessfulTerminalIssueRun(participantLatestRun) &&
          participantContinuationClassification.kind === "non_retryable" &&
          !participantDependencyRefusalExpired
        ) {
          if (queuedParticipantRecovery) {
            result.skipped += 1;
            return;
          }
          if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, participantLatestRun)) {
            await requeueAfterStaleUnblock(participantLatestRun);
            return;
          }
          const failureSummary = summarizeRunFailureForIssueComment(participantLatestRun);
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "in_review",
            latestRun: participantLatestRun,
            recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
            recoveryOwnerAgentId: participantAgentId,
            expectedReviewStage: {
              stageId: pendingExecutionState.currentStageId,
              participantAgentId,
              executionRunId: issue.executionRunId,
            },
            comment:
              "Paperclip detected a non-retryable failure on the active review participant's run " +
              `(\`${participantContinuationClassification.errorCode}\`). Skipping automatic retries and moving it to ` +
              `\`blocked\` so it is visible for intervention.${failureSummary ?? ""}`,
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        const participantAdapterFailureClassification = isUnsuccessfulTerminalIssueRun(participantLatestRun)
          ? classifyAdapterFailureForRecovery(participantLatestRun, recoveryNow)
          : null;
        if (participantAdapterFailureClassification?.kind === "provider_quota") {
          const monitored = await scheduleProviderQuotaRecoveryMonitor({
            issue,
            latestRun: participantLatestRun,
            classification: participantAdapterFailureClassification,
          });
          if (monitored) {
            latestRun = await persistAdapterFailureRecoveryClassification(
              participantLatestRun,
              participantAdapterFailureClassification,
            );
            result.providerQuotaMonitored += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }
        if (participantAdapterFailureClassification?.kind === "configuration_incomplete") {
          // BLO-32819 audit: GATED (was defective). Same reasoning as the non-`in_review`
          // adapter-failure arm: the classification is a pure function of `participantLatestRun`.
          if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, participantLatestRun)) {
            // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
            await requeueAfterStaleUnblock(participantLatestRun);
            return;
          }
          const updated = await escalateStrandedAssignedIssue({
            expectedLockOwnerState: adoptionHandoverLockGuard,
            issue,
            previousStatus: "in_review",
            latestRun: participantLatestRun,
            recoveryCause: "configuration_incomplete",
            recoveryOwnerAgentId: participantAgentId,
            comment:
              "Paperclip classified the active review participant's latest adapter failure as " +
              "`configuration_incomplete`. Moving the issue to `blocked` with the configuration fix " +
              "recorded instead of repeatedly requeueing the reviewer.",
          });
          if (updated) {
            latestRun = await persistAdapterFailureRecoveryClassification(
              participantLatestRun,
              participantAdapterFailureClassification,
            );
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (!agentInvokable) {
          // BLO-32819 audit: DELIBERATELY UNGATED. The trigger is present-tense participant
          // availability (`!agentInvokable`), not run evidence, so there is nothing stale to
          // suppress: an unblock does not make a paused or budget-blocked reviewer invokable.
          // (The gate is also inert when the run is null -- it returns false.)
          const updated = await escalateStrandedAssignedIssue({
            expectedLockOwnerState: adoptionHandoverLockGuard,
            issue,
            previousStatus: "in_review",
            latestRun: participantLatestRun,
            comment: buildExecutionReviewParticipantUnavailableComment(participantLatestRun, issue.id),
            recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
            recoveryOwnerAgentId: participantAgentId,
            expectedReviewStage: {
              stageId: pendingExecutionState.currentStageId,
              participantAgentId,
              executionRunId: issue.executionRunId,
            },
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (queuedParticipantRecovery) {
          result.skipped += 1;
          return;
        }

        if (didAutomaticRecoveryFail(participantLatestRun, EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON)) {
          // BLO-32819 audit: GATED (was defective). In-review twin of the `todo`
          // `assignment_recovery` arm, gated since BLO-8050: the retryReason lives on the run's
          // contextSnapshot and never expires, so the verdict outlives an unblock.
          if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, participantLatestRun)) {
            // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
            await requeueAfterStaleUnblock(participantLatestRun);
            return;
          }
          const updated = await escalateStrandedAssignedIssue({
            expectedLockOwnerState: adoptionHandoverLockGuard,
            issue,
            previousStatus: "in_review",
            latestRun: participantLatestRun,
            comment: buildExecutionReviewParticipantRecoveryComment(participantLatestRun, issue.id),
            recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
            recoveryOwnerAgentId: participantAgentId,
            expectedReviewStage: {
              stageId: pendingExecutionState.currentStageId,
              participantAgentId,
              executionRunId: issue.executionRunId,
            },
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (await hasQueuedIssueWake(issue.companyId, issue.id, participantAgentId)) {
          result.skipped += 1;
          return;
        }

        if (await isInvocationBudgetBlocked(issue, participantAgentId)) {
          result.skipped += 1;
          return;
        }

        const queued = await enqueueStrandedIssueRecovery({
          expectedLockOwnerState: adoptionHandoverLockGuard,
          issueId: issue.id,
          agentId: participantAgentId,
          reason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
          retryReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
          source: "issue.execution_review_recovery",
          retryOfRunId: participantLatestRun.id,
          extraContext: {
            ...externalWaitYieldRedispatchContext(participantLatestRun),
            currentStageId: pendingExecutionState.currentStageId ?? null,
            currentStageType: pendingExecutionState.currentStageType ?? null,
            reviewRecoveryInstruction:
              "The previous reviewer run ended while this execution-review stage was still pending. Submit the review decision now, or mark the issue blocked with the exact unblock action.",
          },
        });
        if (queued) {
          result.reviewParticipantRequeued += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }

      if (issue.status === "todo") {
        if (!latestRun) {
          if (await hasQueuedIssueWake(issue.companyId, issue.id)) {
            result.skipped += 1;
            return;
          }

          if (await isInvocationBudgetBlocked(issue, agentId)) {
            result.skipped += 1;
            return;
          }

          const queued = await enqueueWithAssignmentRecoveryCapacity(issue, agentId, () =>
            enqueueInitialAssignedTodoDispatch(issue, agentId, adoptionHandoverLockGuard)
          );
          if (queued) {
            result.assignmentDispatched += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (latestRun.status === "succeeded") {
          // BLO-31913: a succeeded run on a `todo` issue is usually a deliberate
          // park — the run chose `todo` and recorded why — so the default here
          // stays "skip". The exception is a run that succeeded WITHOUT
          // recording a disposition: checkout-restore puts the issue back to
          // `todo` and clears `checkoutRunId`/`executionRunId`, which moves it
          // out of the `in_progress` arm where the successful-run-handoff
          // escalation below lives. The bare skip this replaces therefore made
          // that state a permanent, silent strand — nothing else re-evaluates a
          // `todo` issue, and the two cases are indistinguishable from status
          // alone. Measured instance: BLO-31052, `todo` since 09-01 carrying
          // `successfulRunHandoff.required` with no recovery action.
          //
          // Scope, stated so nobody reads this as the fix for BLO-31913: of the
          // seven issues stranded on Ally, this arm reaches ONE. Four carry no
          // handoff record at all, so there is no evidence to read, and their
          // mechanism is still unidentified. BLO-30577 carries the right
          // evidence and is still skipped, because its recovery action is
          // already `escalated` and `shouldReuseStrandedRecoveryAction` reuses
          // it — correctly, per BLO-30743 — so `escalateStrandedAssignedIssue`
          // returns null below. A budget-exhausted escalation needs an owner
          // decision, not another sweep.
          //
          // Discriminate on the evidence the platform already recorded rather
          // than on status: `isExhaustedSuccessfulRunHandoff` is non-null only
          // when the disposition was missing, so a deliberate park is still
          // skipped byte-for-byte as before.
          //
          // Recurrence bound, stated explicitly because the intuitive reading is
          // wrong and an earlier revision of this comment asserted it: escalation
          // is NOT terminal for this branch. `resolveStrandedEscalationStatus`
          // deliberately writes `todo` rather than `blocked` whenever
          // `hasNoRecoveryPath` — the BLO-27635/BLO-30743 design, which exists to
          // avoid the wake-less `blocked`-with-no-blockers strand — and `todo` is
          // a member of STRANDED_ASSIGNED_ISSUE_STATUSES, so such a row stays
          // selectable and re-enters this same branch on the next sweep. What
          // actually bounds it is `shouldReuseStrandedRecoveryAction`: once the
          // action is ownerless or a standing `escalated` one with an unchanged
          // owner, the reuse path makes `escalateStrandedAssignedIssue` return
          // null at `unchangedWithoutWakeBudget` and this arm records `skipped`
          // without re-firing the Slack-forwarded `needs_human_decision`. That
          // guard is fingerprint-sensitive (`assigneeAgentId` is a fingerprint
          // segment and escalation rewrites it), so convergence can cost one
          // further escalation rather than being immediate. Where the escalation
          // finds a live owner it writes `blocked`, which leaves the sweep's
          // status filter outright — that is the shape the tests pin.
          const todoHandoffEvidence = isExhaustedSuccessfulRunHandoff(latestRun);
          if (!todoHandoffEvidence || !todoHandoffEvidence.exhausted) {
            result.skipped += 1;
            return;
          }

          if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
            // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
            // Every sibling branch in this `todo` arm carries this guard and this one
            // needs it most: the handoff evidence lives on the run's contextSnapshot and
            // never expires, so without this an operator moving the row back to `todo`
            // is met with an immediate re-flip to `blocked` on the same pre-unblock run.
            await requeueAfterStaleUnblock(latestRun);
            return;
          }
          // BLO-53712: after the unblock gate, not before. An operator's
          // `blocked -> todo` also writes `successful_run_handoff_resolved`, so
          // checking this first would bare-skip the requeue that gate owes the
          // row (BLO-48133) and leave it `todo` with no wake path.
          if (await successfulRunHandoffResolvedSince(issue.companyId, issue.id, latestRun)) {
            result.skipped += 1;
            return;
          }

          const updated = await escalateStrandedAssignedIssue({
            expectedLockOwnerState: adoptionHandoverLockGuard,
            issue,
            previousStatus: "todo",
            latestRun,
            recoveryCause: SUCCESSFUL_RUN_MISSING_STATE_REASON,
            successfulRunHandoffEvidence: todoHandoffEvidence,
          });
          if (updated) {
            result.successfulRunHandoffEscalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        const assignmentContinuationClassification = classifyContinuationFailure(latestRun);
        if (assignmentContinuationClassification.kind === "non_retryable") {
          if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
            await requeueAfterStaleUnblock(latestRun);
            return;
          }
          const failureSummary = summarizeRunFailureForIssueComment(latestRun);
          // BLO-32668: populate the readiness the dependency-wait gate classifies from,
          // here — outside `escalateStrandedAssignedIssue`'s transaction — so the gate
          // does not take that round-trip under the per-issue advisory lock. Scoped to
          // the dependency-blocked error code so no other `todo` escalation pays for a
          // query it does not use.
          //
          // `??=`, not `=`, and that is load-bearing: `dependencyReadiness` is scoped to
          // this loop iteration and two earlier arms may already have filled it for this
          // same issue — the `dependencyBlockedStrand` arm and the review-participant
          // `participantDependencyRefusalExpired` arm, both of which fall through without
          // `continue`. Reusing their value is correct and is the point: same issue, same
          // iteration, and the gate's use of it is diagnostic-only, so a second query
          // would buy a fresher timestamp for a label and nothing else. Do not "fix" this
          // to `=` — that reinstates exactly the per-candidate query this change removed.
          if (assignmentContinuationClassification.errorCode === DEPENDENCY_BLOCKED_ERROR_CODE) {
            dependencyReadiness ??= await timePassPhase(
              "candidate.listDependencyReadiness",
              () => issuesSvc
                .listDependencyReadiness(issue.companyId, [issue.id])
                .then((rows) => rows.get(issue.id) ?? null),
            );
          }
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "todo",
            latestRun,
            dependencyWaitReadiness: dependencyReadiness,
            comment:
              "Paperclip detected a non-retryable failure on this assigned issue's latest run " +
              `(\`${assignmentContinuationClassification.errorCode}\`). Skipping automatic retries and moving it to ` +
              `\`blocked\` so it is visible for intervention.${failureSummary ?? ""}`,
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (isNonRetryableTerminalRun(latestRun)) {
          if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
            // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
            await requeueAfterStaleUnblock(latestRun);
            return;
          }
          const updated = await escalateStrandedAssignedIssue({
            expectedLockOwnerState: adoptionHandoverLockGuard,
            issue,
            previousStatus: "todo",
            latestRun,
            comment: buildNonRetryableEscalationComment({ status: "todo", latestRun }),
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        const todoHistoricalAdapterType = await resolveSessionUnavailableRunAdapterType({ issue, latestRun });
        const todoSessionUnavailableAdapterMismatch =
          sessionUnavailableAdapterMismatch({
            latestRun,
            agent,
            historicalAdapterType: todoHistoricalAdapterType,
          });
        if (todoSessionUnavailableAdapterMismatch) {
          if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
            // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
            await requeueAfterStaleUnblock(latestRun);
            return;
          }
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "todo",
            latestRun,
            comment: buildSessionUnavailableAdapterMismatchComment({
              previousStatus: "todo",
              ...todoSessionUnavailableAdapterMismatch,
            }),
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (
          latestRun.agentId === agentId &&
          isZeroTokenStartupFailureRun({
            ...latestRun,
            adapterType: todoHistoricalAdapterType,
          })
        ) {
          if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
            // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
            await requeueAfterStaleUnblock(latestRun);
            return;
          }
          if (isZeroTokenSessionResetRetryRun(latestRun)) {
            const updated = await escalateZeroTokenStartupFailureIssue({
              issue,
              previousStatus: "todo",
              latestRun,
              expectedLockOwnerState: adoptionHandoverLockGuard,
            });
            if (updated) {
              result.escalated += 1;
              result.zeroTokenStartupFailureBlocked += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
            return;
          }
          if (await isInvocationBudgetBlocked(issue, agentId)) {
            result.skipped += 1;
            return;
          }
          const retried = await resetSessionAndRetryZeroTokenFailure({ issue, agent, latestRun });
          if (retried) {
            result.zeroTokenSessionResetRetried += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (didAutomaticRecoveryFail(latestRun, "assignment_recovery")) {
          if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
            // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
            await requeueAfterStaleUnblock(latestRun);
            return;
          }
          const failureSummary = summarizeRunFailureForIssueComment(latestRun);
          const updated = await escalateStrandedAssignedIssue({
            expectedLockOwnerState: adoptionHandoverLockGuard,
            issue,
            previousStatus: "todo",
            latestRun,
            comment:
              "Paperclip automatically retried dispatch for this assigned `todo` issue after a lost wake/run, " +
              `but it still has no live execution path.${failureSummary ?? ""} ` +
              "Moving it to `blocked` so it is visible for intervention.",
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (await isInvocationBudgetBlocked(issue, agentId)) {
          result.skipped += 1;
          return;
        }

        const queued = await enqueueWithAssignmentRecoveryCapacity(issue, agentId, () =>
          enqueueStrandedIssueRecovery({
            expectedLockOwnerState: adoptionHandoverLockGuard,
            issueId: issue.id,
            agentId,
            reason: "issue_assignment_recovery",
            retryReason: "assignment_recovery",
            source: "issue.assignment_recovery",
            retryOfRunId: latestRun.id,
            extraContext: externalWaitYieldRedispatchContext(latestRun),
          })
        );
        if (queued) {
          result.dispatchRequeued += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }

      // No run evidence and no lock: nothing to recover from. A handover marker
      // is the exception — there the absence of usable evidence is deliberate
      // (BLO-19160) or the result of normal adoption cleanup, and the issue
      // still needs a live path, so let it fall through to the continuation
      // re-dispatch at the end.
      if (
        !latestRun &&
        !issue.checkoutRunId &&
        !issue.executionRunId &&
        !adoptionHandoverNeedsNeutralRecovery &&
        !reopenedAfterTerminalDispatchRace
      ) {
        result.skipped += 1;
        return;
      }
      const handoffEvidence = isExhaustedSuccessfulRunHandoff(latestRun);
      if (handoffEvidence) {
        if (!handoffEvidence.exhausted) {
          result.skipped += 1;
          return;
        }

        // BLO-32819 audit: GATED (was defective). `in_progress` twin of the BLO-31913 `todo`
        // arm: same evidence, same counter. The #1692 review claim that this arm is "not
        // reachable by an unblock" is RETRACTED: `getLatestUnblockedAt` keys only on
        // `previousStatus = 'blocked'`, so `blocked` -> `in_progress` records an unblock, and the
        // handoff markers never expire -- an operator moving the row back to `in_progress` was
        // re-flipped to `blocked` on the same pre-unblock run.
        if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
          // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
          await requeueAfterStaleUnblock(latestRun);
          return;
        }
        const updated = await escalateStrandedAssignedIssue({
          expectedLockOwnerState: adoptionHandoverLockGuard,
          issue,
          previousStatus: "in_progress",
          latestRun,
          recoveryCause: SUCCESSFUL_RUN_MISSING_STATE_REASON,
          successfulRunHandoffEvidence: handoffEvidence,
        });
        if (updated) {
          result.successfulRunHandoffEscalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }
      if (isWaitingOnReviewContinuationRun(latestRun) && hasActiveMonitorPath(issue, lapsedMonitorGraceMs)) {
        const parkOutcome = await parkReviewWaitingContinuationIssue({
          issue,
          previousStatus: "in_progress",
          latestRun,
          expectedLockOwnerState: adoptionHandoverLockGuard,
          lapsedMonitorGraceMs,
        });
        if (parkOutcome === "parked") {
          result.reviewWaitingParked += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }
      if (isSuccessfulInProgressContinuationRun(latestRun)) {
        const successfulRun = latestRun;
        if (isProductiveContinuationRun(successfulRun)) {
          const repeatedProductiveContinuation = isRepeatedProductiveContinuationRecovery(successfulRun);
          if (repeatedProductiveContinuation) {
            // GGU-809: visible assignee progress means a batch-style workflow
            // is still advancing; skip escalation and enqueue the next
            // continuation wake below.
            const exempted = await hasRecentVisibleProgress(
              issue.companyId,
              issue.id,
              agentId,
              STRANDED_RECENT_PROGRESS_EXEMPTION_MS,
            );
            if (!exempted) {
              // BLO-32819 audit: GATED (was defective). `isRepeatedProductiveContinuationRecovery`
              // reads only the run's contextSnapshot, so the verdict survives an unblock. The GGU-809
              // exemption above asks a different question (recent progress), not "was it unblocked".
              if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, successfulRun)) {
                // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
                await requeueAfterStaleUnblock(successfulRun);
                return;
              }
              const updated = await escalateStrandedAssignedIssue({
                expectedLockOwnerState: adoptionHandoverLockGuard,
                issue,
                previousStatus: "in_progress",
                latestRun: successfulRun,
                comment:
                  "Paperclip automatically retried continuation for this assigned `in_progress` issue and the retry " +
                  "made progress, but it still has no live execution path. Moving it to `blocked` so it is visible for intervention.",
              });
              if (updated) {
                result.escalated += 1;
                result.issueIds.push(issue.id);
              } else {
                result.skipped += 1;
              }
              return;
            }
            result.recentProgressExempted += 1;
          }
          if (await isInvocationBudgetBlocked(issue, agentId)) {
            result.skipped += 1;
            return;
          }
          const queued = await enqueueStrandedIssueRecovery({
            expectedLockOwnerState: adoptionHandoverLockGuard,
            issueId: issue.id,
            agentId,
            reason: "issue_continuation_needed",
            retryReason: "issue_continuation_needed",
            source: "issue.productive_terminal_continuation_recovery",
            retryOfRunId: successfulRun.id,
          });
          if (queued) {
            if (isAutomaticContinuationRun(successfulRun) && !repeatedProductiveContinuation) {
              result.productiveContinuationObserved += 1;
            } else {
              result.continuationRequeued += 1;
              result.issueIds.push(issue.id);
            }
          } else {
            result.skipped += 1;
          }
          return;
        }
        // Non-productive succeeded run: most stranding pattern is the agent
        // exiting cleanly with no actionable output (plan_only / empty
        // response / null liveness), the harness posting "No response
        // requested." and the next sweep waking the agent again. Each
        // iteration burns provider quota for zero forward progress.
        // Look back across recent runs; if the consecutive non-productive
        // streak has hit the threshold, escalate to blocked instead of
        // waking the agent yet another time.
        result.successfulContinuationObserved += 1;
        const nonProductiveStreak = await countConsecutiveNonProductiveSuccessfulRuns(
          issue.companyId,
          issue.id,
          NON_PRODUCTIVE_RUN_NOOP_THRESHOLD,
        );
        // BLO-32819 audit: DELIBERATELY UNGATED -- gated at the evidence query instead.
        // `countConsecutiveNonProductiveSuccessfulRuns` only counts runs created after
        // `getLatestUnblockedAt` (BLO-3182), so pre-unblock runs cannot reach this threshold.
        if (nonProductiveStreak >= NON_PRODUCTIVE_RUN_NOOP_THRESHOLD) {
          const updated = await escalateStrandedAssignedIssue({
            expectedLockOwnerState: adoptionHandoverLockGuard,
            issue,
            previousStatus: "in_progress",
            latestRun,
            comment:
              `Paperclip detected ${nonProductiveStreak} consecutive succeeded heartbeat runs producing no actionable output ` +
              "(livenessState ∈ plan_only / empty_response / failed / null) — the \"No response requested.\" no-op loop. " +
              "Moving to `blocked` so an operator can investigate (assignee may be missing a tool/MCP, or the issue " +
              "needs a clearer next step) instead of burning more provider quota waking the same agent.",
          });
          if (updated) {
            logger.info(
              {
                companyId: issue.companyId,
                issueId: issue.id,
                identifier: issue.identifier,
                streak: nonProductiveStreak,
                threshold: NON_PRODUCTIVE_RUN_NOOP_THRESHOLD,
              },
              "stranded-assigned issue escalated to blocked: non-productive run streak exceeded threshold",
            );
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        }
        return;
      }
      if (isNonRetryableTerminalRun(latestRun)) {
        if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
          // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
          await requeueAfterStaleUnblock(latestRun);
          return;
        }
        const updated = await escalateStrandedAssignedIssue({
          expectedLockOwnerState: adoptionHandoverLockGuard,
          issue,
          previousStatus: "in_progress",
          latestRun,
          comment: buildNonRetryableEscalationComment({ status: "in_progress", latestRun }),
        });
        if (updated) {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }
      const continuationHistoricalAdapterType = latestRun
        ? await resolveSessionUnavailableRunAdapterType({ issue, latestRun })
        : null;
      const continuationSessionUnavailableAdapterMismatch =
        sessionUnavailableAdapterMismatch({
          latestRun,
          agent,
          historicalAdapterType: continuationHistoricalAdapterType,
        });
      if (continuationSessionUnavailableAdapterMismatch) {
        if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
          // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
          await requeueAfterStaleUnblock(latestRun);
          return;
        }
        const updated = await escalateStrandedAssignedIssue({
          issue,
          previousStatus: "in_progress",
          latestRun,
          comment: buildSessionUnavailableAdapterMismatchComment({
            previousStatus: "in_progress",
            ...continuationSessionUnavailableAdapterMismatch,
          }),
        });
        if (updated) {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }
      if (
        latestRun?.agentId === agentId &&
        isZeroTokenStartupFailureRun({
          ...latestRun,
          adapterType: continuationHistoricalAdapterType,
        })
      ) {
        if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
          // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
          await requeueAfterStaleUnblock(latestRun);
          return;
        }
        if (isZeroTokenSessionResetRetryRun(latestRun)) {
          const updated = await escalateZeroTokenStartupFailureIssue({
            issue,
            previousStatus: "in_progress",
            latestRun,
            expectedLockOwnerState: adoptionHandoverLockGuard,
          });
          if (updated) {
            result.escalated += 1;
            result.zeroTokenStartupFailureBlocked += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }
        if (await isInvocationBudgetBlocked(issue, agentId)) {
          result.skipped += 1;
          return;
        }
        const retried = await resetSessionAndRetryZeroTokenFailure({ issue, agent, latestRun });
        if (retried) {
          result.zeroTokenSessionResetRetried += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }
      if (isUnsuccessfulTerminalIssueRun(latestRun)) {
        if (await latestRunPredatesLatestUnblock(issue.companyId, issue.id, latestRun)) {
          // BLO-8050: operator just unblocked; skip re-escalation on stale evidence.
          await requeueAfterStaleUnblock(latestRun);
          return;
        }
        const classification = classifyContinuationFailure(latestRun);

        if (classification.errorCode === CONTINUATION_WAITING_ON_REVIEW_ERROR_CODE) {
          const resolved = await resolveContinuationWaitingOnReview(issue, adoptionHandoverLockGuard);
          if (resolved) {
            result.waitingOnReviewResolved += 1;
            result.issueIds.push(issue.id);
            return;
          }
          // BLO-16146: a genuine continuation cancellation that deliberately parked for
          // review/approval, with no dependency to wait on and no active monitor path.
          // Park it `in_review` rather than escalating to `blocked` as if its execution
          // were lost. Gated on isWaitingOnReviewContinuationRun (cancelled +
          // issue_continuation_needed) so a `failed`/`timed_out` run that merely carries
          // this error code is NOT treated as a deliberate wait.
          if (isWaitingOnReviewContinuationRun(latestRun)) {
            const parkOutcome = await parkNoDependencyReviewWaitingIssue({
              issue,
              previousStatus: "in_progress",
              latestRun,
              expectedLockOwnerState: adoptionHandoverLockGuard,
            });
            if (parkOutcome === "parked") {
              result.reviewWaitingParked += 1;
              result.issueIds.push(issue.id);
              return;
            }
            if (parkOutcome === "already_parked") {
              // BLO-18643: the common case on a re-run -- the issue was already parked
              // `in_review` by an earlier pass (parkNoDependencyReviewWaitingIssue's own
              // guard requires `status === "in_progress"`). Never a stranded escalation:
              // falling through here previously let the second sweep pass clobber a
              // just-parked issue back to `blocked` 21s later.
              result.skipped += 1;
              return;
            }
            if (parkOutcome === "lost_race") {
              result.skipped += 1;
              return;
            }
            // `failed` is a genuine park failure (evidence-gate rejection
            // because there's nothing reviewable yet, or a transient update
            // failure). Fall through to the normal blocked recovery path.
          }
        }

        // BLO-19124: `issue_dependencies_blocked` is a *wait*, not a failure. The
        // dispatcher emits it when `listDependencyReadiness` says the issue is not
        // dependency-ready, and its own cancellation reason promises "Paperclip will
        // wake the assignee when blockers resolve" — that wake comes from
        // `listWakeableBlockedDependents` when the blocker closes. It shares the
        // non-retryable Set with genuine failures (`agent_not_invokable`,
        // `budget_exhausted`) only because neither should burn retry attempts, and
        // that co-tenancy made every correctly-sequenced DAG node escalate as a
        // strand: 158 of 161 active recovery actions on one inbox, all 158 with a
        // genuinely unresolved blocker. Escalating them is worse than a no-op —
        // `escalateStrandedAssignedIssue` reassigns the issue to a recovery owner, so
        // the dependency wake then fires at an agent that is no longer the assignee.
        // Re-evaluate readiness *now* (not from the run's stale evidence): if the
        // dispatcher's own gate would still refuse, there is nothing an owner can do,
        // so skip.
        //
        // BLO-27463 removed the other half of this rationale. It used to read: "Keep
        // escalating when the issue is dependency-ready, because 'dependency-blocked
        // with nothing blocking it' is a real defect and is exactly the
        // `blocked`-with-zero-blockers state this ticket forbids." The defect is real,
        // but escalation was measured to *produce* that state rather than prevent it —
        // all 24 escalations opened this way between 2026-08-09 and 2026-08-18 came to
        // rest `blocked` with an empty blocker set, undispatchable per BLO-21523. The
        // dependency-ready arm is therefore refused outright at the transactional gate
        // in `escalateStrandedAssignedIssue`, which every caller passes through, and
        // the defect stays visible via its `dependencyWaitEscalationSuppressed` counter.
        // The early `continue`s below remain worth keeping: they skip before the
        // transaction and account the row as `dependencyWaitSkipped` (still blocked)
        // rather than as a suppressed defect.
        if (classification.errorCode === DEPENDENCY_BLOCKED_ERROR_CODE) {
          // BLO-32668: still an unconditional fresh read — this value gates a real
          // `continue` below, not just a diagnostic, so it deliberately does NOT reuse
          // the `??=` memo (an earlier arm in this same iteration may have populated it
          // at a different instant). It is *written back* to the memo so the
          // dependency-wait gate in `escalateStrandedAssignedIssue` can classify its
          // suppression from this read instead of repeating the same query for the same
          // issue under the per-issue advisory lock.
          const readinessMap = await timePassPhase(
            "candidate.listDependencyReadiness",
            () => issuesSvc.listDependencyReadiness(issue.companyId, [issue.id]),
          );
          const readiness = readinessMap.get(issue.id) ?? null;
          dependencyReadiness = readiness;
          if (readiness && !readiness.isDependencyReady) {
            result.dependencyWaitSkipped += 1;
            result.skipped += 1;
            return;
          }
          if (readiness?.isDependencyReady && readiness.blockerIssueIds.length > 0) {
            const latestDependencyReadyAt = await latestDependencyReadinessTransitionAt(issue.companyId, readiness.blockerIssueIds);
            if (
              isWithinDependencyResolvedWakeGrace(latestDependencyReadyAt) ||
              await hasObservableDependencyResolvedWakePath({ issue, blockerIssueIds: readiness.blockerIssueIds })
            ) {
              result.dependencyWaitSkipped += 1;
              result.skipped += 1;
              return;
            }
          }
        }

        if (classification.kind === "non_retryable") {
          const failureSummary = summarizeRunFailureForIssueComment(latestRun);
          const updated = await escalateStrandedAssignedIssue({
            expectedLockOwnerState: adoptionHandoverLockGuard,
            issue,
            previousStatus: "in_progress",
            latestRun,
            dependencyWaitReadiness: dependencyReadiness,
            comment:
              "Paperclip detected a non-retryable failure on this issue's continuation run " +
              `(\`${classification.errorCode}\`). Skipping automatic retries and moving it to \`blocked\` ` +
              `so it is visible for intervention.${failureSummary ?? ""}`,
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        // BLO-16182: enter the cap+backoff block for any latest terminal run that
        // is an automatic retry attempt for this budget (continuation sweep OR, for
        // process_lost, the in-reaper engine-B retry) — symmetric with the streak
        // counter so an engine-B-latest interleaving can't skip the cap.
        if (isAutomaticContinuationRecoveryRun(latestRun, classification.errorCode)) {
          const { consecutive, latestFinishedAt } = await summarizeRecentContinuationRetries(
            issue.companyId,
            issue.id,
            agentId,
            classification.errorCode,
          );
          if (consecutive >= classification.maxAttempts) {
            const failureSummary = summarizeRunFailureForIssueComment(latestRun);
            const attemptCopy = consecutive <= 1 ? "" : ` (${consecutive}× attempts)`;
            const causeCopy = classification.errorCode
              ? ` Latest cause: \`${classification.errorCode}\`.`
              : "";
            const updated = await escalateStrandedAssignedIssue({
              expectedLockOwnerState: adoptionHandoverLockGuard,
              issue,
              previousStatus: "in_progress",
              latestRun,
              comment:
                "Paperclip automatically retried continuation for this assigned `in_progress` issue after its live " +
                `execution disappeared, but it still has no live execution path${attemptCopy}.${causeCopy}${failureSummary ?? ""} ` +
                "Moving it to `blocked` so it is visible for intervention.",
            });
            if (updated) {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
            return;
          }

          if (classification.baseBackoffMs > 0 && latestFinishedAt) {
            const elapsed = Date.now() - latestFinishedAt.getTime();
            const requiredDelay = classification.baseBackoffMs *
              Math.pow(2, Math.max(0, consecutive - 1));
            if (elapsed < requiredDelay) {
              result.skipped += 1;
              return;
            }
          }
        }
      }

      if (await isInvocationBudgetBlocked(issue, agentId)) {
        result.skipped += 1;
        return;
      }

      const queued = await enqueueStrandedIssueRecovery({
        issueId: issue.id,
        agentId,
        reason: "issue_continuation_needed",
        retryReason: "issue_continuation_needed",
        source: "issue.continuation_recovery",
        // BLO-19160: prefer the handover marker over the lock columns for
        // provenance — on the handover path the lock may name a run dispatched
        // for a different issue, while the marker is scoped to this one.
        retryOfRunId: latestRun?.id ?? adoptionHandoverMarkerRunId ?? issue.checkoutRunId ?? null,
        expectedLockOwnerState: adoptionHandoverLockGuard,
      });
      if (queued) {
        result.continuationRequeued += 1;
        result.issueIds.push(issue.id);
      } else {
        result.skipped += 1;
      }
    };

    // BLO-48950: bound the loop against DB latency; the candidates it does not reach are
    // picked up by the next pass. See `runBudgetedStrandedLoop`.
    const strandedLoop = await runBudgetedStrandedLoop(candidates, async (issue) => {
      try {
        await passTimer.candidate(issue.id, () => reconcileStrandedCandidate(issue));
      } catch (err) {
        // BLO-28931: per-issue error boundary. Without it, any throw from the body
        // propagated out of the whole sweep -- and because candidates are ordered
        // deterministically (companyId, assigneeAgentId, createdAt, id), every issue
        // after the first thrower was silently left unreconciled on every tick, for
        // as long as that issue kept throwing. Counted on its own field rather than
        // folded into `skipped` so a truncated sweep is distinguishable from a clean
        // one; the candidates that were never reached are simply absent from
        // `issueIds`, which is why the old truncation was invisible in the counters.
        //
        // Catching here cannot turn an atomic write into a partial commit: no
        // `db.transaction` appears lexically in this loop body, so every transaction
        // on these paths opens and settles inside a callee and has already committed
        // or rolled back before the error reaches this boundary.
        result.reconcileErrors += 1;
        logger.error(
          {
            err,
            issueId: issue.id,
            companyId: issue.companyId,
            agentId: issue.assigneeAgentId,
            status: issue.status,
          },
          "stranded assigned issue reconciliation failed; continuing with remaining candidates",
        );
      }
    }, undefined, undefined, opts?.shouldStop);
    if (strandedLoop.stopped) scanned.stoppedForShutdown = true;
    result.candidatesReached = strandedLoop.reached;
    result.budgetExhausted = strandedLoop.budgetExhausted;
    strandedSweepResumeAfter = strandedLoop.resumeAfter;

    // PEN-3636: timed as its own phase because it is a SECOND sequential
    // per-candidate loop inside this same function, and its population is not
    // reported anywhere — `candidatesScanned` on the funnel line below counts only
    // the main loop, while `result.skipped` is shared between the two. So until this
    // phase had a number, an unknown share of pass 1 was unattributable by
    // construction.
    if (opts?.shouldStop?.()) scanned.stoppedForShutdown = true;
    const orphanBlockerRecovery = scanned.stoppedForShutdown
      ? { assigned: 0, skipped: 0, issueIds: [] as string[] }
      : await passTimer.time(
        "orphanBlockerSweep",
        () => reconcileUnassignedBlockingIssues(),
      );
    // Snapshot BEFORE the merge below. `result.skipped` is about to absorb a different
    // sweep's tally, and `candidatesScanned` counts only this one's candidates — logging
    // the merged figure against it would invite a skip-rate that is not a rate of
    // anything. PEN-3636.
    const strandedLoopSkipped = result.skipped;
    result.orphanBlockersAssigned = orphanBlockerRecovery.assigned;
    result.skipped += orphanBlockerRecovery.skipped;
    result.issueIds.push(...orphanBlockerRecovery.issueIds);

    result.dependencyWaitEscalationSuppressed =
      dependencyWaitEscalationSuppressedTotal - dependencyWaitEscalationSuppressedAtSweepStart;
    result.dependencyWaitEscalationSuppressedDependencyReady =
      dependencyWaitEscalationSuppressedDependencyReadyTotal -
      dependencyWaitEscalationSuppressedDependencyReadyAtSweepStart;
    result.dependencyWaitEscalationSuppressedUnclassified =
      dependencyWaitEscalationSuppressedUnclassifiedTotal -
      dependencyWaitEscalationSuppressedUnclassifiedAtSweepStart;
    // Derived rather than tallied: the gate increments the total plus at most one of the
    // two sub-counters, so "neither sub-counter fired" is exactly the still-blocked arm.
    // This subtraction cannot go negative even with sweeps interleaved — the gate's three
    // increments are one synchronous block with no `await` between them, so every snapshot
    // window captures a suppression's total and its sub-tally together or captures neither.
    // That "one synchronous block" is a constraint on the gate, not a property of this
    // expression; it is recorded as an INVARIANT comment at the increment site, and this
    // subtraction is what breaks if it is ever violated.
    result.dependencyWaitEscalationSuppressedStillBlocked =
      result.dependencyWaitEscalationSuppressed -
      result.dependencyWaitEscalationSuppressedDependencyReady -
      result.dependencyWaitEscalationSuppressedUnclassified;

    // BLO-32668: one line per pass, replacing one INFO line per suppressed issue. Emitted
    // only when the population is non-empty so a quiet sweep stays quiet.
    if (result.dependencyWaitEscalationSuppressed > 0) {
      logger.info(
        {
          suppressed: result.dependencyWaitEscalationSuppressed,
          dependencyReadySuppressed: result.dependencyWaitEscalationSuppressedDependencyReady,
          stillBlockedSuppressed: result.dependencyWaitEscalationSuppressedStillBlocked,
          unclassifiedSuppressed: result.dependencyWaitEscalationSuppressedUnclassified,
          candidatesScanned: candidates.length,
        },
        "skipped stranded escalation for dependency-wait terminal runs",
      );
    }

    // PEN-3636: the pass's cost, emitted unconditionally and separately from the
    // state-change logs.
    //
    // Deliberately NOT folded into the `dependencyWaitEscalationSuppressed > 0` line
    // above, nor into `index.ts`'s "changed assigned issue state" warn: both are gated on
    // something having *happened*, and the pass this row exists to explain is precisely
    // the one where nothing happens for half an hour. Gating cost telemetry on state
    // change is what made a 29-minute pass invisible. One INFO line per pass is negligible
    // volume — the chain is serialized by `heartbeatRecoveryChainInFlight`, so this cannot
    // fire more often than a pass completes.
    //
    // This funnel line is NOT the phase-timing line #2128 added. That one is emitted from
    // the `finally` in `reconcileStrandedAssignedIssues`, so it also covers the passes that
    // throw before reaching this point — see the note at that emit site.
    const pauseHoldPrefilterStats = activePauseHoldPrefilter.stats();
    const agentRosterMemoStats = agentRosterMemo.stats();
    result.candidatesScanned = candidates.length;
    result.parkSuppressed = parkSuppressedCount;
    result.pauseHoldPrefilterLiveReads = pauseHoldPrefilterStats.liveReads;
    result.pauseHoldPrefilterMemoHits = pauseHoldPrefilterStats.memoHits;
    result.pauseHoldGateReadsAvoided = pauseHoldPrefilterStats.gateReadsAvoided;
    result.agentRosterMemoLiveReads = agentRosterMemoStats.liveReads;
    result.agentRosterMemoHits = agentRosterMemoStats.memoHits;
    const attendancePrefetchStats = attendancePrefetch.stats();
    result.attendancePrefetchLiveReads = attendancePrefetchStats.liveReads;
    result.attendancePrefetchHits = attendancePrefetchStats.prefetchHits;
    result.attendancePrefetchWindowExpiries = attendancePrefetchStats.windowExpiries;
    result.attendancePrefetchIdsLoaded = attendancePrefetchStats.idsLoaded;
    logger.info(
      {
        candidatesScanned: result.candidatesScanned,
        candidatesReached: result.candidatesReached,
        budgetExhausted: result.budgetExhausted,
        // PEN-4871. Reads next to `candidatesScanned` on purpose: scanned EXCLUDES these,
        // so the two together are the sweep's real population.
        parkSuppressed: result.parkSuppressed,
        agentInvokabilityEvaluated: result.agentInvokabilityEvaluated,
        pauseHoldPrefilterLiveReads: result.pauseHoldPrefilterLiveReads,
        pauseHoldPrefilterMemoHits: result.pauseHoldPrefilterMemoHits,
        pauseHoldGateReadsAvoided: result.pauseHoldGateReadsAvoided,
        agentRosterMemoLiveReads: result.agentRosterMemoLiveReads,
        agentRosterMemoHits: result.agentRosterMemoHits,
        attendancePrefetchLiveReads: result.attendancePrefetchLiveReads,
        attendancePrefetchHits: result.attendancePrefetchHits,
        attendancePrefetchWindowExpiries: result.attendancePrefetchWindowExpiries,
        attendancePrefetchIdsLoaded: result.attendancePrefetchIdsLoaded,
        skipped: strandedLoopSkipped,
        reconcileErrors: result.reconcileErrors,
      },
      "stranded assigned issue sweep completed",
    );

    return result;
  }

  async function collectIssueGraphLiveness(timer?: PassTimer) {
    // BLO-56185: optional so the preview and `collectIssueGraphLivenessFindings` stay
    // untimed: with no timer the call runs unwrapped.
    const timed = <T,>(phase: string, fn: () => PromiseLike<T>): Promise<T> =>
      timer ? timer.time(phase, fn) : Promise.resolve(fn());
    // One read per pass, not one per issue: `loadConfig()` shells out to `tailscale` on
    // the default config, so a per-row read would turn this sweep into a subprocess per
    // candidate. Resolving here (rather than at module scope) keeps the operator's
    // ability to retune the grace without a restart — the next pass sees the new value.
    const openPullRequestAttendanceGraceMs = loadConfig().openPullRequestAttendanceGraceMs;
    const openPullRequestFreshSinceIso =
      new Date(Date.now() - openPullRequestAttendanceGraceMs).toISOString();

    const [
      issueRows,
      relationRows,
      agentRows,
      activeRunRows,
      activeIssueRunRows,
      wakeRows,
      interactionRows,
      approvalRows,
      recoveryIssueRows,
      recoveryActionRows,
      openPullRequestRows,
    ] = await timed("collect.query", () => Promise.all([
      db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          projectId: issues.projectId,
          goalId: issues.goalId,
          parentId: issues.parentId,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          createdByAgentId: issues.createdByAgentId,
          createdByUserId: issues.createdByUserId,
          executionPolicy: issues.executionPolicy,
          executionState: issues.executionState,
          lastActivityAt: issues.lastActivityAt,
          monitorNextCheckAt: issues.monitorNextCheckAt,
          monitorAttemptCount: issues.monitorAttemptCount,
          // BLO-27912: the deliberate-park deadline. The classifier compares it against
          // `now` itself, so an elapsed park is carried in and correctly stops suppressing.
          parkedUntil: issues.parkedUntil,
          // BLO-24662: only used to derive the `hasExternalWaitOwner` boolean below. The
          // prose itself never reaches the classifier — a description can carry
          // external-wait details that are redacted on read.
          description: externalWaitDescriptionCandidate,
        })
        .from(issues)
        .where(
          and(
            isNull(issues.hiddenAt),
            notInArray(issues.originKind, [RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation]),
            // BLO-45336: the classifier only reaches a `done`/`cancelled` row as somebody's
            // blocker (it never inspects one as a source), so terminal rows that block
            // nothing are dead weight. They are most of the table and this pass runs every
            // 30s; loading their JSONB + description was a measured ~2s main-thread stall.
            or(
              notInArray(issues.status, ["done", "cancelled"]),
              inArray(
                issues.id,
                db.select({ id: issueRelations.issueId }).from(issueRelations)
                  .where(eq(issueRelations.type, "blocks")),
              ),
            ),
          ),
        )
        // PEN-3314: derive `hasExternalWaitOwner` here rather than at the `sharedInput` call
        // site. `externalWaitFromDescription` stays the single authority for the predicate --
        // the projection is identical -- but the full prose is now confined to this
        // short-lived intermediate instead of being retained in `issueRows` for the whole
        // pass. Descriptions are the largest column in this scan and the pass holds its
        // snapshot for minutes, so that retention dominated the per-pass heap.
        .then((rows) => rows.map(({ description, ...issue }) => ({
          ...issue,
          hasExternalWaitOwner: externalWaitFromDescription(description ?? null) !== null,
        }))),
      db
        .select({
          companyId: issueRelations.companyId,
          blockerIssueId: issueRelations.issueId,
          blockedIssueId: issueRelations.relatedIssueId,
        })
        .from(issueRelations)
        .where(eq(issueRelations.type, "blocks")),
      db
        .select({
          id: agents.id,
          companyId: agents.companyId,
          name: agents.name,
          role: agents.role,
          title: agents.title,
          status: agents.status,
          pauseReason: agents.pauseReason,
          runtimeConfig: agents.runtimeConfig,
          reportsTo: agents.reportsTo,
        })
        .from(agents),
      db
        .select({
          companyId: heartbeatRuns.companyId,
          agentId: heartbeatRuns.agentId,
          status: heartbeatRuns.status,
          contextSnapshot: heartbeatRuns.contextSnapshot,
        })
        .from(heartbeatRuns)
        .where(inArray(heartbeatRuns.status, [...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES])),
      db
        .select({
          companyId: issues.companyId,
          agentId: heartbeatRuns.agentId,
          status: heartbeatRuns.status,
          issueId: issues.id,
        })
        .from(issues)
        .innerJoin(heartbeatRuns, eq(issues.executionRunId, heartbeatRuns.id))
        .where(
          and(
            visibleIssueCondition(),
            notInArray(issues.originKind, [RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation]),
            inArray(heartbeatRuns.status, [...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES]),
          ),
        ),
      db
        .select({
          companyId: agentWakeupRequests.companyId,
          agentId: agentWakeupRequests.agentId,
          status: agentWakeupRequests.status,
          payload: agentWakeupRequests.payload,
        })
        .from(agentWakeupRequests)
        .where(inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"])),
      db
        .select({
          companyId: issueThreadInteractions.companyId,
          issueId: issueThreadInteractions.issueId,
          status: issueThreadInteractions.status,
          createdAt: issueThreadInteractions.createdAt,
        })
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.status, "pending")),
      db
        .select({
          companyId: issueApprovals.companyId,
          issueId: issueApprovals.issueId,
          status: approvals.status,
        })
        .from(issueApprovals)
        .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
        .where(inArray(approvals.status, ["pending", "revision_requested"])),
      db
        .select({
          companyId: issues.companyId,
          id: issues.id,
          status: issues.status,
          originKind: issues.originKind,
          originId: issues.originId,
        })
        .from(issues)
        .where(
          and(
            visibleIssueCondition(),
            inArray(issues.originKind, [
              STRANDED_ISSUE_RECOVERY_ORIGIN_KIND,
              RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation,
            ]),
            notInArray(issues.status, ["done", "cancelled"]),
          ),
        ),
      // Joined rather than passed as an id list: one bind parameter per visible issue
      // overflowed the wire protocol's 65534 and failed the whole pass (BLO-65713).
      db
        .select({
          companyId: issueRecoveryActions.companyId,
          issueId: issueRecoveryActions.sourceIssueId,
          status: issueRecoveryActions.status,
        })
        .from(issueRecoveryActions)
        .innerJoin(issues, eq(issues.id, issueRecoveryActions.sourceIssueId))
        .where(
          and(
            inArray(issueRecoveryActions.status, ["active", "escalated"]),
            visibleIssueCondition(),
            notInArray(issues.originKind, [RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation]),
          ),
        ),
      // PEN-3198: open, webhook-written PRs still inside the attendance grace. Filtered in
      // SQL rather than in the classifier so the whole predicate stays in one place
      // (`openPullRequestWakePathConditions`) and the classifier stays pure — it receives
      // the same pre-indexed `{companyId, issueId, status}` shape as every other waiting
      // path. Bounded by the grace window, so this is not a scan of every PR ever
      // recorded.
      //
      // BLO-38061 added the join. The owner-narrowing clause tests the PR's recorded
      // owners against `issues.identifier`, which this pass does not otherwise carry, and
      // the alternative — narrowing only the stranded-assigned sweep — is exactly the
      // divergence PEN-3198 extracted this function to make unrepresentable. The join is
      // on a primary key with an FK behind it, so it neither fans rows out nor drops any.
      db
        .select({
          companyId: issueWorkProducts.companyId,
          issueId: issueWorkProducts.issueId,
          status: issueWorkProducts.status,
        })
        .from(issueWorkProducts)
        .innerJoin(issues, eq(issues.id, issueWorkProducts.issueId))
        .where(and(
          ...openPullRequestWakePathConditions(
            openPullRequestFreshSinceIso,
            sql`${issues.identifier}`,
          ),
        )),
    ]));

    // Waiting paths contributed by OPEN liveness escalations, kept separate from every
    // other recovery-shaped waiting path (stranded-issue recoveries, open recovery
    // actions) so the premise re-check below can drop exactly these and nothing else.
    const escalationRecoveryIssues = recoveryIssueRows.flatMap((row) => {
      if (row.originKind !== RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation) return [];
      const parsed = parseIssueGraphLivenessIncidentKey(row.originId);
      if (!parsed || parsed.companyId !== row.companyId) return [];
      return [
        {
          companyId: row.companyId,
          issueId: parsed.issueId,
          status: row.status,
        },
        {
          companyId: row.companyId,
          issueId: parsed.leafIssueId,
          status: row.status,
        },
      ];
    });

    const nonEscalationRecoveryIssues = recoveryIssueRows.flatMap((row) => {
      if (row.originKind === RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation) return [];
      const issueId = readNonEmptyString(row.originId);
      if (!issueId) return [];
      return [{
        companyId: row.companyId,
        issueId,
        status: row.status,
      }];
    });

    const sharedInput = {
      issues: issueRows,
      relations: relationRows,
      agents: agentRows,
      activeRuns: activeRunRows.map((row) => ({
        companyId: row.companyId,
        agentId: row.agentId,
        status: row.status,
        issueId: issueIdFromRunContext(row.contextSnapshot),
      })).concat(activeIssueRunRows.map((row) => ({
        companyId: row.companyId,
        agentId: row.agentId,
        status: row.status,
        issueId: row.issueId,
      }))),
      queuedWakeRequests: wakeRows.map((row) => ({
        companyId: row.companyId,
        agentId: row.agentId,
        status: row.status,
        issueId: issueIdFromWakePayload(row.payload),
      })),
      pendingInteractions: interactionRows,
      pendingApprovals: approvalRows,
      // PEN-3198. Deliberately part of `sharedInput` rather than passed per-view: unlike
      // an open escalation, an open PR is NOT a path this subsystem creates, so the
      // premise re-check below must keep seeing it. Dropping it there would make the
      // re-check ask "does this still fire once we pretend the PR is gone?", which is the
      // self-sealing mistake BLO-29601 fixed, run in reverse.
      openPullRequestAttendance: openPullRequestRows,
      now: new Date(),
    };

    const baselineRecoveryIssues = escalationRecoveryIssues
      .concat(nonEscalationRecoveryIssues)
      .concat(recoveryActionRows);

    // Synchronous CPU, but timed: two full classifications over the whole graph run on
    // the event loop, and that cost is invisible to every DB-side instrument.
    const findings = await timed("collect.classifyMinting", async () => classifyIssueGraphLiveness({
      ...sharedInput,
      openRecoveryIssues: baselineRecoveryIssues,
    }));
    const escalationBlindFindings = await timed("collect.classifyEscalationBlind", async () =>
      classifyIssueGraphLiveness({
        ...sharedInput,
        openRecoveryIssues: nonEscalationRecoveryIssues.concat(recoveryActionRows),
      }));

    return {
      // BLO-56185 AC3: the input sizes the classifier walked, so the next regression can
      // tell population growth from per-candidate slowness without a DB census.
      population: {
        issues: issueRows.length,
        relations: relationRows.length,
        agents: agentRows.length,
        activeRuns: activeRunRows.length + activeIssueRunRows.length,
        queuedWakeRequests: wakeRows.length,
        pendingInteractions: interactionRows.length,
        pendingApprovals: approvalRows.length,
        recoveryIssues: recoveryIssueRows.length,
        recoveryActions: recoveryActionRows.length,
        openPullRequests: openPullRequestRows.length,
      },
      // Carried out so `reconcileIssueGraphLiveness` can age a finding without
      // re-reading `issues`: `IssueLivenessFinding` has no assignee and no
      // timestamp, and both already sit in this snapshot (PEN-4652).
      issues: issueRows,
      agents: agentRows,
      // The instant the classifier judged against. Returned so a caller aging a
      // finding uses the SAME clock the verdict was reached on, rather than a
      // second `new Date()` taken after the pass (PEN-4652). In production the
      // gap is only collect latency -- minutes on a long pass, harmless against
      // hour-to-week ages -- but it is unbounded in principle and, in a test
      // injecting a fixed clock, verdicts and ages would run on different ones.
      now: sharedInput.now,
      // The MINTING view. An open escalation contributes a waiting path for its own
      // subject and leaf, which is what stops the detector re-firing the same incident
      // every 30s tick while somebody is already on it (BLO-15200). Everything that
      // creates escalations must keep reading this one.
      findings,
      // BLO-29601: the PREMISE RE-CHECK view, and the reason this function classifies
      // twice. `hasExplicitWaitingPath` treats an open recovery issue as a satisfier, so
      // an escalation supplies the action path for the very issue it was minted about.
      // That is self-sealing: the invariant stops firing the moment the escalation
      // exists, so "does this still fire?" answers no for every escalation — the live
      // ones included — and a re-check built on the minting view would auto-close the
      // entire backlog rather than only the dead half.
      //
      // Dropping ALL escalation-contributed waiting paths rather than only the one under
      // evaluation is deliberate: two escalations covering each other's subject would
      // otherwise each read as satisfied by the other, which is the same self-sealing
      // defect one hop out. Non-escalation recovery paths stay in — those are real,
      // independently-owned action paths.
      //
      // Strictly a read: this set is never used to create anything.
      escalationBlindFindings,
    };
  }

  async function collectIssueGraphLivenessFindings() {
    return (await collectIssueGraphLiveness()).findings;
  }

  async function findOpenLivenessEscalation(companyId: string, incidentKey: string) {
    return db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          eq(issues.originId, incidentKey),
          visibleIssueCondition(),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  async function findOpenLivenessRecoveryIssueForLeaf(finding: IssueLivenessFinding) {
    const byFingerprint = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, finding.companyId),
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          eq(issues.originFingerprint, livenessRecoveryLeafFingerprint(finding)),
          visibleIssueCondition(),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (byFingerprint) return byFingerprint;

    const leafIssueId = livenessRecoveryLeafIssueId(finding);
    const openRecoveries = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, finding.companyId),
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          visibleIssueCondition(),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );
    return openRecoveries.find((row) => {
      const parsed = parseLivenessIncidentKey(row.originId);
      return parsed?.state === finding.state && parsed.leafIssueId === leafIssueId;
    }) ?? null;
  }

  /**
   * Should we suppress re-raising an escalation we have already delivered once?
   *
   * Two suppressors (BLO-27676), both fed by RESOLVED rows -- `done` or
   * `cancelled` (BLO-29764, see the status predicate below):
   *
   *   1. `cooldown` -- a resolved escalation for this incident inside
   *      `cooldownMs`. Debounces the detector against its own sweep cadence.
   *      Unchanged.
   *
   *   2. `unchanged_target` -- a resolved escalation for this incident whose leaf
   *      target has had no activity since it resolved. This is the termination
   *      path the class lacked. The old rule was purely time-based: it consulted
   *      only elapsed time, never the target, so it always expired and an
   *      unchanged leaf re-escalated forever. Measured on one leaf: four
   *      byte-identical `originFingerprint` rows over five days at ~75 min
   *      inter-arrival, which is exactly this 60 min cooldown plus the next
   *      sweep. We have already reported this leaf in this state to an owner who
   *      resolved the report; re-delivering an unchanged fact on a timer is
   *      noise, not liveness.
   *
   *      Bounded by `DEFAULT_LIVENESS_UNCHANGED_TARGET_SUPPRESSION_MS` (7d).
   *      Without a ceiling this suppressor is permanent, because the leaf is
   *      quiet by construction: an escalation closed `done` without giving the
   *      leaf an action path would never be re-reported, which is a silent hole
   *      in a liveness detector and the exact defect this class started as, with
   *      the sign flipped. The ceiling keeps the worst case at weekly rather
   *      than never.
   *
   * `cooldownMs` (the public `reescalationCooldownMs` option) governs suppressor
   * 1 only; passing 0 no longer disables re-escalation suppression outright, it
   * disables the weaker of the two. Pass `unchangedTargetSuppressionMs: 0` for
   * the pre-BLO-27676 time-only behaviour.
   *
   * Note this is a suppressor on RE-escalation only. Suppression while an
   * escalation is still open is a separate, deliberate mechanism -- the open row
   * contributes a waiting path for its leaf, so the finding does not re-fire.
   * That behaviour is intentional and is pinned by "treats open recovery issues
   * as active waiting paths for non-assigned-backlog states" and by "creates one
   * bounded escalation for an assigned backlog blocker leaf"; do not remove it in
   * an attempt to fix the loop. The loop lives here, in the re-arm.
   *
   * What still re-arms, so this cannot degrade into "stop escalating":
   *   - any activity on the leaf after the resolution
   *   - the suppression ceiling elapsing (see 2 above)
   *   - a different invariant state (the fingerprint carries `state`)
   *   - a leaf we cannot read (fails open)
   *
   * A `cancelled` prior escalation is deliberately NOT on that list any more
   * (BLO-29764, 2026-08-23). It used to be the immediate hatch; the ruling
   * removed it because the two cases that hatch was justified by are the two
   * cases where re-filing at once is the harmful act -- a report that was WRONG
   * gets its false positive re-delivered, and a report that was CONSOLIDATED
   * AWAY gets the duplicate it was merged into re-created. Measured 5 of 5 in
   * August 2026: a cancel was reverted by a re-file under a new identifier in
   * 42-84 s, with no signal. The first bullet above is the replacement hatch and
   * is strictly stronger -- it means something actually changed about the thing
   * being complained about.
   *
   * Trade-off, now bounded rather than open-ended: an escalation resolved
   * WITHOUT actually giving the leaf an action path will not re-raise under the
   * same fingerprint until the leaf is touched or the ceiling elapses. That is
   * the intended reading of "closing a row must not, by itself, regenerate it";
   * the alternative is the unbounded loop this replaces. Resolving an escalation
   * does not itself write to the leaf (`removeRecoveryBlockerFromSource` touches
   * the SOURCE), so the comparison is stable rather than self-clearing.
   */
  async function findSuppressingResolvedLivenessRecoveryIssue(
    finding: IssueLivenessFinding,
    now: Date,
    cooldownMs: number,
    unchangedTargetSuppressionMs: number,
  ) {
    // With both suppressors off the function can only return null (the cooldown
    // branch needs `cooldownMs > 0`, the target-state branch needs
    // `unchangedTargetSuppressionMs > 0`), so skip the query rather than issuing
    // it once per finding per sweep to discard the row. Keeps "suppression fully
    // disabled" genuinely free instead of merely inert.
    if (cooldownMs <= 0 && unchangedTargetSuppressionMs <= 0) return null;

    // BLO-28957 added a SECOND, narrower query here that matched `cancelled`
    // rows and fed them to the cooldown branch only, deliberately keeping them
    // out of the 7d `unchanged_target` branch below. BLO-29764 (2026-08-23)
    // reversed that scoping: `cancelled` now suppresses on the same two gates as
    // `done`, so the widened status filter below subsumes it and the separate
    // query is gone rather than left as a redundant pre-check.
    //
    // Folding it in is not merely tidier -- the separate query resolved a
    // cancelled row's timestamp from `coalesce(completed_at, updated_at)`, and
    // production cancels write `completed_at = NULL` (measured 2026-08-23 over
    // all 67 August rows of this origin kind: `completed_at` non-null on 0/67,
    // `cancelled_at` non-null on 67/67). So EVERY cancelled row was judged by
    // `updated_at`, which drifts on any later edit -- a retitle days after the
    // cancel re-armed the cooldown as though the row had just been cancelled.
    // `resolvedAtExpr` below coalesces `cancelled_at` and closes that.

    // The ORDER BY must be the same expression that `resolvedAtMs` reads below,
    // or the row selected is not the row whose timestamp is compared. Ordering
    // by `updatedAt` alone was wrong in both directions: any post-close edit to
    // an older escalation (reopen/re-close, assignee change, retitle, label)
    // bumps its `updatedAt` above a newer resolution, so it wins the sort while
    // contributing an older `completedAt` -- which reinstates the very loop this
    // suppressor removes -- and on rows where `completedAt` is null the drifting
    // `updatedAt` silently swallows a genuine leaf touch. Pinned by "picks the
    // most recently resolved escalation even when an older row was edited after
    // it closed".
    //
    // `cancelledAt` is in the coalesce because without it that same hole is not
    // narrowed but WIDE OPEN for the whole `cancelled` population this query now
    // admits: those rows carry `completed_at = NULL` essentially always (0/67 in
    // August 2026), so every one of them would fall through to the drifting
    // `updatedAt`. Pinned by "judges a cancelled escalation by `cancelledAt`
    // even when a later edit drifted its `updatedAt`".
    //
    // `completedAt` stays ahead of `cancelledAt` in the coalesce so a row that
    // was closed `done` and only later cancelled is still anchored to the
    // resolution it actually delivered. That is the conservative direction: it
    // can only make the suppression window OLDER, never fresher.
    const resolvedAtExpr = sql`coalesce(${issues.completedAt}, ${issues.cancelledAt}, ${issues.updatedAt})`;
    // Keep the scan bounded. Neither OR arm is servable for these rows: the
    // fingerprint arm's only indexes (`issues_active_liveness_recovery_leaf_uq`,
    // `issues_active_alert_escalation_cover_uq` -- schema/issues.ts) are partial
    // on `status not in ('done','cancelled')`, mutually exclusive with the
    // `status = 'done'` filter below, so the planner falls back to the
    // `(company_id, origin_kind)` prefix of `issues_company_origin_idx` and reads
    // the company's ENTIRE escalation history -- which only ever grows, since
    // resolved rows are never pruned. The version this replaced was bounded to
    // the 60m cooldown by a `gte(updatedAt, cutoff)` servable by
    // `issues_company_updated_idx`; dropping it was required for the 7d
    // target-state window, but nothing replaced it, and this runs once per stale
    // finding per sweep AND synchronously inside the operator preview endpoint.
    //
    // Bounding by `max(cooldownMs, unchangedTargetSuppressionMs)` cannot change a
    // result: every branch below already returns null for rows resolved before
    // that horizon (the cooldown branch needs `resolvedAtMs >= now - cooldownMs`;
    // the target branch returns null at `resolvedAtMs <= now -
    // unchangedTargetSuppressionMs`).
    //
    // That the `desc` ORDER BY still picks the same row is NOT a separate
    // argument that stands on its own -- it rests entirely on the skew allowance
    // introduced below, so do not read it as surviving a smaller (or absent)
    // `LIVENESS_SUPPRESSION_SCAN_SKEW_MS`. The guarantee is the superset
    // property: GIVEN `completed_at <= updated_at + skew` on every row, any row
    // with `resolvedAt >= now - horizon` also has `updated_at >= now - horizon -
    // skew`, and so survives the filter. Every row capable of a non-null result
    // therefore survives; if the global max `resolvedAt` survives it is still the
    // max among survivors, and if it does not, no row clears the horizon and the
    // answer is null either way.
    //
    // It is specifically NOT true that only excluding *every* candidate can move
    // the pick -- excluding a strict subset can. Two `done` rows for one leaf
    // under a 7d horizon: X at `completed_at = now-1h` / `updated_at = now-8d`,
    // Y at both `now-3d`. X is dropped and Y is not, the winner flips from X to
    // Y, and the outcome moves off the cooldown branch onto the leaf-read path,
    // which can return null where the unfiltered query suppressed. X clears the
    // invariant above by ~7d, which is exactly the point: it is the invariant,
    // not the number of rows excluded, that the argument needs.
    //
    // The bound is on `updatedAt` rather than on `resolvedAtExpr` because only
    // the former is sargable. That makes it a superset ONLY up to skew between
    // the two columns, and the skew does not run in the convenient direction: on
    // the primary write path `completed_at` is the LATER of the two.
    // `services/issues.ts` builds its patch with `updatedAt: new Date()` and only
    // then calls `applyStatusSideEffects`, which sets `completedAt` from a second
    // clock read one request-body later -- so `completed_at >= updated_at` there,
    // by however long the intervening validation and blocker reads take. Every
    // other path that writes `completed_at` runs in the SAFE direction: the
    // `update(issues)` sites that touch it set `completedAt` and `updatedAt`
    // from one clock read (the escalation-close path below and the reopen path,
    // both `input.now`; `productivity-review.ts` stale-close and retire, `now` /
    // `input.now`; `issue-tree-control.ts` cancel writes it null) -- those are
    // examples, NOT an inventory -- and the create path (`services/issues.ts`,
    // `values.completedAt = new Date()`) is an INSERT
    // where `updated_at` takes `defaultNow()` at DB-write time, so
    // `completed_at <= updated_at` there. Nothing bumps `updated_at` implicitly:
    // there is no `$onUpdate` on the column, and migration 0076 mirrors
    // `updated_at` INTO `last_activity_at`, not back. Deliberately not stated as
    // a count of call sites -- an earlier revision of this comment said "the
    // other four", which was already wrong when written and would rot on the
    // next refactor. The skew allowance below is what makes the exact inventory
    // non-load-bearing: it holds for ANY path whose gap stays under it,
    // including ones added later.
    //
    // The `cancelled_at` arm needs the same invariant and gets it for free, in
    // the strict rather than the skewed form: every path that writes
    // `cancelled_at` sets it and `updated_at` from ONE clock read in a single
    // `update` (`issue-tree-control.ts` cancel, `pipelines.ts` retire, the
    // stale-run cancel above), so `cancelled_at = updated_at` exactly and the
    // superset property holds at zero skew. The reopen paths write
    // `cancelled_at = NULL`, which coalesces past it rather than leaving a stale
    // value behind. If a future cancel path ever sets the two from separate
    // clock reads it lands inside the same skew allowance as `completed_at`.
    //
    // Unskewed, that leaves a real hole: a row with
    // `updated_at < cutoff <= completed_at` is dropped by the filter, the
    // suppressor returns null, and the escalation re-raises -- this issue's loop
    // again, through a much narrower door. It only bites within one
    // request-duration of the horizon boundary, where the row was about to expire
    // anyway, but "narrow" is not "closed", and a seconds-wide window on a 7d
    // horizon is exactly the shape that shows up once in production and never in
    // a test. `LIVENESS_SUPPRESSION_SCAN_SKEW_MS` restores the superset property
    // for any gap below it, at the cost of scanning a bounded sliver more. Pinned
    // by "holds a leaf whose escalation closed with completed_at ahead of
    // updated_at at the horizon edge". No migration needed.
    const suppressionHorizonMs = Math.max(cooldownMs, unchangedTargetSuppressionMs);
    const horizonCutoff = new Date(
      now.getTime() - suppressionHorizonMs - LIVENESS_SUPPRESSION_SCAN_SKEW_MS,
    );
    const mostRecentDone = await db
      .select({
        id: issues.id,
        identifier: issues.identifier,
        // Read the status back rather than hardcoding a literal at the return
        // sites: the filter below admits `done` and `cancelled`, so the audit
        // log carries which one actually suppressed (BLO-29761 exists to keep
        // that distinction legible).
        status: issues.status,
        completedAt: issues.completedAt,
        cancelledAt: issues.cancelledAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, finding.companyId),
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          or(
            eq(issues.originId, finding.incidentKey),
            eq(issues.originFingerprint, livenessRecoveryLeafFingerprint(finding)),
          ),
          visibleIssueCondition(),
          // `done` AND `cancelled` (BLO-29764, 2026-08-23). This branch can
          // suppress for 7 days, and the earlier reading was that only a
          // genuine resolution earns that -- so `cancelled` was routed to a
          // separate cooldown-only lookup instead (BLO-28957). That reading was
          // reversed: the two things a cancel actually means are "the report was
          // wrong" and "it was consolidated away", and in BOTH re-filing at once
          // is the harmful act rather than the safe one. Re-arming stays
          // available through the leaf-touch hatch and the 7d ceiling, so this
          // is a delay, not a mute.
          inArray(issues.status, ["done", "cancelled"]),
          // Sargable superset of the suppression horizon -- see the note above
          // the query. Restores the bound the 60m cooldown used to provide, and
          // carries a skew allowance because `completed_at` can lead
          // `updated_at` on the primary close path.
          gte(issues.updatedAt, horizonCutoff),
        ),
      )
      .orderBy(desc(resolvedAtExpr), desc(issues.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!mostRecentDone) return null;

    // Must stay identical to `resolvedAtExpr` above, including the order of the
    // coalesce arms -- see the note there.
    const resolvedAtMs = (
      mostRecentDone.completedAt ?? mostRecentDone.cancelledAt ?? mostRecentDone.updatedAt
    )?.getTime();
    if (resolvedAtMs === undefined || !Number.isFinite(resolvedAtMs)) return null;

    if (cooldownMs > 0 && resolvedAtMs >= now.getTime() - cooldownMs) {
      return {
        id: mostRecentDone.id,
        identifier: mostRecentDone.identifier,
        status: mostRecentDone.status,
        resolvedAtMs,
        reason: "cooldown" as const,
      };
    }

    // Bound the target-state suppressor before paying for the leaf read. 0
    // disables it outright; past the ceiling we re-raise even on an untouched
    // leaf, so a report closed without acting on the target cannot go silent
    // forever. Pinned by "re-escalates an untouched leaf once the suppression
    // ceiling has elapsed".
    if (unchangedTargetSuppressionMs <= 0) return null;
    if (resolvedAtMs <= now.getTime() - unchangedTargetSuppressionMs) return null;

    const leaf = await db
      .select({ lastActivityAt: issues.lastActivityAt })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, finding.companyId),
          eq(issues.id, livenessRecoveryLeafIssueId(finding)),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    // Leaf unreadable -> fall through and let the escalation be raised. Failing
    // open keeps a genuinely abandoned row escalating, which this must not regress.
    const leafActivityMs = leaf?.lastActivityAt?.getTime();
    if (leafActivityMs === undefined || !Number.isFinite(leafActivityMs)) return null;
    if (leafActivityMs > resolvedAtMs) return null;

    return {
      id: mostRecentDone.id,
      identifier: mostRecentDone.identifier,
      status: mostRecentDone.status,
      resolvedAtMs,
      reason: "unchanged_target" as const,
    };
  }

  /**
   * A 409 raised by `issuesSvc.update` because an `expectedCurrent*RunId` write
   * precondition failed — i.e. the row was checked out between the caller reading its lock
   * state and the update landing. Matched on the precondition keys `update` puts in the
   * error details rather than on the status alone, so unrelated 409s from the same call
   * still propagate instead of being silently read as "someone else took the row".
   */
  function isExecutionLockPreconditionConflict(error: unknown) {
    if (!(error instanceof HttpError) || error.status !== 409) return false;
    const details = error.details;
    if (!details || typeof details !== "object") return false;
    return "expectedCheckoutRunId" in details || "expectedExecutionRunId" in details;
  }

  type LivenessBlockerPruneOutcome = {
    /** The fabricated edge was found and cleared. */
    pruned: boolean;
    /**
     * The edge was cleared but the status restore did not land, so the source
     * is left at `blocked` with nothing unresolved -- the very
     * `blocked_without_blockers` state this prune exists to avoid producing.
     */
    restoreDegraded: boolean;
  };

  const PRUNE_NOT_APPLICABLE: LivenessBlockerPruneOutcome = { pruned: false, restoreDegraded: false };

  /**
   * Prunes a legacy fabricated blocker edge (recovery issue -> its own source)
   * left behind by escalations filed before BLO-28618 stopped writing them.
   *
   * Clearing the edge alone is not enough, and getting this wrong is how the
   * re-file loop sustained itself: a source left at `blocked` with an empty
   * blocker set is *exactly* the `blocked_without_blockers` trigger, so pruning
   * the edge re-arms the detector against the same source on the next sweep.
   * Measured on 2026-08-18: closing the recovery row as `done` -- the
   * disposition its own body prescribes -- left 11 of 11 sources in that state.
   * So restore the status in the same pass whenever nothing unresolved remains.
   */
  async function removeRecoveryBlockerFromSource(
    recovery: typeof issues.$inferSelect,
  ): Promise<LivenessBlockerPruneOutcome> {
    const parsed = parseLivenessIncidentKey(recovery.originId);
    if (!parsed) return PRUNE_NOT_APPLICABLE;
    const sourceIssue = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, recovery.companyId), eq(issues.id, parsed.issueId)))
      .then((rows) => rows[0] ?? null);
    if (!sourceIssue) return PRUNE_NOT_APPLICABLE;

    const blockerIds = await existingBlockerIssueIds(sourceIssue.companyId, sourceIssue.id);
    if (!blockerIds.includes(recovery.id)) return PRUNE_NOT_APPLICABLE;
    const nextBlockerIds = blockerIds.filter((blockerId) => blockerId !== recovery.id);

    // Compute what survives the prune BEFORE writing, so the edge clear and the
    // status restore go out as one update. Split across two writes, a crash
    // between them leaves the source at `blocked` with an empty blocker set --
    // the trigger state -- and nothing retries, because the second pass sees the
    // edge already gone and bails at the guard above.
    const { blockerIssueIds: unresolvedBlockerIds } =
      await unresolvedBlockerHumanDecisionEscalationState(sourceIssue.companyId, sourceIssue.id);
    const unresolvedAfterPrune = unresolvedBlockerIds.filter((blockerId) => blockerId !== recovery.id);
    const shouldRestoreStatus = sourceIssue.status === "blocked" && unresolvedAfterPrune.length === 0;

    let restoredSourceStatus = false;
    let restoreSkippedReason: string | null = null;
    let restoreDegraded = false;
    try {
      const updated = await issuesSvc.update(sourceIssue.id, {
        blockedByIssueIds: nextBlockerIds,
        ...(shouldRestoreStatus ? { status: "todo" as const } : {}),
      });
      // `update` resolves to null when no row matched (issues.ts:9716) -- the
      // source was deleted mid-sweep. Nothing was written: the blocker sync at
      // issues.ts:9727 sits *after* that early return, so the edge is still
      // there. Report no prune rather than counting a write that never landed.
      if (!updated) return PRUNE_NOT_APPLICABLE;
      restoredSourceStatus = shouldRestoreStatus && updated.status === "todo";
    } catch (err) {
      if (!shouldRestoreStatus) throw err;
      // NOT a blocker-validation refusal. `issuesSvc.update` only validates
      // blockers when the patch sets `in_progress` (issues.ts:9670), so a
      // `todo` patch is never rejected for unresolved blockers -- a concurrent
      // write re-adding a blocker cannot land us here. What reaches this arm is
      // infrastructure failure: lock timeout, transient DB fault, serialization
      // error. Retry the edge clear alone, because leaving the fabricated edge
      // in place is the wedge BLO-28618 exists to remove.
      //
      // That retry is a DEGRADED outcome, not a success: it clears the edge and
      // leaves the source at `blocked` with nothing unresolved, which is the
      // `blocked_without_blockers` state that re-arms the detector against this
      // same source. Log at `error` and count it, so a silent re-arm cannot
      // hide behind an incremented `blockerRelationsRemoved`.
      restoreSkippedReason = err instanceof Error ? err.message : String(err);
      logger.error(
        { err, issueId: sourceIssue.id, companyId: sourceIssue.companyId, recoveryIssueId: recovery.id },
        "pruned liveness recovery blocker but could not restore source issue status; source left in the blocked_without_blockers trigger state",
      );
      const retried = await issuesSvc.update(sourceIssue.id, { blockedByIssueIds: nextBlockerIds });
      if (!retried) return PRUNE_NOT_APPLICABLE;
      restoreDegraded = true;
    }

    await logActivity(db, {
      companyId: sourceIssue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: null,
      action: "issue.liveness_recovery_blocker_pruned",
      entityType: "issue",
      entityId: sourceIssue.id,
      details: {
        source: "recovery.reconcile_issue_graph_liveness",
        recoveryIssueId: recovery.id,
        recoveryIdentifier: recovery.identifier,
        incidentKey: recovery.originId,
        previousStatus: sourceIssue.status,
        remainingUnresolvedBlockerCount: unresolvedAfterPrune.length,
        restoredSourceStatus,
        restoreSkippedReason,
      },
    });

    return { pruned: true, restoreDegraded };
  }

  async function hasActiveRunForIssueId(companyId: string, issueId: string) {
    const [contextRun, issueRun] = await Promise.all([
      db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            inArray(heartbeatRuns.status, [...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES]),
            sql`(${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}
              OR ${heartbeatRuns.contextSnapshot}->>'taskId' = ${issueId})`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: heartbeatRuns.id })
        .from(issues)
        .innerJoin(heartbeatRuns, eq(issues.executionRunId, heartbeatRuns.id))
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.id, issueId),
            inArray(heartbeatRuns.status, [...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES]),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);
    return Boolean(contextRun || issueRun);
  }

  /**
   * BLO-29601: close open liveness escalations whose originating invariant has stopped
   * holding, before anything spends an agent run adjudicating them.
   *
   * An escalation is minted from a premise ("BLO-x is in review with no action path")
   * and then never re-checked. When the premise clears — the blocker resolves, the
   * assignee wakes, a monitor re-arms — the row stays open and keeps demanding a run to
   * rediscover that there is nothing to do. `retireObsoleteLivenessRecoveryIssues`
   * cannot do this job: it reads the minting view, in which an open escalation
   * suppresses its own subject's finding, so every escalation looks obsolete there and
   * the only thing standing between the backlog and a mass close is its
   * still-wired-as-a-blocker guard.
   *
   * The re-check therefore runs against `escalationBlindFindings`, where escalation
   * -contributed waiting paths are removed and the invariant is evaluated against the
   * graph on its own terms. Premise still present in that set → leave the row alone.
   *
   * Two properties this must preserve, both load-bearing:
   *
   *  - Equality is on the full incident key (company, subject, invariant, leaf), not on
   *    the subject alone. A subject that has moved to a DIFFERENT invariant retires the
   *    old escalation; the mint path then raises the new one through its own suppressors
   *    rather than this pass silently re-scoping a live row.
   *  - The blocker edge comes off the source BEFORE the row is cancelled. Cancelling
   *    first would leave the source blocked behind a cancelled issue, which is itself a
   *    liveness violation (`blocked_by_cancelled_issue`) — trading one dead escalation
   *    for another.
   */
  async function autoResolveStaleLivenessEscalations(
    escalationBlindFindings: IssueLivenessFinding[],
    opts?: { runId?: string | null },
  ) {
    const livePremiseKeys = new Set(
      escalationBlindFindings.map((finding) => finding.incidentKey),
    );
    const openEscalations = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          visibleIssueCondition(),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );

    const result = {
      checked: 0,
      autoResolved: 0,
      premiseStillTrueSkipped: 0,
      unparsableSkipped: 0,
      liveRunSkipped: 0,
      runsReleased: 0,
      blockerRelationsRemoved: 0,
      autoResolvedIssueIds: [] as string[],
    };

    // The set of escalations that survive the premise check, resolved in one pass so the
    // subject lookup below is a single query rather than one per row. Bounded by the
    // backlog size, but this sweep runs on every 30s tick and the backlog it exists to
    // drain is exactly when the row count is highest.
    const staleEscalations = openEscalations.flatMap((escalation) => {
      result.checked += 1;
      const parsed = parseLivenessIncidentKey(escalation.originId);
      // No parsable premise means nothing to re-check. Left for
      // `retireObsoleteLivenessRecoveryIssues`, which has its own disposal path.
      if (!parsed || !escalation.originId) {
        result.unparsableSkipped += 1;
        return [];
      }
      // AC3. The one branch that must not regress: a live incident stays open.
      if (livePremiseKeys.has(escalation.originId)) {
        result.premiseStillTrueSkipped += 1;
        return [];
      }
      return [{ escalation, parsed }];
    });

    const subjectIssueIds = [
      ...new Set(staleEscalations.map(({ parsed }) => parsed.issueId)),
    ];
    const subjectById = new Map(
      subjectIssueIds.length === 0
        ? []
        : (
            await db
              .select({
                id: issues.id,
                companyId: issues.companyId,
                identifier: issues.identifier,
                status: issues.status,
              })
              .from(issues)
              .where(inArray(issues.id, subjectIssueIds))
          ).map((row) => [row.id, row] as const),
    );

    // The cancel below takes the escalation's `blocks` edge off with it, inside the same
    // transaction (`issuesSvc.update` deletes it for this origin kind), so by the time the
    // residual `removeRecoveryBlockerFromSource` runs there is normally nothing left for it
    // to report. Read the wired edges NOW, batched alongside the subject rows above, so
    // `blockerRelationsRemoved` keeps counting what the sweep actually unwired instead of
    // silently reporting zero once the cancel moved ahead of it.
    const wiredBlockerEdgeKey = (escalationId: string, subjectId: string) =>
      `${escalationId}:${subjectId}`;
    const staleEscalationIds = staleEscalations.map(({ escalation }) => escalation.id);
    const wiredBlockerEdges = new Set(
      staleEscalationIds.length === 0
        ? []
        : (
            await db
              .select({
                issueId: issueRelations.issueId,
                relatedIssueId: issueRelations.relatedIssueId,
              })
              .from(issueRelations)
              .where(
                and(
                  inArray(issueRelations.issueId, staleEscalationIds),
                  eq(issueRelations.type, "blocks"),
                ),
              )
          ).map((row) => wiredBlockerEdgeKey(row.issueId, row.relatedIssueId)),
    );

    for (const { escalation, parsed } of staleEscalations) {
      // AC2, and the ordering matters. A dead escalation holding an execution lock
      // strands that run: the issue keeps pointing at it, and
      // `retireObsoleteLivenessRecoveryIssues` refuses to touch a row with an active run,
      // so the lock outlives the premise. Terminal status alone does NOT clear these
      // columns (`issuesSvc.update` leaves executionRunId untouched on done/cancelled),
      // so it has to be released explicitly.
      //
      // But release ONLY when every owner run is reapable, and do it BEFORE the comment
      // and the cancel. A run that is genuinely executing still owns this row: detaching
      // its lock and then cancelling the issue underneath it leaves a live worker writing
      // to a row it no longer holds. Such an escalation is left entirely alone — no
      // comment, no blocker edge removal, no cancel — and the next tick picks it up once
      // the run reaches a terminal status. Skipping is safe because the premise is
      // already false: nothing is lost by resolving it one tick later.
      //
      // Called unconditionally, deliberately NOT gated on the loaded row's lock columns.
      // Those come from `openEscalations`, an unlocked snapshot taken before this loop,
      // and every row processed here costs a comment insert plus two updates — so by the
      // time a late row is reached that snapshot can be well out of date. An agent that
      // checks the escalation out inside that window still reads as unlocked, would skip
      // this guard entirely, and get cancelled underneath its live run: the same defect
      // as releasing a live lock, reached through the snapshot instead of through the
      // predicate. This call re-reads both lock columns and their owner runs FOR UPDATE,
      // so the decision is made on current state. `no_lock` is the cheap answer when
      // there is genuinely no owner.
      //
      // This guard is necessary but NOT sufficient: it commits, so it cannot speak for the
      // window after it returns. The cancel below re-pins the same lock state as a write
      // precondition, which is what actually makes the decision safe.
      {
        const release = await issuesSvc.releaseExecutionLockIfOwnerReapable(escalation.id);
        if (release.outcome === "live_owner_run") {
          result.liveRunSkipped += 1;
          continue;
        }
        if (release.outcome === "released") result.runsReleased += 1;
      }

      // Company-scoped, matching the per-row query this replaced: an incident key names a
      // company, and a subject row from a different one is not this escalation's subject.
      const subject = subjectById.get(parsed.issueId) ?? null;
      const sourceIssue = subject && subject.companyId === parsed.companyId ? subject : null;

      // The cancel goes FIRST, and it is the atomic decision point for the whole row.
      //
      // The guard above closes over its own transaction and commits. That leaves a window
      // between it and this write in which an agent can legitimately check the escalation
      // out: the guard saw no owner, so it did not skip, and the row is now live. Doing the
      // comment and the blocker-edge removal before the cancel meant that window ended with
      // a live worker attached to an issue the sweep had already unwired from its subject
      // and cancelled underneath it — the same defect as force-releasing a live lock, just
      // reached one step later.
      //
      // `expectedCurrent{Checkout,Execution}RunId: null` pins the exact state the guard
      // left behind. Drizzle renders a null expectation as `IS NULL`, and `update` re-emits
      // both into the UPDATE's own WHERE, so under READ COMMITTED a checkout that lands in
      // the window is serialized against this statement and the predicate is re-evaluated
      // against its committed row: zero rows matched, `update` raises 409, and the row is
      // skipped whole — no comment, no edge removal, no cancel. The checkout's own UPDATE is
      // symmetrically a CAS on `status`, so the reverse interleaving fails on its side
      // instead. Either way exactly one of the two wins, and the loser touches nothing.
      //
      // Ordering the cancel ahead of the edge removal reverses the previous
      // edge-before-cancel decision, which existed to avoid leaving the subject blocked
      // behind a cancelled issue. That window is already self-healing: reconciliation drops
      // closed liveness escalations from blocker relations (covered by "removes closed
      // liveness escalations from blocker relations during reconciliation"). The reverse
      // order has no such repair path — an edge removed before a cancel that then loses the
      // CAS leaves a live escalation silently unwired from its subject, with nothing to put
      // it back. And for this origin kind the cancel deletes that edge in its own
      // transaction anyway, so the subject is never observably blocked behind a cancelled
      // row to begin with.
      try {
        await issuesSvc.update(escalation.id, {
          status: "cancelled",
          expectedCurrentCheckoutRunId: null,
          expectedCurrentExecutionRunId: null,
        });
      } catch (error) {
        if (!isExecutionLockPreconditionConflict(error)) throw error;
        // Checked out inside the window. Same disposition as the guard's `live_owner_run`:
        // the premise is already false, so nothing is lost by resolving it a tick later,
        // once that run reaches a terminal status.
        result.liveRunSkipped += 1;
        continue;
      }

      await issuesSvc.addComment(
        escalation.id,
        [
          `${STALE_LIVENESS_ESCALATION_AUTO_RESOLVE_MARKER} premise no longer holds — closing without an agent run.`,
          "",
          `- Invariant: \`${parsed.state}\``,
          `- Subject issue: ${sourceIssue?.identifier ?? parsed.issueId}${
            sourceIssue ? ` (now \`${sourceIssue.status}\`)` : " (no longer visible)"
          }`,
          `- Incident key: \`${escalation.originId}\``,
          "",
          sourceIssue
            ? `Re-evaluated against current state with open liveness escalations excluded as action paths, so this row could not vouch for itself: \`${parsed.state}\` no longer fires for ${sourceIssue.identifier ?? parsed.issueId}. Nothing here needs adjudicating.`
            : "The subject issue is no longer visible, so the invariant has nothing left to hold against.",
        ].join("\n"),
        { runId: opts?.runId ?? null },
      );

      // Residual path: covers the rows the cancel's own edge delete cannot reach — an
      // origin id the escalation-side parser rejects, or a subject in another company.
      // Counted exactly once per escalation: the cancel took the edge, or this did.
      const edgeRemovedByCancel =
        sourceIssue !== null && wiredBlockerEdges.has(wiredBlockerEdgeKey(escalation.id, sourceIssue.id));
      const edgeRemovedByResidual = await removeRecoveryBlockerFromSource(escalation);
      if (edgeRemovedByCancel || edgeRemovedByResidual) {
        result.blockerRelationsRemoved += 1;
      }

      result.autoResolved += 1;
      result.autoResolvedIssueIds.push(escalation.id);
    }

    return result;
  }

  async function retireObsoleteLivenessRecoveryIssues(
    findings: IssueLivenessFinding[],
    opts?: { now?: Date; abandonedAfterMs?: number },
  ) {
    const now = opts?.now ?? new Date();
    const abandonedAfterMs = Math.max(
      0,
      Math.floor(asNumber(opts?.abandonedAfterMs, DEFAULT_LIVENESS_ABANDONED_RECOVERY_MS)),
    );
    // 0 disables the bound rather than retiring everything: the
    // `abandonedAfterMs > 0` guard at the comparison site means a zero restores
    // the pre-BLO-28957 unbounded skip, which is the conservative reading of
    // "turned off".
    const abandonedCutoff = new Date(now.getTime() - abandonedAfterMs);
    const currentIncidentKeys = new Set(findings.map((finding) => finding.incidentKey));
    const currentLeafKeys = new Set(
      findings.map((finding) =>
        livenessRecoveryLeafKey(
          finding.companyId,
          finding.state,
          livenessRecoveryLeafIssueId(finding),
        ),
      ),
    );
    const openRecoveries = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          visibleIssueCondition(),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );
    const result = {
      retired: 0,
      activeSkipped: 0,
      sourceStillOpenSkipped: 0,
      abandonedRetired: 0,
      blockerRelationsRemoved: 0,
      blockerPruneRestoreDegraded: 0,
      retiredIssueIds: [] as string[],
      abandonedRetiredIssueIds: [] as string[],
    };

    for (const recovery of openRecoveries) {
      if (recovery.originId && currentIncidentKeys.has(recovery.originId)) continue;
      const parsed = parseLivenessIncidentKey(recovery.originId);
      if (!parsed) continue;
      if (
        currentLeafKeys.has(
          livenessRecoveryLeafKey(parsed.companyId, parsed.state, parsed.leafIssueId),
        )
      ) {
        continue;
      }
      const sourceIssue = await db
        .select({
          id: issues.id,
          status: issues.status,
        })
        .from(issues)
        .where(and(eq(issues.companyId, parsed.companyId), eq(issues.id, parsed.issueId)))
        .then((rows) => rows[0] ?? null);
      // "Obsolete" here means "no finding in this sweep names this incident" --
      // but an OPEN recovery row suppresses its own finding via
      // `openRecoveryIssues`/`hasExplicitWaitingPath`, so every live row looks
      // obsolete on the very next sweep. What kept them alive was the guard
      // below reading "the source still carries our blocker edge", which was
      // true for essentially every row this loop reaches -- so the guard
      // reduced to "a live row whose source is still open is not retired".
      // BLO-28618 stopped writing that edge, so the intent is now tested
      // directly against the source's status. Without this the detector files a
      // row and cancels it one sweep later, which is worse than the wedge it
      // replaced.
      //
      // BLO-28957 closes that gap, and closes it HERE rather than by loosening
      // suppression, because the retire is the narrower lever: it needs no
      // change to `openRecoveryIssues`, so it cannot under-report a first-time
      // dead end. The skip is now bounded by the ROW's own activity -- a row
      // nobody has touched in `abandonedAfterMs` is abandoned and falls through
      // to the retire below.
      //
      // `lastActivityAt` is the clock, and it is the right one: migration 0076
      // mirrors every `updated_at` bump into it (BEFORE UPDATE trigger) and
      // bumps it on comment insert (AFTER INSERT on `issue_comments`), so any
      // real work on the row -- a status flip, an assignment change, or a human
      // merely commenting -- resets the bound. Nothing in this sweep writes to
      // the recovery row on a non-retiring pass, so the clock is not
      // self-resetting.
      //
      // Safe only because the cooldown now also holds recently-`cancelled`
      // rows. Retiring a row IS the re-file trigger, so on a `done`-only
      // cooldown this bound would have converted an unbounded wedge into an
      // unbounded re-file loop. The two halves are one change.
      const recoveryLastActivityAt = recovery.lastActivityAt ?? recovery.updatedAt;
      const abandoned = abandonedAfterMs > 0 && recoveryLastActivityAt <= abandonedCutoff;
      const sourceStillOpen = Boolean(
        sourceIssue && !["done", "cancelled"].includes(sourceIssue.status),
      );
      if (sourceStillOpen && !abandoned) {
        result.activeSkipped += 1;
        result.sourceStillOpenSkipped += 1;
        continue;
      }
      const prune = await removeRecoveryBlockerFromSource(recovery);
      if (prune.pruned) {
        result.blockerRelationsRemoved += 1;
      }
      if (prune.restoreDegraded) {
        result.blockerPruneRestoreDegraded += 1;
      }
      if (await hasActiveRunForIssueId(recovery.companyId, recovery.id)) {
        result.activeSkipped += 1;
        continue;
      }
      await issuesSvc.update(recovery.id, { status: "cancelled" });
      result.retired += 1;
      result.retiredIssueIds.push(recovery.id);
      if (abandoned && sourceStillOpen) {
        result.abandonedRetired += 1;
        result.abandonedRetiredIssueIds.push(recovery.id);
        await annotateAbandonedLivenessRecovery(recovery, parsed, recoveryLastActivityAt, now);
      }
    }

    return result;
  }

  /**
   * Record WHY a row was retired, on two surfaces that outlive the sweep.
   *
   * This is the answer to "which sources had a recovery row that suppressed them
   * and was never worked", without reading sweep logs:
   *
   *  - an activity row with action `issue.liveness_recovery_abandoned`, keyed to
   *    the SOURCE issue, carrying the incident key and the idle interval. This
   *    is the queryable surface -- issue search covers title and description
   *    only, so a comment alone would not be findable.
   *  - a comment on the retired row carrying
   *    `ABANDONED_LIVENESS_RECOVERY_MARKER`, so anyone who opens the row sees
   *    why it closed rather than an unexplained cancellation.
   *
   * Two ordering constraints, both load-bearing:
   *
   * 1. This runs strictly AFTER the cancel. Commenting bumps the row's
   *    `last_activity_at` (AFTER INSERT trigger on `issue_comments`, migration
   *    0076), so annotate-then-crash would reset the abandonment clock and buy
   *    the row another full bound of silent suppression -- reintroducing the
   *    exact defect this fixes. Cancel-then-crash loses only the annotation.
   * 2. The comment goes on the RECOVERY ROW, never on the source. The
   *    escalation staleness gate reads `lastActivityAt` on the finding's
   *    `recoveryIssue`, which is the leaf -- and the leaf IS the source in the
   *    self-referential dead-end shape. For those findings a "helpful" note on
   *    the source would push it back inside the staleness lookback and delay the
   *    very re-escalation this retire exists to unblock.
   *
   * Neither surface may fail the retirement: the cancel is the part that
   * restores the wake path, so annotation failures are logged and swallowed.
   */
  async function annotateAbandonedLivenessRecovery(
    recovery: typeof issues.$inferSelect,
    parsed: { companyId: string; issueId: string; leafIssueId: string; state: string },
    lastActivityAt: Date,
    now: Date,
  ) {
    const idleMs = Math.max(0, now.getTime() - lastActivityAt.getTime());
    const idleDays = Math.floor(idleMs / (24 * 60 * 60 * 1000));
    logger.warn(
      {
        recoveryIssueId: recovery.id,
        recoveryIdentifier: recovery.identifier,
        sourceIssueId: parsed.issueId,
        leafIssueId: parsed.leafIssueId,
        incidentKey: recovery.originId,
        lastActivityAt: lastActivityAt.toISOString(),
        idleMs,
      },
      "retired abandoned liveness recovery issue so its source can be re-escalated",
    );
    try {
      await logActivity(db, {
        companyId: recovery.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.liveness_recovery_abandoned",
        entityType: "issue",
        entityId: parsed.issueId,
        details: {
          source: "recovery.reconcile_issue_graph_liveness",
          recoveryIssueId: recovery.id,
          recoveryIdentifier: recovery.identifier,
          incidentKey: recovery.originId,
          leafIssueId: parsed.leafIssueId,
          state: parsed.state,
          lastActivityAt: lastActivityAt.toISOString(),
          idleMs,
        },
      });
    } catch (error) {
      logger.warn(
        { err: error, recoveryIssueId: recovery.id },
        "failed to record abandoned liveness recovery activity; retirement itself still applied",
      );
    }
    try {
      await issuesSvc.addComment(
        recovery.id,
        [
          `<!-- ${ABANDONED_LIVENESS_RECOVERY_MARKER} -->`,
          `Retired automatically: this liveness recovery row saw no activity for ${idleDays}d ` +
            `(last activity ${lastActivityAt.toISOString()}).`,
          "",
          `- Source issue: \`${parsed.issueId}\``,
          `- Leaf issue: \`${parsed.leafIssueId}\``,
          `- Finding: \`${parsed.state}\``,
          `- Incident key: \`${recovery.originId ?? "unknown"}\``,
          "",
          "While open, this row suppressed liveness findings for both the source and the leaf, so " +
            "leaving it open indefinitely would have kept the source silently unreportable " +
            "(BLO-28957). Retiring it restores the source's wake path: the finding re-surfaces on " +
            "the next sweep and re-escalates to a fresh owner once the re-escalation cooldown " +
            "expires. Nothing is lost by this cancellation -- if the incident is still live, a " +
            "fresh row is filed.",
        ].join("\n"),
        { runId: null },
        { authorType: "system" },
      );
    } catch (error) {
      logger.warn(
        { err: error, recoveryIssueId: recovery.id },
        "failed to annotate abandoned liveness recovery issue; retirement itself still applied",
      );
    }
  }

  async function retireDoneLivenessRecoveryBlockers() {
    const closedRecoveries = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          visibleIssueCondition(),
          inArray(issues.status, ["done", "cancelled"]),
          // Only recoveries still blocking something can prune; without this the
          // pass re-walks every closed recovery ever minted, 2 queries each (BLO-56185).
          sql`exists (select 1 from ${issueRelations} where ${issueRelations.companyId} = ${issues.companyId} and ${issueRelations.issueId} = ${issues.id} and ${issueRelations.type} = 'blocks')`,
        ),
      );

    let blockerRelationsRemoved = 0;
    let blockerPruneRestoreDegraded = 0;
    for (const recovery of closedRecoveries) {
      const prune = await removeRecoveryBlockerFromSource(recovery);
      if (prune.pruned) {
        blockerRelationsRemoved += 1;
      }
      if (prune.restoreDegraded) {
        blockerPruneRestoreDegraded += 1;
      }
    }

    return { blockerRelationsRemoved, blockerPruneRestoreDegraded };
  }

  function normalizeIssueGraphLivenessAutoRecoveryLookbackHours(raw: unknown) {
    const numeric = Math.floor(asNumber(raw, DEFAULT_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS));
    return Math.min(
      MAX_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS,
      Math.max(MIN_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS, numeric),
    );
  }

  function livenessDependencyIssueKey(companyId: string, issueId: string) {
    return `${companyId}:${issueId}`;
  }

  /**
   * Load `lastActivityAt` for every recoveryIssue referenced by the
   * findings (and, defensively, every dependency hop). Used by the
   * staleness gate to decide which findings have been silently stuck
   * long enough to escalate.
   *
   * Pre-2026-05-06 RCA this loaded `updatedAt` for dependencyPath entries
   * only and the gate REQUIRED activity within the lookback window --
   * which silently quarantined any finding whose recoveryIssue wasn't
   * also a dependency, and any finding whose entire chain went quiet for
   * longer than 24h. We now key off the recoveryIssue itself, with
   * `lastActivityAt` (status flips, comments, assignment changes) as the
   * primary clock so that pure-metadata writes don't reset staleness.
   */
  async function loadLivenessRecoveryIssueLastActivityByKey(findings: IssueLivenessFinding[]) {
    const issueIds = [
      ...new Set(
        findings.flatMap((finding) => [
          finding.recoveryIssueId,
          ...finding.dependencyPath.map((entry) => entry.issueId),
        ]),
      ),
    ];
    if (issueIds.length === 0) return new Map<string, Date>();
    const rows = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        lastActivityAt: issues.lastActivityAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(inArray(issues.id, issueIds));
    return new Map(rows.map((row) => [
      livenessDependencyIssueKey(row.companyId, row.id),
      row.lastActivityAt ?? row.updatedAt,
    ]));
  }

  function recoveryIssueLastActivityForFinding(
    finding: IssueLivenessFinding,
    activityByIssueKey: Map<string, Date>,
  ) {
    const directKey = livenessDependencyIssueKey(finding.companyId, finding.recoveryIssueId);
    const directHit = activityByIssueKey.get(directKey);
    if (directHit) return directHit;
    // Fallback: walk dependency hops and take the OLDEST observed
    // activity. The gate logic below escalates when this is older than
    // the staleness threshold; using the oldest dep ensures we don't
    // refuse to escalate just because some dep upstream got touched
    // recently.
    const dependencyIssueIds = [...new Set(finding.dependencyPath.map((entry) => entry.issueId))];
    if (dependencyIssueIds.length === 0) return null;
    const timestamps = dependencyIssueIds
      .map((issueId) => activityByIssueKey.get(livenessDependencyIssueKey(finding.companyId, issueId)))
      .filter((timestamp): timestamp is Date => Boolean(timestamp));
    if (timestamps.length === 0) return null;
    return timestamps.reduce((oldest, current) => (current < oldest ? current : oldest), timestamps[0]!);
  }

  /**
   * Inverted from the original "is the finding's dependency activity
   * within the lookback window?" gate. The recoveryIssue must be STALE
   * for at least `staleThresholdMs` to qualify for auto-recovery --
   * recently-touched issues aren't yet stuck (operator may still be
   * acting on them), and the longer-since-touched the finding is, the
   * more it deserves escalation.
   */
  function isLivenessFindingStaleEnoughForEscalation(
    finding: IssueLivenessFinding,
    staleAt: Date,
    activityByIssueKey: Map<string, Date>,
  ) {
    const lastActivityAt = recoveryIssueLastActivityForFinding(finding, activityByIssueKey);
    // No activity record at all -> definitely stale (defensive: an issue
    // missing from the activity map is either deleted or pre-dates the
    // lastActivityAt column backfill; either way escalation is safe and
    // the finding-suppression elsewhere will dedupe duplicates).
    if (!lastActivityAt) return true;
    return lastActivityAt <= staleAt;
  }

  /**
   * The two re-escalation suppression windows, normalized once (BLO-27676
   * review). Read by BOTH the preview and the run: they are paired operator
   * endpoints, so a default that drifts between them makes the preview describe
   * a run nobody can trigger. Sharing the normalization is what keeps
   * `recoverableFindings` and `escalationsCreated` answerable from one rule.
   */
  function normalizeLivenessSuppressionWindows(opts?: {
    reescalationCooldownMs?: number;
    unchangedTargetSuppressionMs?: number;
  }) {
    return {
      reescalationCooldownMs: Math.max(
        0,
        Math.floor(
          asNumber(opts?.reescalationCooldownMs, DEFAULT_LIVENESS_REESCALATION_COOLDOWN_MS),
        ),
      ),
      unchangedTargetSuppressionMs: Math.max(
        0,
        Math.floor(
          asNumber(
            opts?.unchangedTargetSuppressionMs,
            DEFAULT_LIVENESS_UNCHANGED_TARGET_SUPPRESSION_MS,
          ),
        ),
      ),
    };
  }

  async function buildIssueGraphLivenessAutoRecoveryPreview(
    opts?: {
      lookbackHours?: number;
      now?: Date;
      // Same knobs the run takes, for the same reason: an operator who previews
      // with the documented rollback lever must see the run that lever produces.
      reescalationCooldownMs?: number;
      unchangedTargetSuppressionMs?: number;
    },
  ): Promise<IssueGraphLivenessAutoRecoveryPreview> {
    const now = opts?.now ?? new Date();
    const lookbackHours = normalizeIssueGraphLivenessAutoRecoveryLookbackHours(opts?.lookbackHours);
    const { reescalationCooldownMs, unchangedTargetSuppressionMs } =
      normalizeLivenessSuppressionWindows(opts);
    // `lookbackHours` is now a min-staleness threshold (post-2026-05-06
    // RCA gate inversion). A finding is escalation-eligible when its
    // recoveryIssue hasn't seen meaningful activity since this cutoff.
    const staleAt = new Date(now.getTime() - lookbackHours * 60 * 60 * 1000);
    const findings = await collectIssueGraphLivenessFindings();
    const activityByIssueKey = await loadLivenessRecoveryIssueLastActivityByKey(findings);
    const issueIds = [...new Set(findings.map((finding) => finding.recoveryIssueId))];
    const recoveryRows = issueIds.length > 0
      ? await db
        .select({ id: issues.id, identifier: issues.identifier, title: issues.title })
        .from(issues)
        .where(inArray(issues.id, issueIds))
      : [];
    const recoveryById = new Map(recoveryRows.map((row) => [row.id, row]));
    const items: IssueGraphLivenessAutoRecoveryPreviewItem[] = [];
    let skippedNotYetStale = 0;
    let skippedReescalationCooldown = 0;
    let skippedUnchangedTarget = 0;

    for (const finding of findings) {
      const lastActivityAt = recoveryIssueLastActivityForFinding(finding, activityByIssueKey);
      if (!isLivenessFindingStaleEnoughForEscalation(finding, staleAt, activityByIssueKey)) {
        skippedNotYetStale += 1;
        continue;
      }
      // Apply the same re-escalation suppressors the run applies (BLO-27676
      // review). Without this the preview counts every stale finding while the
      // run creates only the unsuppressed ones, and the operator surface states
      // the difference as a promise -- the confirm dialog's button is literally
      // labelled "Enable and create {recoverableFindings}"
      // (`ui/src/pages/InstanceExperimentalSettings.tsx`). The divergence
      // pre-dates BLO-27676 but its magnitude did not: the cooldown alone could
      // only over-report on findings resolved within the last hour, whereas the
      // target-state gate spans 7d and selects exactly the population an
      // operator previews -- leaves already reported once and since quiet. The
      // steady state was a preview listing n and a run creating zero.
      //
      // Cost is one indexed `select` per stale finding, plus a leaf read only
      // for findings that reach the target-state branch -- the same per-finding
      // cost the run already pays, on a read-only operator-triggered endpoint.
      // Note this calls the suppressor DIRECTLY rather than going through
      // `createIssueGraphLivenessEscalation`, which is also what keeps the
      // preview out of the audit log (BLO-29761 AC5): the
      // `issue.harness_liveness_escalation_suppressed` write lives in that
      // function, not in the suppressor, so a preview reproduces the run's
      // decisions without writing a row that would make a read-only operator
      // preview indistinguishable from an actual run. Pinned by "does not write
      // suppression activity rows from the operator preview". Keep the write on
      // the creation path if these two are ever unified.
      const suppressed = await findSuppressingResolvedLivenessRecoveryIssue(
        finding,
        now,
        reescalationCooldownMs,
        unchangedTargetSuppressionMs,
      );
      if (suppressed) {
        skippedReescalationCooldown += 1;
        if (suppressed.reason === "unchanged_target") skippedUnchangedTarget += 1;
        continue;
      }
      const recoveryIssue = recoveryById.get(finding.recoveryIssueId);
      items.push({
        issueId: finding.issueId,
        identifier: finding.identifier,
        title: finding.dependencyPath[0]?.title ?? finding.identifier ?? finding.issueId,
        state: finding.state,
        severity: finding.severity,
        reason: finding.reason,
        recoveryIssueId: finding.recoveryIssueId,
        recoveryIdentifier: recoveryIssue?.identifier ?? null,
        recoveryTitle: recoveryIssue?.title ?? null,
        recommendedOwnerAgentId: finding.recommendedOwnerAgentId,
        incidentKey: finding.incidentKey,
        latestDependencyUpdatedAt: lastActivityAt?.toISOString() ?? null,
        dependencyPath: finding.dependencyPath,
      });
    }

    return {
      lookbackHours,
      cutoff: staleAt.toISOString(),
      generatedAt: now.toISOString(),
      findings: findings.length,
      recoverableFindings: items.length,
      skippedOutsideLookback: skippedNotYetStale,
      // Named to match the run's counters so the two responses compare
      // field-for-field.
      //
      // Residual divergence, deliberately not modelled here. This list is
      // complete as of this head rather than illustrative -- it is what a reader
      // deciding "is this preview/run gap known or new?" will trust, so it
      // enumerates every exit in `createIssueGraphLivenessEscalation` that
      // CREATES NO ROW and that the preview does not reproduce. Selected by
      // outcome rather than by position, because a reader checking that question
      // cares whether a row appeared, not whether the exit happened before or
      // after the INSERT was attempted:
      //
      //   1. source issue vanished, or crossed companies since collection
      //   2. automatic recovery suppressed by a pause hold
      //   3. recovery issue vanished since collection
      //   4. an OPEN escalation already exists (returns `existing`)
      //   5. no resolvable owner agent
      //   6. a concurrent run won the unique-violation race: the INSERT throws,
      //      the conflict resolves to the racing row, and it returns `existing`
      //      (the `catch` on `isUniqueLivenessRecoveryConflict` below). This is
      //      (4) reached one step later, and is the reason the list is scoped by
      //      outcome -- under a "pre-creation exits" scope it would be excluded
      //      on a technicality while still producing the divergence the note
      //      exists to account for.
      //
      // All six are pre-existing and unchanged in magnitude by BLO-27676,
      // unlike the two suppressors above -- which is why they are recorded here
      // rather than replicated. (4) and (6) are additionally rare by
      // construction: an open escalation contributes a waiting path for its own
      // leaf, so the finding is usually not collected at all.
      //
      // One attribution nuance, not a count difference: when a finding has BOTH
      // an open escalation and a resolved `done` one, the run books it to
      // `existingEscalations` (its `existing` check at the `findOpenLiveness*`
      // call above precedes its suppressor call) while the preview books it to
      // `skippedReescalationCooldown`. Neither creates a row, so
      // `recoverableFindings == escalationsCreated` still holds.
      skippedReescalationCooldown,
      skippedUnchangedTarget,
      // Echo the resolved windows so the operator surface can state the bounds
      // rather than hardcoding them. Both suppressors expire, and a dialog that
      // says "will not be re-raised" unqualified asserts the unbounded
      // behaviour the ceiling was added to remove -- the same
      // surface-promises-what-the-run-won't-do defect this PR round exists to
      // close (BLO-27676 review). These are the values this preview used, so
      // the string stays true under a tuned constant or an overridden knob.
      reescalationCooldownMs,
      unchangedTargetSuppressionMs,
      items,
    };
  }

  async function resolveEscalationOwnerAgentId(
    finding: IssueLivenessFinding,
    issue: typeof issues.$inferSelect,
  ) {
    const detailedCandidates = finding.recommendedOwnerCandidates.length > 0
      ? finding.recommendedOwnerCandidates
      : finding.recommendedOwnerCandidateAgentIds.map((agentId) => ({
        agentId,
        reason: "ordered_invokable_fallback" as const,
        sourceIssueId: finding.recoveryIssueId,
      }));
    const seenCandidates = new Set<string>();
    const candidates = detailedCandidates.filter((candidate) => {
      if (seenCandidates.has(candidate.agentId)) return false;
      seenCandidates.add(candidate.agentId);
      return true;
    });
    const budgetBlockedCandidateAgentIds: string[] = [];

    for (const candidate of candidates) {
      const budgetBlock = await budgets.getInvocationBlock(issue.companyId, candidate.agentId, {
        issueId: issue.id,
        projectId: issue.projectId,
      });
      if (!budgetBlock) {
        return {
          agentId: candidate.agentId,
          reason: candidate.reason,
          sourceIssueId: candidate.sourceIssueId,
          candidateAgentIds: candidates.map((entry) => entry.agentId),
          candidateReasons: candidates.map((entry) => ({
            agentId: entry.agentId,
            reason: entry.reason,
            sourceIssueId: entry.sourceIssueId,
          })),
          budgetBlockedCandidateAgentIds,
        };
      }
      budgetBlockedCandidateAgentIds.push(candidate.agentId);
    }

    return null;
  }

  function shouldReuseRecoveryExecutionWorkspace(input: {
    finding: IssueLivenessFinding;
    recoveryIssue: typeof issues.$inferSelect;
    ownerAgentId: string;
  }) {
    if (input.finding.recoveryIssueId === input.finding.issueId) return false;
    return input.recoveryIssue.assigneeAgentId === input.ownerAgentId;
  }

  /**
   * Persists the decision NOT to file a liveness escalation (BLO-29761).
   *
   * The filing path writes `issue.harness_liveness_escalation_created`; the
   * suppression path used to write nothing at all, so an operator could not
   * tell "suppressed by history" from "never detected", and suppression
   * effectiveness could only be inferred by parsing row titles -- the exact
   * method that produced this issue's own false 470/496 census.
   *
   * ## Why this is deduped rather than written per evaluation
   *
   * A suppressed finding is not evaluated once. Nothing about it changes, so
   * the detector re-collects it and the suppressor re-suppresses it on EVERY
   * sweep, and the sweep is the heartbeat scheduler tick --
   * `config.heartbeatSchedulerIntervalMs`, default 30s (`server/src/config.ts`).
   * That is 2,880 evaluations per incident per day, held for up to the 7d
   * `unchanged_target` ceiling: ~20k rows for ONE incident, times the ~400
   * resolved escalations currently inside that window, on both `paperclip-api`
   * replicas. Logging per evaluation would add ~1M activity rows/day and make
   * the log it exists to clarify unreadable.
   *
   * So the unit of record is the DECISION, not the evaluation:
   * `(incidentKey, reason, suppressedByIssueId)`. That triple is
   * once-per-lifetime by construction rather than merely coarse --
   * `resolvedAtMs` only recedes and leaf activity only advances, so once a
   * given prior row stops suppressing under a given reason it cannot resume
   * under that same pair. A `cooldown` -> `unchanged_target` handover, a
   * different prior row, or a re-file after the ceiling each produce a new
   * triple and so a new row. Nothing countable is lost; the per-sweep
   * evaluation count remains available as the run's `skippedReescalationCooldown`
   * / `skippedUnchangedTarget` counters.
   *
   * Dedupe reads `activity_log` rather than an in-process cache deliberately:
   * an in-memory Set would double-write on every sweep from the second API
   * replica and re-write the whole working set after each deploy, neither of
   * which a shared table does. The lookup is served by
   * `activity_log_entity_type_id_idx` on `(entity_type, entity_id)` and scans
   * only one issue's activity, which is a rounding error next to the two issue
   * reads the suppressor itself already pays per finding.
   *
   * This is check-then-insert, not an upsert, so two replicas that evaluate the
   * same finding inside the same instant can both miss and both write. That is
   * a bounded, one-off duplicate on a first-observation edge rather than the
   * per-sweep duplication an in-memory cache would produce, and the row carries
   * `suppressionKey` so a counting query can `count(distinct ...)` past it. A
   * unique index would close it outright, but not for free: `activity_log` is
   * an append-only audit table with no unique constraint anywhere in its
   * schema, and adding a partial one for a best-effort observability row would
   * let a duplicate key abort a write path that must never affect the sweep.
   *
   * This is best-effort observability. It must never be able to change a
   * suppression decision or fail a sweep, so the caller ignores its result and
   * it swallows its own errors.
   */
  async function logLivenessSuppressionDecision(input: {
    finding: IssueLivenessFinding;
    sourceIssue: typeof issues.$inferSelect;
    runId?: string | null;
    reason: LivenessSuppressionReason;
    suppressedBy: { id: string; identifier: string | null; status: string };
    resolvedAtMs?: number | null;
  }) {
    try {
      const suppressionKey = [input.finding.incidentKey, input.reason, input.suppressedBy.id].join("|");
      const already = await db
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, input.sourceIssue.companyId),
            eq(activityLog.entityType, "issue"),
            eq(activityLog.entityId, input.sourceIssue.id),
            eq(activityLog.action, "issue.harness_liveness_escalation_suppressed"),
            sql`${activityLog.details}->>'suppressionKey' = ${suppressionKey}`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (already) return;

      await logActivity(db, {
        companyId: input.sourceIssue.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: input.runId ?? null,
        action: "issue.harness_liveness_escalation_suppressed",
        entityType: "issue",
        entityId: input.sourceIssue.id,
        details: {
          source: "recovery.reconcile_issue_graph_liveness",
          // Stable dedupe identity for the read above. Also the natural GROUP BY
          // for "count suppressions in a period" without touching row titles.
          suppressionKey,
          incidentKey: input.finding.incidentKey,
          // `existing_open` = an OPEN row already owns this incident.
          // `cooldown` / `unchanged_target` = a RESOLVED row suppressed it.
          // One action with a reason discriminator, rather than two actions, so
          // a period count is one filter and the split is one GROUP BY.
          reason: input.reason,
          suppressedByIssueId: input.suppressedBy.id,
          suppressedByIdentifier: input.suppressedBy.identifier,
          // Required by BLO-29761's amended AC: once BLO-29838 lets `cancelled`
          // rows suppress, this is the only field that distinguishes a
          // suppression sourced from a cancel from one sourced from a close.
          suppressedByStatus: input.suppressedBy.status,
          suppressedByResolvedAt:
            input.resolvedAtMs != null ? new Date(input.resolvedAtMs).toISOString() : null,
          findingState: input.finding.state,
          leafIssueId: livenessRecoveryLeafIssueId(input.finding),
          sourceIssueId: input.sourceIssue.id,
          sourceIdentifier: input.sourceIssue.identifier,
          recoveryIssueId: input.finding.recoveryIssueId,
        },
      });
    } catch (err) {
      // Observability must not be able to break the sweep it observes.
      logger.warn(
        { err, incidentKey: input.finding.incidentKey, reason: input.reason },
        "failed to log liveness escalation suppression decision",
      );
    }
  }

  /**
   * Files the "Unblock liveness incident for X" row for a finding.
   *
   * Deliberately does NOT add the escalation to the source's blocker set, and
   * does NOT flip the source to `blocked` (BLO-28618). Doing either wedged the
   * very issue the escalation was meant to rescue: the source acquired a
   * fabricated dependency nobody would ever work, so it could not resolve even
   * once its real gate cleared -- and when the escalation was later closed or
   * cancelled the source dropped back into a detector-triggering state, which
   * made the sweep self-sustaining (240 of 500 sampled rows were re-files).
   *
   * Suppression does not need the edge. `openRecoveryIssues` is derived from
   * `originKind` + the parsed incident key, so an open escalation already
   * satisfies `hasExplicitWaitingPath` for both the source and the leaf. The
   * source learns about the escalation through the comment below instead.
   */
  async function createIssueGraphLivenessEscalation(input: {
    finding: IssueLivenessFinding;
    runId?: string | null;
    now: Date;
    reescalationCooldownMs: number;
    unchangedTargetSuppressionMs: number;
  }) {
    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, input.finding.issueId))
      .then((rows) => rows[0] ?? null);
    if (!issue || issue.companyId !== input.finding.companyId) return { kind: "skipped" as const };
    if (await isAutomaticRecoverySuppressedByPauseHold(db, issue.companyId, issue.id, treeControlSvc)) {
      return { kind: "skipped" as const };
    }

    const recoveryIssue = await db
      .select()
      .from(issues)
      .where(and(eq(issues.id, input.finding.recoveryIssueId), eq(issues.companyId, issue.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!recoveryIssue) return { kind: "skipped" as const };

    const existing =
      await findOpenLivenessEscalation(issue.companyId, input.finding.incidentKey) ??
      await findOpenLivenessRecoveryIssueForLeaf(input.finding);
    if (existing) {
      await logLivenessSuppressionDecision({
        finding: input.finding,
        sourceIssue: issue,
        runId: input.runId,
        reason: "existing_open",
        suppressedBy: { id: existing.id, identifier: existing.identifier, status: existing.status },
      });
      return { kind: "existing" as const, escalationIssueId: existing.id };
    }
    const suppressed = await findSuppressingResolvedLivenessRecoveryIssue(
      input.finding,
      input.now,
      input.reescalationCooldownMs,
      input.unchangedTargetSuppressionMs,
    );
    if (suppressed) {
      await logLivenessSuppressionDecision({
        finding: input.finding,
        sourceIssue: issue,
        runId: input.runId,
        reason: suppressed.reason,
        suppressedBy: {
          id: suppressed.id,
          identifier: suppressed.identifier,
          status: suppressed.status,
        },
        resolvedAtMs: suppressed.resolvedAtMs,
      });
      return { kind: "suppressed" as const, reason: suppressed.reason };
    }

    const ownerSelection = await resolveEscalationOwnerAgentId(input.finding, recoveryIssue);
    if (!ownerSelection) return { kind: "skipped" as const };
    const reuseRecoveryExecutionWorkspace = shouldReuseRecoveryExecutionWorkspace({
      finding: input.finding,
      recoveryIssue,
      ownerAgentId: ownerSelection.agentId,
    });

    let escalation: Awaited<ReturnType<typeof issuesSvc.create>>;
    try {
      escalation = await issuesSvc.create(issue.companyId, {
        title: `Unblock liveness incident for ${issue.identifier ?? issue.id}`,
        description: buildLivenessEscalationDescription(input.finding),
        status: "todo",
        priority: "high",
        parentId: recoveryIssue.id,
        projectId: recoveryIssue.projectId,
        goalId: recoveryIssue.goalId,
        assigneeAgentId: ownerSelection.agentId,
        assigneeAdapterOverrides: recoveryAssigneeAdapterOverrides("status_only"),
        originKind: RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation,
        originId: input.finding.incidentKey,
        originFingerprint: livenessRecoveryLeafFingerprint(input.finding),
        billingCode: recoveryIssue.billingCode,
        ...(reuseRecoveryExecutionWorkspace
          ? { inheritExecutionWorkspaceFromIssueId: recoveryIssue.id }
          : {
            executionWorkspaceId: null,
            executionWorkspacePreference: null,
            executionWorkspaceSettings: null,
          }),
      });
    } catch (error) {
      if (!isUniqueLivenessRecoveryConflict(error)) throw error;
      const raced =
        await findOpenLivenessEscalation(issue.companyId, input.finding.incidentKey) ??
        await findOpenLivenessRecoveryIssueForLeaf(input.finding);
      if (!raced) throw error;
      // Same suppression shape as the pre-insert `existing` branch above: a
      // concurrent sweep won the unique index, so this finding produced no row.
      // The winner logs `created`; this side logs why it stood down.
      await logLivenessSuppressionDecision({
        finding: input.finding,
        sourceIssue: issue,
        runId: input.runId,
        reason: "existing_open",
        suppressedBy: { id: raced.id, identifier: raced.identifier, status: raced.status },
      });
      return { kind: "existing" as const, escalationIssueId: raced.id };
    }

    await issuesSvc.addComment(
      issue.id,
      buildLivenessOriginalIssueComment(input.finding, escalation),
      { runId: input.runId ?? null },
    );

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: ownerSelection.agentId,
      runId: input.runId ?? null,
      action: "issue.harness_liveness_escalation_created",
      entityType: "issue",
      entityId: escalation.id,
      details: {
        source: "recovery.reconcile_issue_graph_liveness",
        incidentKey: input.finding.incidentKey,
        findingState: input.finding.state,
        sourceIssueId: issue.id,
        sourceIdentifier: issue.identifier,
        recoveryIssueId: recoveryIssue.id,
        recoveryIdentifier: recoveryIssue.identifier,
        escalationIssueId: escalation.id,
        escalationIdentifier: escalation.identifier,
        dependencyPath: input.finding.dependencyPath,
        ownerSelection: {
          selectedAgentId: ownerSelection.agentId,
          selectedReason: ownerSelection.reason,
          selectedSourceIssueId: ownerSelection.sourceIssueId,
          candidateAgentIds: ownerSelection.candidateAgentIds,
          candidateReasons: ownerSelection.candidateReasons,
          budgetBlockedCandidateAgentIds: ownerSelection.budgetBlockedCandidateAgentIds,
        },
        workspaceSelection: {
          reuseRecoveryExecutionWorkspace,
          inheritedExecutionWorkspaceFromIssueId: reuseRecoveryExecutionWorkspace ? recoveryIssue.id : null,
          projectWorkspaceSourceIssueId: recoveryIssue.id,
        },
      },
    });

    const wake = await deps.enqueueWakeup(ownerSelection.agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: withRecoveryModelProfileHint({
        issueId: escalation.id,
        sourceIssueId: issue.id,
        recoveryIssueId: recoveryIssue.id,
        incidentKey: input.finding.incidentKey,
      }, "status_only"),
      requestedByActorType: "system",
      requestedByActorId: null,
      contextSnapshot: withRecoveryModelProfileHint({
        issueId: escalation.id,
        taskId: escalation.id,
        wakeReason: "issue_assigned",
        source: RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation,
        sourceIssueId: issue.id,
        recoveryIssueId: recoveryIssue.id,
        incidentKey: input.finding.incidentKey,
      }, "status_only"),
    });

    logger.warn({
      incidentKey: input.finding.incidentKey,
      findingState: input.finding.state,
      sourceIssueId: issue.id,
      recoveryIssueId: recoveryIssue.id,
      escalationIssueId: escalation.id,
      ownerAgentId: ownerSelection.agentId,
      ownerSelectionReason: ownerSelection.reason,
      wakeupRunId: wake?.id ?? null,
    }, "created issue graph liveness escalation");

    return { kind: "created" as const, escalationIssueId: escalation.id };
  }

  async function reconcileResolvedDependencyWakeBackstopImpl(opts?: ResolvedDependencyWakeBackstopOptions) {
    const result = {
      checked: 0,
      healed: 0,
      existingWakeSkipped: 0,
      livePathSkipped: 0,
      interactionSkipped: 0,
      pauseHoldSkipped: 0,
      notReadySkipped: 0,
      candidateLimitSkipped: 0,
      deferredOrFailed: 0,
      enqueueFailed: 0,
      issueIds: [] as string[],
    };

    const source = opts?.source ?? "issue_graph_liveness.backstop";
    const requestedByActorId = source === "workspace.finalize"
      ? "heartbeat_finalize"
      : "issue_graph_liveness_backstop";
    const payloadBackstop = source === "workspace.finalize"
      ? "workspace_finalize_reconciliation"
      : "issue_graph_liveness_reconciliation";
    const useCursor = !opts?.blockerIssueId;
    const candidateLimit = Math.max(
      1,
      Math.floor(asNumber(opts?.limit, RESOLVED_DEPENDENCY_WAKE_BACKSTOP_CANDIDATE_LIMIT)),
    );

    const queryCandidates = (afterIssueId: string | null) => {
      const filters = [
        eq(issues.status, "blocked"),
        visibleIssueCondition(),
        sql`${issues.assigneeAgentId} is not null`,
      ];
      if (opts?.companyId) filters.push(eq(issues.companyId, opts.companyId));
      if (afterIssueId) filters.push(gt(issues.id, afterIssueId));

      if (opts?.blockerIssueId) {
        filters.push(
          eq(issueRelations.companyId, issues.companyId),
          eq(issueRelations.type, "blocks"),
          eq(issueRelations.issueId, opts.blockerIssueId),
          eq(issueRelations.relatedIssueId, issues.id),
        );
        return db
          .select({
            id: issues.id,
            companyId: issues.companyId,
            identifier: issues.identifier,
            assigneeAgentId: issues.assigneeAgentId,
            totalCount: sql<number>`count(*) over()::int`,
          })
          .from(issueRelations)
          .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
          .where(and(...filters))
          .orderBy(asc(issues.id))
          .limit(candidateLimit);
      }

      return db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          identifier: issues.identifier,
          assigneeAgentId: issues.assigneeAgentId,
          totalCount: sql<number>`count(*) over()::int`,
        })
        .from(issues)
        .where(and(...filters))
        .orderBy(asc(issues.id))
        .limit(candidateLimit);
    };

    const cursorKey = backstopSweepCursorKey(source, opts?.companyId);
    const cursorBeforeQuery = useCursor ? await readBackstopSweepCursor(cursorKey) : null;
    let cursorWasReset = false;
    let candidateRows = await queryCandidates(cursorBeforeQuery);
    if (useCursor && candidateRows.length === 0 && cursorBeforeQuery) {
      cursorWasReset = true;
      candidateRows = await queryCandidates(null);
    }
    const totalCandidateCount = candidateRows[0]?.totalCount ?? 0;
    const candidates = candidateRows.map(({ totalCount: _totalCount, ...candidate }) => candidate);
    result.checked = candidates.length;
    result.candidateLimitSkipped = Math.max(0, totalCandidateCount - candidates.length);
    if (source !== "workspace.finalize") {
      setBackstopDeferredCandidates("issue_graph_liveness.backstop", result.candidateLimitSkipped);
    }
    const lastCandidate = candidates[candidates.length - 1] ?? null;
    // Null on the tail tick, which is what makes the next tick start a fresh rotation at the
    // head. Persisted rather than held in a closure so the rotation survives the process.
    const nextCursor = result.candidateLimitSkipped > 0 && lastCandidate ? lastCandidate.id : null;
    if (result.candidateLimitSkipped > 0) {
      logger.warn(
        {
          processed: candidates.length,
          // Rows remaining BEYOND this page, i.e. deferred to the next tick of
          // this rotating sweep -- not dropped. `count(*) over()` is evaluated
          // after the cursor predicate, so this shrinks by `limit` each tick
          // until the sweep-completion tick logs below.
          deferredToNextTick: result.candidateLimitSkipped,
          skipped: result.candidateLimitSkipped,
          limit: candidateLimit,
          nextCursor: useCursor ? nextCursor : null,
          source,
          blockerIssueId: opts?.blockerIssueId ?? null,
        },
        "issue graph liveness backstop deferred resolved dependency wake candidates past page limit",
      );
    } else if (backstopSweepCompletionPath({
      useCursor,
      cursorBeforeQuery,
      cursorWasReset,
      candidateLimitSkipped: result.candidateLimitSkipped,
    })) {
      // Sweep-completion signal (BLO-29722). Without this line the drain tick is
      // silent, so a healthy rotating sweep and a permanently starved tail emit
      // byte-identical logs -- only the WARN above, forever, at a pinned cursor.
      // That ambiguity is what made this loop read as starving ~939 candidates
      // when it was in fact completing a 3-page sweep every ~75s. An operator
      // (or an alert) can now assert that this line appears at least once per
      // sweep interval; its absence, with the WARN still firing, is the real
      // starvation signature.
      logger.info(
        {
          processed: candidates.length,
          limit: candidateLimit,
          sweptFromCursor: cursorBeforeQuery,
          completionPath: cursorWasReset ? "cursor_wrap" : "page_drained",
          source,
        },
        "issue graph liveness backstop completed resolved dependency wake candidate sweep",
      );
    }

    const candidatesByCompany = new Map<string, typeof candidates>();
    for (const candidate of candidates) {
      const companyCandidates = candidatesByCompany.get(candidate.companyId) ?? [];
      companyCandidates.push(candidate);
      candidatesByCompany.set(candidate.companyId, companyCandidates);
    }

    await deps.beforeBackstopCandidateLoopForTest?.();

    for (const [companyId, companyCandidates] of candidatesByCompany.entries()) {
      const readinessMap = await issuesSvc.listDependencyReadiness(
        companyId,
        companyCandidates.map((candidate) => candidate.id),
      );

      for (const candidate of companyCandidates) {
        const agentId = candidate.assigneeAgentId;
        if (!agentId) continue;

        const readiness = readinessMap.get(candidate.id);
        const resolvedBlockerIssueId = readiness?.blockerIssueIds[0] ?? null;
        if (
          !readiness ||
          !readiness.isDependencyReady ||
          readiness.blockerIssueIds.length === 0 ||
          !resolvedBlockerIssueId
        ) {
          result.notReadySkipped += 1;
          continue;
        }

        const idempotencyKeys = readiness.blockerIssueIds.map((blockerIssueId) =>
          buildIssueBlockersResolvedWakeIdempotencyKey({
            dependentIssueId: candidate.id,
            resolvedBlockerIssueId: blockerIssueId,
          })
        );
        const idempotencyKey = buildIssueBlockersResolvedWakeIdempotencyKey({
          dependentIssueId: candidate.id,
          resolvedBlockerIssueId,
        });
        const existingWake = await findExistingIssueBlockersResolvedWakeForAnyKey(db, {
          companyId,
          idempotencyKeys,
        });
        if (existingWake) {
          result.existingWakeSkipped += 1;
          continue;
        }

        if (
          await hasActiveExecutionPath(companyId, candidate.id, agentId) ||
          await hasQueuedIssueWake(companyId, candidate.id, agentId)
        ) {
          result.livePathSkipped += 1;
          continue;
        }

        if (await hasPendingWakeInteraction(companyId, candidate.id)) {
          result.interactionSkipped += 1;
          continue;
        }

        if (await isAutomaticRecoverySuppressedByPauseHold(db, companyId, candidate.id, treeControlSvc)) {
          result.pauseHoldSkipped += 1;
          continue;
        }

        try {
          const wake = await deps.enqueueWakeup(agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
            payload: {
              issueId: candidate.id,
              resolvedBlockerIssueId,
              blockerIssueIds: readiness.blockerIssueIds,
              backstop: payloadBackstop,
            },
            idempotencyKey,
            requestedByActorType: "system",
            requestedByActorId,
            contextSnapshot: {
              issueId: candidate.id,
              taskId: candidate.id,
              wakeReason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
              source,
              resolvedBlockerIssueId,
              blockerIssueIds: readiness.blockerIssueIds,
            },
          });
          if (!wake) {
            // enqueueWakeup returns null for normal deferred/skipped paths
            // such as disabled wake-on-demand or concurrency gating. That is
            // not an enqueue error, but the backstop still did not heal now.
            result.deferredOrFailed += 1;
            continue;
          }

          result.healed += 1;
          result.issueIds.push(candidate.id);

          await logActivity(db, {
            companyId,
            actorType: "system",
            actorId: "issue_graph_liveness_backstop",
            agentId,
            runId: opts?.runId ?? null,
            action: "issue.blockers_resolved_wake_emitted",
            entityType: "issue",
            entityId: candidate.id,
            details: {
              source,
              wakeupRunId: wake.id,
              idempotencyKey,
              resolvedBlockerIssueId,
              blockerIssueIds: readiness.blockerIssueIds,
            },
          });
        } catch (err) {
          result.deferredOrFailed += 1;
          result.enqueueFailed += 1;
          logger.warn(
            { err, issueId: candidate.id, agentId, idempotencyKey, source },
            "failed to enqueue dependency wake from issue graph liveness backstop",
          );
        }
      }
    }

    // Advanced only after the page has been processed. If anything above throws -- a
    // transient DB error, not only a SIGKILL -- the cursor stays put and the next tick
    // re-reads this page. A duplicate pass is idempotency-guarded (`existingWakeSkipped`
    // and the per-candidate `idempotencyKey`); a skipped page is not recoverable until
    // the rotation wraps, which is the latency BLO-36017 exists to remove.
    if (useCursor) {
      await writeBackstopSweepCursor(cursorKey, nextCursor);
    }

    if (source !== "workspace.finalize") {
      for (const [reason, count] of [
        ["not_ready", result.notReadySkipped], ["existing_wake", result.existingWakeSkipped],
        ["live_path", result.livePathSkipped], ["pause_hold", result.pauseHoldSkipped],
        ["interaction", result.interactionSkipped],
        // These reasons are mutually exclusive: enqueue errors also increment
        // deferredOrFailed for the aggregate result returned to existing callers.
        ["deferred_or_failed", result.deferredOrFailed - result.enqueueFailed],
        ["enqueue_failed", result.enqueueFailed],
      ] as const) {
        for (let i = 0; i < count; i++) recordBackstopCandidateSkipped("issue_graph_liveness.backstop", reason);
      }
      if (result.candidateLimitSkipped === 0) recordBackstopSweepCompleted("issue_graph_liveness.backstop");
    }

    if (result.healed > 0) {
      logger.warn(
        { healed: result.healed, issueIds: result.issueIds, source, blockerIssueId: opts?.blockerIssueId ?? null },
        "issue graph liveness backstop healed resolved blocked dependency wakes",
      );
    }

    return result;
  }

  /**
   * PEN-3989: emit the two observables a horizon retirement owes an operator — the PEN-3000
   * counter and the source-row notice — for ONE action, regardless of which code path
   * performed the retirement.
   *
   * This used to be inlined in `reconcileExpiredRecoveryWakeHorizons`'s per-row loop, which
   * made it an effect of ONE CALLER rather than of the TRANSITION. `retiring_bound =
   * 'timeout_horizon'` has three writers, not one:
   *
   *   1. `escalateExpiredWakeHorizons`   (this sweep)                      — emitted both
   *   2. `retireAndReleaseWakeAttempt`   (`enqueueSourceScopedStrandedRecoveryWake`) — emitted neither
   *   3. `retireWakeAction`              (`strandedRecoveryWakeBackstop`)  — emitted neither
   *
   * Writers 2 and 3 take the value from a ternary (`attemptBudgetReached ? "attempt_budget" :
   * "timeout_horizon"`), so a grep for the contiguous literal `retiringBound:
   * "timeout_horizon"` returns writer 1 only and reads as proof of single ownership. It is
   * not. Both sit behind `strandedRecoveryWakeAttemptsExhausted`, which is DISJUNCTIVE — true
   * on the attempt budget OR on `timeoutAt <= now` — so they fire on exactly the condition
   * writer 1 exists to handle, and they race it.
   *
   * Writer 1 then cannot recover: it selects `status = 'active'` and nothing else, so once
   * writer 2 or 3 has flipped the row to `escalated` the row is permanently unselectable,
   * `candidateIds` comes back empty, and the per-row loop below is never entered. The
   * transition commits; both observables are silently skipped.
   *
   * Measured (PEN-3989, 2026-10-12): four `stranded_assigned_issue` actions passed a 6 h
   * horizon at 07:26:3x–4xZ and were flipped to `escalated` with `retiring_bound =
   * 'timeout_horizon'` at 07:41:39Z. `paperclip_recovery_horizon_expired_total{delivery=
   * "never_delivered"}` stayed 0 across four reads on one uninterrupted process, and no
   * notice reached any source row. Writer 3 did it: writer 1 stamps ONE batch-scoped `now`
   * across every row of its single UPDATE, and the four `updatedAt` values are distinct
   * across 746 ms, which only a per-row loop calling `new Date()` can produce. Writer 2 is
   * excluded because it is reachable only downstream of the dispatch reserve that stamps
   * `lastAttemptAt: now`, and all four still carried their creation claim.
   *
   * Consequence for PEN-3322's alerts, which are the reason this counter exists: they did not
   * measure "an action was retired at its horizon" but "an action was retired at its horizon
   * BY WRITER 1", and the backstop reliably gets there first.
   *
   * Call this from every site that performs the retirement, gated on that site having
   * actually transitioned the row (writers 1 and 3 can prove it; see their call sites). The
   * `alreadyAnnounced` marker check stays the authority on posting at most one notice per
   * action, so two paths racing the same row cost a duplicate metric increment at worst —
   * harmless for a `> 0` alert, and strictly better than the silence it replaces.
   */
  async function announceRecoveryHorizonRetirement(
    action: IssueRecoveryAction,
    opts?: { runId?: string | null; retiredBy?: string | null },
  ): Promise<{
    neverDelivered: boolean;
    neverDeliveredButWorked: boolean;
    announced: boolean;
  }> {
    // PEN-3000: `attemptCount` counts wakes that REACHED THE QUEUE, not sweeps — every
    // sweep reserves +1 and refunds it when `enqueueWakeup` returned null, so the counter
    // freezes at the delivered count. It also restarts on owner change (`isNewOwnerSequence`
    // in `upsertSourceScopedUnlocked`), so 0 means no wake was delivered to the CURRENT
    // owner since it took over — not necessarily across the row's whole life. Within that
    // scope it is a wake-channel fault rather than an owner who was woken and did not
    // converge; those are different incidents with different responders and they render
    // identically without this split. Not gated on `previousOwnerAgentId`: the stranded
    // sweep writes it from the issue's assignee on the first insert (see `upsertSourceScoped`
    // call above), so it is non-null on the un-churned rows this label exists to catch.
    const neverDelivered = action.attemptCount === 0;
    // PEN-3989 (Ally review of #2607): the increment stays HERE, before the dedup check, and
    // the return shape carries no `counted` flag. Moving it after the dedup would couple the
    // counter to the notice, and the notice's marker is shared with
    // `escalateStrandedAssignedIssue` — so an action whose notice that path had already
    // posted would retire with no metric at all, which is exactly the silence this row
    // exists to end. The cost of keeping it here is that two racing writers on one action
    // increment twice; PEN-3322's alerts are `> 0` over a 1 d window, so that is harmless.
    recordRecoveryHorizonExpired(neverDelivered ? "never_delivered" : "delivered");

    // BLO-19124: only asked on the `neverDelivered` branch, because that is the only notice
    // arm that claims the stranding went unworked — the delivered arm makes no such claim,
    // so buying this row would be a query per sweep for nothing.
    //
    // "Since the action opened" is deliberately an OVERLAP test, not a containment one:
    // `hasSuccessfulIssueRunSince` matches `createdAt >= since OR finishedAt >= since`, so a
    // run that started before this action and finished inside its window counts. That is the
    // meaning the notice needs — such a run WAS working the issue during the horizon.
    //
    // `hasActiveExecutionPath`, the guard the sibling decision points in this subsystem use,
    // is the wrong instrument here: it asks whether a run is in flight RIGHT NOW and would
    // have missed all three BLO-19124 runs, every one of which had finished before the sweep
    // read the row.
    // `createdAt` is `string | Date` on the read model — the driver hands back a Date, but
    // the type is widened, so normalise rather than relying on the runtime shape.
    const neverDeliveredButWorked = neverDelivered
      && await hasSuccessfulIssueRunSince(
        action.companyId,
        action.sourceIssueId,
        new Date(action.createdAt),
      );

    logger.warn(
      {
        actionId: action.id,
        companyId: action.companyId,
        sourceIssueId: action.sourceIssueId,
        cause: action.cause,
        ownerAgentId: action.ownerAgentId,
        attemptCount: action.attemptCount,
        maxAttempts: action.maxAttempts,
        neverDelivered,
        neverDeliveredButWorked,
        timeoutAt: action.timeoutAt,
        runId: opts?.runId ?? null,
        retiredBy: opts?.retiredBy ?? null,
      },
      "recovery action passed its wake horizon and was escalated out of active",
    );

    // Same marker text and the same exact-match dedup as the notice in
    // `escalateStrandedAssignedIssue`, so whichever path gets there first wins and the
    // other stays quiet — the operator sees one horizon notice per action, not two.
    const horizonAt = action.timeoutAt instanceof Date
      ? action.timeoutAt.toISOString()
      : action.timeoutAt != null
        ? String(action.timeoutAt)
        // BLO-40297 derived arm: the row never persisted a horizon, so report the one it
        // was actually retired on — `createdAt` plus the configured horizon. This is for
        // operator legibility only; the marker would still dedup correctly without it,
        // because it embeds the unique `action.id` (an earlier version of this comment
        // claimed a null horizon would collide across rows — it would not).
        //
        // `createdAt` is deliberately NOT null-guarded, though the read model widens it to
        // `Date | string | null`: the derived arm selects on `lte(createdAt, …)`, which
        // never matches SQL NULL, and the persisted arm does not reach this branch. If you
        // widen that predicate, guard this first — `new Date(null)` is the epoch, so a null
        // would render a 1970 horizon into an operator notice instead of failing.
        : new Date(
          new Date(action.createdAt).getTime() + recoveryActionBoundsConfig().timeoutMs,
        ).toISOString();
    const marker = `Recovery wake horizon reached for action \`${action.id}\` (horizon \`${horizonAt}\`)`;
    const alreadyAnnounced = await db
      .select({ id: issueComments.id })
      .from(issueComments)
      .where(and(
        eq(issueComments.issueId, action.sourceIssueId),
        eq(issueComments.authorType, "system"),
        sql`${issueComments.body} LIKE ${`%${escapeLikePattern(marker)}%`} ESCAPE '\\'`,
      ))
      .limit(1)
      .then((rows) => rows.length > 0);
    if (alreadyAnnounced) {
      return { neverDelivered, neverDeliveredButWorked, announced: false };
    }

    await issuesSvc.addComment(
      action.sourceIssueId,
      [
        `${marker}.`,
        "",
        "This recovery action passed its auto-recovery horizon without being discharged, so Paperclip has " +
          "stopped waking anyone for it and has moved it out of `active` to `escalated`. It now needs a human " +
          "or a board operator to resolve it.",
        "",
        `- Attempts: ${action.attemptCount} (budget ${action.maxAttempts ?? "none — this action was created before wake bounds existed, or by a cause that carries none"})`,
        `- Auto-recovery horizon: ${horizonAt}${action.timeoutAt == null ? " (derived from `createdAt`; none was persisted)" : ""}`,
        `- Cause: \`${action.cause}\``,
        action.attemptCount === 0
          ? "- Note: no wake reached the queue for this action's current owner. `Attempts` counts wakes " +
            "that were DELIVERED, not sweeps attempted — each sweep reserves an attempt and refunds it " +
            "when the wake is not delivered, and the count restarts when ownership changes — so 0 means " +
            "every sweep since the current owner took over was refused by the wake channel " +
            "(provider-capacity deferral, an active tree pause hold, wake disabled, or cooldown). An " +
            "earlier owner may have been woken; check the action's owner history before concluding the " +
            "whole window was refused. " +
            (neverDeliveredButWorked
              // BLO-19124: the claim below is about THIS ACTION's wakes, never about the issue.
              // Saying "never worked" here was false on every row where the issue was serviced by
              // another path, and it is the whole reason an operator would open this notice.
              ? "The issue itself WAS worked inside this window even so — at least one run on it " +
                "succeeded after this action was opened — so this is a bookkeeping failure (the " +
                "action was never discharged) rather than an unworked stranding. Check whether the " +
                "work that happened actually resolved the stranding before treating this as an " +
                "incident."
              : "No run on the issue succeeded inside this window either, so within the current " +
                "owner's tenure the stranding this action was opened to repair was never worked, and " +
                "that is a scheduler-side fault rather than an owner who was woken and could not " +
                "resolve it.")
          : "- Note: reassigning will NOT restore the wake budget — the horizon above is fixed for the life of " +
            "the action, so a new owner does not get fresh attempts.",
        "- Next action: discharge or cancel this recovery action, or "
          + buildManualResolutionGuidance(action.sourceIssueId),
      ].join("\n"),
      {},
      { authorType: "system" },
    );
    return { neverDelivered, neverDeliveredButWorked, announced: true };
  }

  /**
   * PEN-3976: discharge recovery actions whose own stated remedy the source row already
   * satisfies.
   *
   * The sweep half of a pair. `classifySourceRecoveryRevalidation` already retires an action
   * whose PREMISE went stale, but only when an HTTP route touches the issue — so the rows
   * that accumulate are exactly the ones nobody opens, which is the same property that made
   * them stuck in the first place. `reconcileStrandedRecoveryWakeBackstop` cannot pick them
   * up either: it filters `isNull(retiringBound)`, so a row that `escalateExpiredWakeHorizons`
   * has already retired is permanently outside it. Nothing on a timer looked at that set.
   *
   * The measured consequence, on two rows found by different owners on different sweeps:
   * PEN-3631's action was still `escalated` five days after a run on its own issue
   * succeeded, and PEN-3102's sat 20 days and five succeeded runs with `updatedAt` frozen
   * throughout. In both cases the action's `nextAction` asked for a live execution path that
   * demonstrably existed the whole time.
   *
   * Everything that makes this safe from the BLO-18996 re-fire loop lives in
   * `dischargeActionsWithRestoredExecution`; read the two numbered conjuncts there before
   * widening anything here.
   *
   * Per-row decoration is contained, following BLO-19124's lesson on the sibling sweep: the
   * discharge is already committed by the time this loop runs, so a failure to log or count
   * one row must not abort the rest of the batch.
   */
  async function reconcileRestoredExecutionRecoveryActions(opts?: {
    runId?: string | null;
    companyId?: string | null;
    now?: Date;
    limit?: number;
  }) {
    const result = {
      discharged: 0,
      actionIds: [] as string[],
      issueIds: [] as string[],
    };
    const discharged = await recoveryActionsSvc.dischargeActionsWithRestoredExecution({
      now: opts?.now,
      companyId: opts?.companyId ?? null,
      limit: opts?.limit,
    });
    if (discharged.length === 0) return result;

    for (const { action, evidenceRunId, previousStatus } of discharged) {
      result.discharged += 1;
      result.actionIds.push(action.id);
      result.issueIds.push(action.sourceIssueId);
      try {
        recordRecoveryActionAutoDischarged(action.kind);
        logger.info(
          {
            recoveryActionId: action.id,
            issueId: action.sourceIssueId,
            kind: action.kind,
            cause: action.cause,
            ownerAgentId: action.ownerAgentId,
            // The state the row was in when this found it, read before the UPDATE —
            // `action.status` is already `resolved` and so answers a different question.
            // `escalated` here is the accumulated population: a row whose wake horizon had
            // already been spent and which no other sweep could reach again.
            previousStatus,
            evidenceRunId,
          },
          "recovery action discharged by restored execution",
        );
        await logActivity(db, {
          companyId: action.companyId,
          actorType: "system",
          actorId: "system",
          agentId: null,
          runId: opts?.runId ?? null,
          // Same action name the read-time revalidation writes, so the issue timeline has one
          // vocabulary for "this action ended"; `source` is what separates the writers.
          action: "issue.recovery_action_resolved",
          entityType: "issue",
          entityId: action.sourceIssueId,
          details: {
            recoveryActionId: action.id,
            recoveryActionStatus: action.status,
            outcome: action.outcome,
            retiringBound: action.retiringBound,
            resolutionNote: action.resolutionNote,
            evidenceRunId,
            source: "restored_execution_sweep",
          },
        });
      } catch (err) {
        logger.warn(
          { err, recoveryActionId: action.id, issueId: action.sourceIssueId },
          "failed to announce restored-execution recovery discharge",
        );
      }
    }

    return result;
  }

  /**
   * BLO-24662: move recovery actions that have burned their wake horizon out of `active`.
   *
   * `strandedRecoveryWakeAttemptsExhausted` already makes every sweep skip these, and
   * `escalateStrandedAssignedIssue` posts a one-time "horizon reached" notice — but only
   * on a pass that re-escalates the same issue. Once an issue stops being a candidate for
   * that sweep, nothing runs again and the row keeps reporting `status: "active"` forever:
   * a recovery that spent its entire window without a single attempt, indistinguishable
   * from one that is working. BLO-20995 sat that way at `attemptCount: 0 / 5` for 13h.
   *
   * This is the missing unconditional pass. It is independent of liveness findings and of
   * the source issue's status, and — like the wake backstop beside it — stays enabled when
   * automatic liveness escalation is off, because it re-routes an already-committed action
   * rather than creating recovery work.
   *
   * BLO-19124: the retirement is unconditional and stays that way. What was wrong is what the
   * `attemptCount === 0` notice ASSERTS while doing it — "the stranding was never worked, and
   * that is a scheduler-side fault". `attemptCount` counts wakes this action delivered, so 0
   * proves only that THIS action never woke anyone; it says nothing about whether the issue
   * was serviced by some other path (a comment wake, a manual dispatch, an operator). The
   * worked example is BLO-19124 itself: action opened 16:35Z at `attemptCount: 0`, owner runs
   * commented at 19:44Z and 22:01Z, horizon 22:35Z, escalated 22:55Z with that sentence
   * attached to an issue that had demonstrably been worked twice inside the window.
   *
   * So the fix is to stop publishing the false half, not to stop retiring the row. An earlier
   * revision of this change discharged the action instead (`status: "resolved"`); that is
   * withdrawn, because `resolved` is outside `ACTIVE_RECOVERY_ACTION_STATUSES` and so frees
   * `issue_recovery_actions_active_source_uq` — `upsertSourceScoped` then INSERTs a fresh row
   * at `attemptCount: 0` with a fresh horizon instead of reusing this one, which is the
   * unbounded re-fire loop BLO-18996 closed. Escalating holds the slot, so the budget cannot
   * reset. Leaving the row `active` is not an option either: that is the BLO-24662 limbo this
   * pass exists to end.
   */
  async function reconcileExpiredRecoveryWakeHorizons(opts?: {
    runId?: string | null;
    companyId?: string | null;
    now?: Date;
    limit?: number;
  }) {
    const result = {
      checked: 0,
      escalated: 0,
      neverDelivered: 0,
      /** Of `neverDelivered`, those whose source issue was serviced anyway (BLO-19124). */
      neverDeliveredButWorked: 0,
      announced: 0,
      actionIds: [] as string[],
      issueIds: [] as string[],
    };
    const now = opts?.now ?? new Date();

    const expired = await recoveryActionsSvc.escalateExpiredWakeHorizons({
      now,
      companyId: opts?.companyId ?? null,
      limit: opts?.limit,
      // BLO-40297: the same horizon a bounded action gets, applied from `createdAt` to the
      // rows that never persisted one. One knob, not two.
      unboundedHorizonMs: recoveryActionBoundsConfig().timeoutMs,
    });
    result.checked = expired.length;
    if (expired.length === 0) return result;

    for (const action of expired) {
      result.escalated += 1;
      result.actionIds.push(action.id);
      result.issueIds.push(action.sourceIssueId);

      // BLO-19124: the WHOLE per-row body is inside this try, not just the comment write.
      // `escalateExpiredWakeHorizons` flipped the entire batch to `escalated` in one UPDATE
      // above and only ever selects `status = "active"` rows, so a row this loop drops is
      // never re-selected and its notice is lost for good. Both reads inside the helper hit
      // the database — a connection blip or a statement timeout on either used to abort the
      // sweep and silently strand every remaining row in the batch (default limit 200), which
      // is the BLO-24662 shape this pass exists to end. The status transition is the
      // load-bearing half and is already committed; nothing here may roll it back or abort
      // the rest.
      try {
        const emitted = await announceRecoveryHorizonRetirement(action, {
          runId: opts?.runId ?? null,
          retiredBy: "expired_wake_horizon_sweep",
        });
        if (emitted.neverDelivered) result.neverDelivered += 1;
        if (emitted.neverDeliveredButWorked) result.neverDeliveredButWorked += 1;
        if (emitted.announced) result.announced += 1;
      } catch (error) {
        logger.warn(
          { err: error, actionId: action.id, sourceIssueId: action.sourceIssueId },
          "failed to announce recovery wake horizon expiry on source issue",
        );
      }
    }

    return result;
  }

  /**
   * Returns ownership of correctly-blocked-but-mis-owned recovery rows to the IC who was
   * doing the work, without touching the issue's status (BLO-19123).
   *
   * The stranded-recovery ladder re-homes a strand onto the owner's manager. For a
   * dependency-blocked issue that transfer is an artifact: the issue is not stranded, it is
   * waiting for its blocker, and when the blocker resolves
   * `reconcileResolvedBlockerDependents` wakes the *current* assignee — the manager — so the
   * agent that was actually doing the work is never woken. 290 rows accrued on two agents
   * that way before anything looked.
   *
   * This is the automated drain for that stock. It is deliberately ownership-only: the row
   * stays `blocked`, because 217 of 218 such rows have genuinely unresolved blockers and
   * moving them to `todo` would falsify state. That is the same `blocked`+`blocked` contract
   * the resolve endpoint sanctions (`routes/issues.ts:8676`), reached from a sweep instead of
   * an HTTP call — including its precondition that an unresolved first-class `blocks`
   * relation actually backs the status, so the drain can never launder a false `blocked`.
   *
   * No wake is enqueued. The blockers-resolved sweep wakes the now-correct assignee when the
   * blocker clears, which is the whole point of putting ownership back.
   *
   * Guard rationale — each of these exists because a naive drain re-triggers the ratchet:
   * - **Hand-back budget.** Two auto-returns per source issue, ever, counted over resolved
   *   history (rows are never deleted, so the count is durable). Without it a row can
   *   oscillate blocked -> handed back -> stranded -> blocked indefinitely.
   * - **Positive run evidence.** `agents.lastHeartbeatAt` proves the process is alive, not
   *   that it accomplished anything — a no-op run also succeeds. Requiring a recent run with
   *   `livenessState in (completed, advanced)` is the "real run signal" the plan asked for.
   * - **Return-owner eligibility.** A hand-back only converges if the return owner can
   *   actually run it, so terminated / `pending_approval` / invalid-org-chain owners are
   *   skipped and reported with their reason rather than silently handed work they cannot do.
   * - **Cooldown.** Source-scoped, so a row cannot be re-driven every tick.
   * - **Validity window.** An issue whose `targetDate` has already passed is reported as lost
   *   rather than silently returned late, since handing back expired work manufactures a
   *   second false signal on top of the first.
   */
  async function reconcileStrandedRecoveryHandBacksImpl(opts?: {
    runId?: string | null;
    companyId?: string | null;
    now?: Date;
    cooldownMs?: number;
    limit?: number;
    maxHandBacksPerIssue?: number;
    runEvidenceWindowMs?: number;
    residualPageSize?: number;
  }) {
    const result = {
      checked: 0,
      handedBack: 0,
      userAssignedSkipped: 0,
      jobMayExistSkipped: 0,
      budgetExhaustedSkipped: 0,
      windowExpiredSkipped: 0,
      cooldownSkipped: 0,
      returnOwnerIneligibleSkipped: 0,
      noRunEvidenceSkipped: 0,
      blockerMissingSkipped: 0,
      livePathSkipped: 0,
      pauseHoldSkipped: 0,
      claimLost: 0,
      candidateLimitSkipped: 0,
      failed: 0,
      /**
       * How many residual markers this pass actually wrote. Zero alongside a non-empty
       * `residual` is the healthy steady state, not a failure: it means every row's durable
       * diagnosis already matched what this pass computed.
       */
      residualPersisted: 0,
      issueIds: [] as string[],
      /**
       * Per-row residual, so the acceptance criterion "rows not handed back are enumerated
       * individually with the failing reason" is served by the sweep itself rather than by a
       * separate reconstruction pass that could disagree with it. This names every candidate
       * the pass did not hand back, with no cap: rows it *worked* carry the gate that
       * rejected them, and rows past the processing limit carry `candidate_limit_deferred`,
       * which is a scheduling reason rather than a diagnosis — those rows were never
       * evaluated, so no gate has judged them yet.
       */
      residual: [] as Array<{
        issueId: string;
        identifier: string | null;
        returnOwnerAgentId: string | null;
        reason: string;
        detail?: string;
      }>,
    };
    const now = opts?.now ?? new Date();
    const cooldownMs = Math.max(
      0,
      Math.floor(asNumber(opts?.cooldownMs, STRANDED_RECOVERY_HAND_BACK_COOLDOWN_MS)),
    );
    const maxHandBacksPerIssue = Math.max(
      0,
      Math.floor(asNumber(opts?.maxHandBacksPerIssue, STRANDED_RECOVERY_MAX_HAND_BACKS_PER_ISSUE)),
    );
    const runEvidenceWindowMs = Math.max(
      0,
      Math.floor(asNumber(opts?.runEvidenceWindowMs, STRANDED_RECOVERY_HAND_BACK_RUN_EVIDENCE_WINDOW_MS)),
    );
    const candidateLimit = Math.max(
      1,
      Math.floor(asNumber(opts?.limit, STRANDED_RECOVERY_HAND_BACK_CANDIDATE_LIMIT)),
    );
    const residualPageSize = Math.max(
      1,
      Math.floor(asNumber(opts?.residualPageSize, STRANDED_RECOVERY_HAND_BACK_RESIDUAL_PAGE_SIZE)),
    );
    const runEvidenceCutoff = new Date(now.getTime() - runEvidenceWindowMs);
    const residualMarkers: Array<{ actionId: string; reason: string; detail: string | null }> = [];
    const handedBackActionIds: string[] = [];

    const noteResidual = (
      candidate: { actionId: string; issueId: string; identifier: string | null; returnOwnerAgentId: string | null },
      reason: string,
      detail?: string,
    ) => {
      result.residual.push({
        issueId: candidate.issueId,
        identifier: candidate.identifier,
        returnOwnerAgentId: candidate.returnOwnerAgentId,
        reason,
        ...(detail ? { detail } : {}),
      });
      // Keyed by action id rather than issue id: the durable marker lives on the recovery
      // action, which is the row that carries `returnOwnerAgentId` and the one an operator
      // resolves. Held separately from `result.residual` so the reported shape stays the
      // caller's contract and is not widened by a persistence detail.
      residualMarkers.push({ actionId: candidate.actionId, reason, detail: detail ?? null });
    };

    const filters = [
      inArray(issueRecoveryActions.status, ["active", "escalated"]),
      eq(issues.status, "blocked"),
      visibleIssueCondition(),
      // The drain is scoped to ONE action shape: the stranded-assigned re-home. Without
      // both predicates the query is "any active action carrying a return owner whose
      // issue is blocked and mis-owned", which is a much larger population than this
      // drain was designed and guarded for. `returnOwnerAgentId` has three writers —
      // the source-scoped stranded path (any `StrandedRecoveryCause`, so including
      // `provider_quota`), and the `pr_review_non_convergence` path at :13062 — and the
      // other two produce actions whose issues can equally be blocked and mis-owned.
      // Draining those would resolve them `handed_back` and move ownership on rows whose
      // recovery semantics this sweep's guards say nothing about.
      //
      // `kind` alone is not sufficient: `strandedRecoveryActionKind` maps several causes
      // (notably `provider_quota` and `process_lost`) onto `stranded_assigned_issue`, so
      // the cause predicate is what actually excludes the quota-wait shape.
      eq(issueRecoveryActions.kind, "stranded_assigned_issue"),
      eq(issueRecoveryActions.cause, "stranded_assigned_issue"),
      sql`${issueRecoveryActions.returnOwnerAgentId} is not null`,
      sql`${issues.assigneeAgentId} is not null`,
      // Mis-owned is the whole population: the row already sits on someone other than the
      // agent it should go back to. A row already on its return owner needs no repair.
      sql`${issues.assigneeAgentId} <> ${issueRecoveryActions.returnOwnerAgentId}`,
    ];
    if (opts?.companyId) filters.push(eq(issueRecoveryActions.companyId, opts.companyId));

    const candidateRows = await db
      .select({
        actionId: issueRecoveryActions.id,
        companyId: issueRecoveryActions.companyId,
        actionOwnerAgentId: issueRecoveryActions.ownerAgentId,
        actionCause: issueRecoveryActions.cause,
        actionCreatedAt: issueRecoveryActions.createdAt,
        actionLastAttemptAt: issueRecoveryActions.lastAttemptAt,
        actionEvidence: issueRecoveryActions.evidence,
        returnOwnerAgentId: issueRecoveryActions.returnOwnerAgentId,
        issueId: issues.id,
        identifier: issues.identifier,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        targetDate: issues.targetDate,
        totalCount: sql<number>`count(*) over()::int`,
      })
      .from(issueRecoveryActions)
      .innerJoin(issues, eq(issues.id, issueRecoveryActions.sourceIssueId))
      .where(and(...filters))
      .orderBy(asc(issueRecoveryActions.id))
      .limit(candidateLimit);

    const totalCandidateCount = candidateRows[0]?.totalCount ?? 0;
    const candidates = candidateRows.map(({ totalCount: _totalCount, ...candidate }) => candidate);
    result.checked = candidates.length;
    result.candidateLimitSkipped = Math.max(0, totalCandidateCount - candidates.length);

    for (const candidate of candidates) {
      const returnOwnerAgentId = candidate.returnOwnerAgentId;
      if (!returnOwnerAgentId) continue;

      // The whole per-candidate body, gates included, is contained: every gate issues its own
      // queries, so an error in one of them would otherwise abort the entire batch and leave
      // the remaining rows unexamined with no record of why.
      try {
        // A human owner outranks the recorded return owner. The underlying write sets
        // `assigneeAgentId` without clearing `assigneeUserId`, so handing back here would
        // leave the row owned by both.
        if (candidate.assigneeUserId) {
          result.userAssignedSkipped += 1;
          noteResidual(candidate, "user_assigned", candidate.assigneeUserId);
          continue;
        }

        // Handing back would let the return owner's next run delete the Job; an operator checks it first.
        if (readJobHolderAgentIds(candidate.actionEvidence).includes(returnOwnerAgentId)) {
          result.jobMayExistSkipped += 1;
          noteResidual(candidate, "job_may_exist");
          continue;
        }

        const priorHandBacks = await db
          .select({
            count: sql<number>`count(*)::int`,
            latestResolvedAt: sql<Date | null>`max(${issueRecoveryActions.resolvedAt})`,
          })
          .from(issueRecoveryActions)
          .where(and(
            eq(issueRecoveryActions.companyId, candidate.companyId),
            eq(issueRecoveryActions.sourceIssueId, candidate.issueId),
            eq(issueRecoveryActions.outcome, "handed_back"),
          ));
        const priorHandBackCount = priorHandBacks[0]?.count ?? 0;
        if (priorHandBackCount >= maxHandBacksPerIssue) {
          result.budgetExhaustedSkipped += 1;
          noteResidual(candidate, "hand_back_budget_exhausted", `${priorHandBackCount}/${maxHandBacksPerIssue}`);
          continue;
        }

        // Source-scoped, not action-scoped. A successful hand-back resolves its action, so
        // the next strand arrives as a brand-new row with `lastAttemptAt: null` — keying the
        // cooldown on the action would let a row bounce straight back on the following tick,
        // bounded only by the budget. Keying it on the last hand-back for this *issue* is
        // what actually paces the oscillation.
        const latestHandBackAt = priorHandBacks[0]?.latestResolvedAt
          ? new Date(priorHandBacks[0].latestResolvedAt as Date | string)
          : null;
        if (latestHandBackAt && now.getTime() - latestHandBackAt.getTime() < cooldownMs) {
          result.cooldownSkipped += 1;
          noteResidual(candidate, "cooldown", latestHandBackAt.toISOString());
          continue;
        }

        // `targetDate` is a date column: compare on the calendar day so a deadline of "today"
        // is still inside its window.
        if (candidate.targetDate && isValidityWindowExpired(candidate.targetDate, now)) {
          result.windowExpiredSkipped += 1;
          noteResidual(candidate, "validity_window_expired", String(candidate.targetDate));
          continue;
        }

        const eligibility = await resolveReturnOwnerEligibility(candidate.companyId, returnOwnerAgentId);
        if (!eligibility.assignable) {
          result.returnOwnerIneligibleSkipped += 1;
          noteResidual(candidate, "return_owner_ineligible", eligibility.reason);
          continue;
        }

        // Anchored to THIS action, not just to a flat 7-day window: the floor is the later
        // of the window and the moment this strand was recorded, so the evidence has to
        // postdate the failure being repaired. An owner that stranded a row and has not
        // completed anything since is not demonstrably able to take it back yet.
        //
        // Deliberately still agent-scoped rather than source-issue-scoped. Every candidate
        // here is `blocked` behind a *verified* unresolved blocker (asserted below), and a
        // blocked issue cannot be worked — its runs terminate `issue_dependencies_blocked`
        // rather than succeeding. So a `status: succeeded` + `completed|advanced` run
        // against the source issue cannot exist for any row in this population, and
        // requiring one would skip 100% of candidates and drain nothing. Oscillation is
        // bounded instead by the two guards that ARE source-scoped and do hold here: the
        // permanent per-issue hand-back budget and the per-issue cooldown above.
        const evidenceFloor = candidate.actionCreatedAt && candidate.actionCreatedAt > runEvidenceCutoff
          ? candidate.actionCreatedAt
          : runEvidenceCutoff;
        if (!(await hasPositiveRunEvidence(returnOwnerAgentId, evidenceFloor))) {
          result.noRunEvidenceSkipped += 1;
          noteResidual(candidate, "no_positive_run_evidence", evidenceFloor.toISOString());
          continue;
        }

        // Same precondition the resolve endpoint enforces for a `blocked` outcome: the status
        // must be backed by a real unresolved blocker. Without this the drain would quietly
        // hand back rows whose `blocked` is itself the lie.
        if (!(await hasUnresolvedFirstClassBlocker(candidate.issueId))) {
          result.blockerMissingSkipped += 1;
          noteResidual(candidate, "no_unresolved_blocker");
          continue;
        }

        if (await hasActiveExecutionPath(candidate.companyId, candidate.issueId, candidate.assigneeAgentId)) {
          result.livePathSkipped += 1;
          noteResidual(candidate, "live_execution_path");
          continue;
        }

        if (await isAutomaticRecoverySuppressedByPauseHold(db, candidate.companyId, candidate.issueId, treeControlSvc)) {
          result.pauseHoldSkipped += 1;
          noteResidual(candidate, "pause_hold");
          continue;
        }

        const resolutionNote =
          "Recovery ownership returned to the original assignee without changing the source issue "
          + "status: the issue is waiting on its blocker, not stranded, so the blockers-resolved "
          + "sweep must wake the agent that was doing the work.";
        const handedBack = await db.transaction(async (tx) => {
          const resolved = await recoveryActionsSvc.resolveActiveForIssue({
            companyId: candidate.companyId,
            sourceIssueId: candidate.issueId,
            actionId: candidate.actionId,
            status: "resolved",
            outcome: "handed_back",
            resolutionNote,
          }, tx);
          if (!resolved) return null;
          // Re-assert the observed ownership tuple in the WHERE clause so a concurrent
          // checkout or adoption between candidate selection and this write loses the race
          // rather than being silently overwritten.
          const updated = await tx
            .update(issues)
            .set({ assigneeAgentId: returnOwnerAgentId, updatedAt: now })
            .where(and(
              eq(issues.id, candidate.issueId),
              eq(issues.companyId, candidate.companyId),
              eq(issues.status, "blocked"),
              eq(issues.assigneeAgentId, candidate.assigneeAgentId as string),
              isNull(issues.assigneeUserId),
            ))
            .returning({ id: issues.id });
          if (updated.length === 0) {
            // Roll the action resolution back with it: a resolved action whose issue never
            // moved would drop the row out of the active set while leaving it mis-owned,
            // which is strictly worse than not draining it.
            throw new HandBackOwnershipRaceLost();
          }
          return resolved;
        });

        if (!handedBack) {
          result.claimLost += 1;
          noteResidual(candidate, "claim_lost");
          continue;
        }

        result.handedBack += 1;
        result.issueIds.push(candidate.issueId);
        handedBackActionIds.push(candidate.actionId);
        await logActivity(db, {
          companyId: candidate.companyId,
          actorType: "system",
          actorId: "stranded_recovery_hand_back",
          agentId: candidate.actionOwnerAgentId,
          runId: opts?.runId ?? null,
          action: "issue.recovery_action_resolved",
          entityType: "issue",
          entityId: candidate.issueId,
          details: {
            source: "recovery.stranded_recovery_hand_back",
            identifier: candidate.identifier,
            status: "blocked",
            recoveryActionId: handedBack.id,
            recoveryActionStatus: handedBack.status,
            outcome: handedBack.outcome,
            resolutionNote: handedBack.resolutionNote,
            recoveryCause: candidate.actionCause,
            recoveryOwnerAgentId: candidate.actionOwnerAgentId,
            previousAssigneeAgentId: candidate.assigneeAgentId,
            returnOwnerAgentId,
            priorHandBackCount,
          },
        });
      } catch (error) {
        if (error instanceof HandBackOwnershipRaceLost) {
          result.claimLost += 1;
          noteResidual(candidate, "ownership_race_lost");
          continue;
        }
        result.failed += 1;
        noteResidual(candidate, "error", error instanceof Error ? error.message : String(error));
        logger.warn(
          { err: error, actionId: candidate.actionId, sourceIssueId: candidate.issueId },
          "stranded-recovery hand-back failed for candidate",
        );
      }
    }

    // Name every row the processing limit deferred. `candidateLimitSkipped` alone made an
    // over-limit pass report an inventory it did not have: the rows past the page stayed
    // mis-owned, were not handed back, and carried no identifier or reason — so the residual
    // silently stopped being the operator repair list at exactly the backlog size that needs
    // one.
    //
    // Exhaustive, not capped. Capping the enumeration instead would only move the unnamed-rows
    // problem to a higher threshold, and an inventory that is complete "up to N" is not the
    // individually actionable list the acceptance criterion asks for. It stays a separate pass
    // from the processing loop because the two costs differ by orders of magnitude: naming a
    // row is three columns over the same index range, working one is several queries and a
    // transaction. That split is what lets the inventory be complete while a single scheduler
    // tick's write volume stays bounded.
    //
    // Cursored off the last processed action id, so the worked and deferred sets cannot
    // overlap. The read is not in the processing loop's transaction, so a row concurrently
    // handed back by another path can appear here as deferred; that is the ordinary staleness
    // of a point-in-time report, and it errs toward naming a row that needs no repair rather
    // than omitting one that does.
    let deferredCursor = candidates.length > 0 ? candidates[candidates.length - 1].actionId : null;
    if (result.candidateLimitSkipped > 0 && deferredCursor) {
      let enumerated = 0;
      for (;;) {
        const deferredRows = await db
          .select({
            actionId: issueRecoveryActions.id,
            issueId: issues.id,
            identifier: issues.identifier,
            returnOwnerAgentId: issueRecoveryActions.returnOwnerAgentId,
          })
          .from(issueRecoveryActions)
          .innerJoin(issues, eq(issues.id, issueRecoveryActions.sourceIssueId))
          .where(and(...filters, gt(issueRecoveryActions.id, deferredCursor as string)))
          .orderBy(asc(issueRecoveryActions.id))
          .limit(residualPageSize);

        if (deferredRows.length === 0) break;
        for (const row of deferredRows) {
          noteResidual(row, "candidate_limit_deferred", `processing limit ${candidateLimit}`);
          enumerated += 1;
        }
        deferredCursor = deferredRows[deferredRows.length - 1].actionId;
        // A short page is the last page, so this terminates without a second round trip.
        if (deferredRows.length < residualPageSize) break;
      }

      logger.warn(
        {
          processed: candidates.length,
          skipped: result.candidateLimitSkipped,
          limit: candidateLimit,
          enumerated,
        },
        "stranded-recovery hand-back deferred candidates past processing limit",
      );
    }

    // Make the residual inventory durable (BLO-19123, #1549 review). Up to here the inventory
    // exists only in `result.residual`, and the scheduler — the sole production caller — logs a
    // bounded sample and drops the rest when the promise resolves. That made the complete
    // enumeration unobservable in production at exactly the backlog size that needs it: an
    // operator could read the aggregate counts but could not name, let alone repair, row 51.
    //
    // Written to the action row rather than an append-only audit table because the residual is
    // current state, not an event stream: "this row is still mis-owned, and this is the gate
    // holding it" has exactly one true value at a time. Current-state storage also bounds
    // growth at the candidate population instead of at population x tick count.
    result.residualPersisted = await persistResidualMarkers(residualMarkers, now);
    // Clear markers on rows this pass actually returned. Their actions are resolved, so the
    // documented operator query (which filters on active status) already hides them — but a
    // stale reason left on a resolved row would misread as a live diagnosis for anyone querying
    // without that filter.
    if (handedBackActionIds.length > 0) {
      await clearResidualMarkers(handedBackActionIds);
    }

    return result;
  }

  /**
   * Batch size for the residual marker write. Bounds the size of a single generated statement;
   * it is not an inventory bound, since the chunks loop until the set is exhausted.
   */
  const STRANDED_RECOVERY_HAND_BACK_MARKER_CHUNK = 500;

  /** `db.execute` returns driver-shaped results; normalize to an array before counting. */
  function toRows<T>(rows: unknown): T[] {
    return Array.isArray(rows) ? rows as T[] : Array.from(rows as Iterable<T>);
  }

  /**
   * Writes the per-row residual reasons onto their recovery actions, returning how many rows
   * actually changed.
   *
   * The `is distinct from` guard is what makes this affordable on a 30s scheduler tick: the
   * residual population is stable by nature — these rows are stuck, which is the whole
   * complaint — so in steady state every chunk matches zero rows and the pass costs one
   * statement per chunk and no row writes. It also gives `hand_back_residual_at` its meaning:
   * the timestamp only moves when the diagnosis changes, so its age reads as how long the row
   * has been stuck for this reason rather than when the sweep last ran.
   */
  async function persistResidualMarkers(
    markers: ReadonlyArray<{ actionId: string; reason: string; detail: string | null }>,
    now: Date,
  ): Promise<number> {
    let changed = 0;
    for (let offset = 0; offset < markers.length; offset += STRANDED_RECOVERY_HAND_BACK_MARKER_CHUNK) {
      const chunk = markers.slice(offset, offset + STRANDED_RECOVERY_HAND_BACK_MARKER_CHUNK);
      const values = sql.join(
        chunk.map((marker) => sql`(${marker.actionId}::uuid, ${marker.reason}::text, ${marker.detail}::text)`),
        sql`, `,
      );
      const updated = await db.execute(sql<{ id: string }>`
        UPDATE issue_recovery_actions AS a
           SET hand_back_residual_reason = v.reason,
               hand_back_residual_detail = v.detail,
               -- ISO string + explicit cast: the raw-SQL driver serializes bound parameters
               -- itself and rejects a Date instance outright.
               hand_back_residual_at = ${now.toISOString()}::timestamptz
          FROM (VALUES ${values}) AS v(id, reason, detail)
         WHERE a.id = v.id
           AND (a.hand_back_residual_reason IS DISTINCT FROM v.reason
                OR a.hand_back_residual_detail IS DISTINCT FROM v.detail)
        RETURNING a.id::text AS id
      `);
      changed += toRows<{ id: string }>(updated).length;
    }
    return changed;
  }

  /** Drops residual markers from actions that are no longer residual. */
  async function clearResidualMarkers(actionIds: readonly string[]): Promise<void> {
    for (let offset = 0; offset < actionIds.length; offset += STRANDED_RECOVERY_HAND_BACK_MARKER_CHUNK) {
      const chunk = actionIds.slice(offset, offset + STRANDED_RECOVERY_HAND_BACK_MARKER_CHUNK);
      await db.execute(sql`
        UPDATE issue_recovery_actions
           SET hand_back_residual_reason = NULL,
               hand_back_residual_detail = NULL,
               hand_back_residual_at = NULL
         WHERE id IN (${sql.join(chunk.map((id) => sql`${id}::uuid`), sql`, `)})
           AND hand_back_residual_reason IS NOT NULL
      `);
    }
  }

  /**
   * Retries delivery for a blocked issue whose active recovery action committed but whose
   * owner wake did not. Review-stage escalation intentionally dispatches after committing
   * its stage-row transaction; a process exit or enqueue failure in that gap must therefore
   * leave a durable state that a later liveness pass can repair.
   *
   * This is intentionally action-driven rather than an expansion of
   * `reconcileStrandedAssignedIssues`'s status filter. Some blocked issues are deliberately
   * terminal from the ordinary stranded-work sweep; only an active recovery action proves
   * that an owner wake is still the intended next step.
   *
   * `backlog` is also selected here, but is *folded* rather than woken (BLO-25907). It used
   * to be selected by nothing: `reconcileStrandedAssignedIssues` covers
   * todo/in_progress/in_review and this sweep covered only blocked, so an assigned backlog
   * issue carrying an active action was invisible to both and nothing ever re-drove it —
   * BLO-16074 sat that way for 27 days with `updatedAt == createdAt`. Waking is the wrong
   * repair because backlog deliberately means "not dispatchable", so re-delivering an owner
   * wake would contradict the status. Resolving the action is the honest repair: it keeps
   * the active set truthful without claiming a backlog issue is schedulable. Selecting it
   * here rather than relying only on the write-time fold in
   * `classifySourceRecoveryRevalidation` is what heals rows that are *already* parked, since
   * that classifier only runs when something writes to the issue and the failure mode is
   * that nothing does.
   */
  async function reconcileStrandedRecoveryWakeBackstopImpl(opts?: {
    runId?: string | null;
    companyId?: string | null;
    now?: Date;
    cooldownMs?: number;
    /**
     * Page size for the rotating sweep. Injectable for the same reason as the sibling option on
     * `ResolvedDependencyWakeBackstopOptions`.
     */
    limit?: number;
  }) {
    const result = {
      checked: 0,
      healed: 0,
      backlogParkedResolved: 0,
      noOwnerSkipped: 0,
      causeSkipped: 0,
      exhaustedSkipped: 0,
      cooldownSkipped: 0,
      pendingWakeSkipped: 0,
      livePathSkipped: 0,
      livePathQueuedWakeSkipped: 0,
      interactionSkipped: 0,
      pauseHoldSkipped: 0,
      claimLost: 0,
      candidateLimitSkipped: 0,
      deferredOrFailed: 0,
      enqueueFailed: 0,
      issueIds: [] as string[],
    };
    const now = opts?.now ?? new Date();
    const cooldownMs = Math.max(
      0,
      Math.floor(asNumber(opts?.cooldownMs, STRANDED_RECOVERY_WAKE_BACKSTOP_COOLDOWN_MS)),
    );
    const cooldownBefore = new Date(now.getTime() - cooldownMs);
    const candidateLimit = Math.max(
      1,
      Math.floor(asNumber(opts?.limit, STRANDED_RECOVERY_WAKE_BACKSTOP_CANDIDATE_LIMIT)),
    );

    const queryCandidates = (afterActionId: string | null) => {
      const filters = [
        inArray(issueRecoveryActions.status, ["active", "escalated"]),
        isNull(issueRecoveryActions.retiringBound),
        inArray(issues.status, STRANDED_RECOVERY_WAKE_BACKSTOP_ISSUE_STATUSES),
        visibleIssueCondition(),
        sql`${issues.assigneeAgentId} is not null`,
      ];
      if (opts?.companyId) filters.push(eq(issueRecoveryActions.companyId, opts.companyId));
      if (afterActionId) filters.push(gt(issueRecoveryActions.id, afterActionId));
      return db
        .select({
          actionId: issueRecoveryActions.id,
          companyId: issueRecoveryActions.companyId,
          actionOwnerAgentId: issueRecoveryActions.ownerAgentId,
          actionCause: issueRecoveryActions.cause,
          actionAttemptCount: issueRecoveryActions.attemptCount,
          actionMaxAttempts: issueRecoveryActions.maxAttempts,
          actionTimeoutAt: issueRecoveryActions.timeoutAt,
          actionCreatedAt: issueRecoveryActions.createdAt,
          actionLastAttemptAt: issueRecoveryActions.lastAttemptAt,
          issueId: issues.id,
          issueStatus: issues.status,
          // Preserve the ownership tuple observed with the candidate. The backstop
          // claims the recovery action before enqueueing, so adoption can commit in
          // the gap between those operations; enqueueWakeup performs the final
          // ownership CAS under the issue lock.
          executionRunId: issues.executionRunId,
          checkoutRunId: issues.checkoutRunId,
          assigneeAgentId: issues.assigneeAgentId,
          identifier: issues.identifier,
          totalCount: sql<number>`count(*) over()::int`,
        })
        .from(issueRecoveryActions)
        .innerJoin(issues, eq(issues.id, issueRecoveryActions.sourceIssueId))
        .where(and(...filters))
        .orderBy(asc(issueRecoveryActions.id))
        .limit(candidateLimit);
    };

    const cursorKey = backstopSweepCursorKey("stranded_recovery_wake_backstop", opts?.companyId);
    const cursorBeforeQuery = await readBackstopSweepCursor(cursorKey);
    let cursorWasReset = false;
    let candidateRows = await queryCandidates(cursorBeforeQuery);
    if (candidateRows.length === 0 && cursorBeforeQuery) {
      cursorWasReset = true;
      candidateRows = await queryCandidates(null);
    }
    const totalCandidateCount = candidateRows[0]?.totalCount ?? 0;
    const candidates = candidateRows.map(({ totalCount: _totalCount, ...candidate }) => candidate);
    result.checked = candidates.length;
    result.candidateLimitSkipped = Math.max(0, totalCandidateCount - candidates.length);
    setBackstopDeferredCandidates("stranded_recovery_wake_backstop", result.candidateLimitSkipped);
    const lastCandidate = candidates[candidates.length - 1] ?? null;
    const nextCursor =
      result.candidateLimitSkipped > 0 && lastCandidate ? lastCandidate.actionId : null;

    if (result.candidateLimitSkipped > 0) {
      logger.warn(
        {
          processed: candidates.length,
          // Deferred to the next tick of this rotating sweep, not dropped. See
          // the sibling comment in the resolved-dependency backstop above.
          deferredToNextTick: result.candidateLimitSkipped,
          skipped: result.candidateLimitSkipped,
          limit: candidateLimit,
          nextCursor,
        },
        "stranded recovery wake backstop deferred candidates past page limit",
      );
    } else if (backstopSweepCompletionPath({
      useCursor: true,
      cursorBeforeQuery,
      cursorWasReset,
      candidateLimitSkipped: result.candidateLimitSkipped,
    })) {
      // Sweep-completion signal (BLO-29722), same rationale as the sibling
      // backstop: this loop's 2-page sweep previously logged only its first
      // page, so 45 consecutive identical WARN lines at a pinned cursor were
      // indistinguishable from a starved tail. They were a healthy sweep.
      logger.info(
        {
          processed: candidates.length,
          limit: candidateLimit,
          sweptFromCursor: cursorBeforeQuery,
          completionPath: cursorWasReset ? "cursor_wrap" : "page_drained",
        },
        "stranded recovery wake backstop completed candidate sweep",
      );
    }

    for (const candidate of candidates) {
      // `backlog` is selected so the action cannot become a zombie, but it is folded rather
      // than woken: the status means "deliberately not dispatchable", so re-delivering an
      // owner wake would contradict the park. Resolving keeps the active set honest. This
      // runs ahead of the owner/cause/cooldown gates on purpose — those gates decide whether
      // a *wake* is worth attempting, and none of them apply to an action that is never
      // going to be serviced at all.
      if ((STRANDED_RECOVERY_WAKE_BACKSTOP_FOLD_ONLY_STATUSES as readonly string[])
        .includes(candidate.issueStatus)) {
        const resolutionNote =
          `Recovery action became stale because the source issue is parked in ${candidate.issueStatus}, `
          + "which is not dispatchable, so no sweep will re-drive its owner.";
        const resolved = await recoveryActionsSvc.resolveActiveForIssue({
          companyId: candidate.companyId,
          sourceIssueId: candidate.issueId,
          actionId: candidate.actionId,
          status: "cancelled",
          outcome: "cancelled",
          resolutionNote,
        });
        if (!resolved) {
          result.claimLost += 1;
          continue;
        }
        result.backlogParkedResolved += 1;
        result.issueIds.push(candidate.issueId);
        await logActivity(db, {
          companyId: candidate.companyId,
          actorType: "system",
          actorId: "stranded_recovery_wake_backstop",
          agentId: candidate.actionOwnerAgentId,
          runId: opts?.runId ?? null,
          action: "issue.recovery_action_resolved",
          entityType: "issue",
          entityId: candidate.issueId,
          details: {
            source: "recovery.stranded_recovery_wake_backstop",
            identifier: candidate.identifier,
            status: candidate.issueStatus,
            recoveryActionId: resolved.id,
            recoveryActionStatus: resolved.status,
            outcome: resolved.outcome,
            resolutionNote: resolved.resolutionNote,
            recoveryCause: candidate.actionCause,
            recoveryOwnerAgentId: candidate.actionOwnerAgentId,
          },
        });
        continue;
      }

      const ownerAgentId = candidate.actionOwnerAgentId;
      if (!ownerAgentId) {
        result.noOwnerSkipped += 1;
        continue;
      }
      if (
        candidate.actionCause === "workspace_validation_failed" ||
        candidate.actionCause === "configuration_incomplete"
      ) {
        result.causeSkipped += 1;
        continue;
      }
      if (strandedRecoveryWakeAttemptsExhausted({
        attemptCount: candidate.actionAttemptCount,
        maxAttempts: candidate.actionMaxAttempts,
        timeoutAt: candidate.actionTimeoutAt,
      }, now, false)) {
        const attemptBudgetReached = candidate.actionMaxAttempts !== null &&
          candidate.actionAttemptCount >= candidate.actionMaxAttempts;
        const pendingWake = !attemptBudgetReached && await hasPendingRecoveryWakeRun(candidate.actionId);
        const pendingWakeCeilingAt = new Date(
          new Date(candidate.actionCreatedAt).getTime()
          + recoveryActionBoundsConfig().timeoutMs * PENDING_RECOVERY_WAKE_CEILING_TIMEOUT_MULTIPLIER,
        );
        if (pendingWake && pendingWakeCeilingAt > now) {
          result.pendingWakeSkipped += 1;
          continue;
        }
        const retired = await recoveryActionsSvc.retireWakeAction({
          companyId: candidate.companyId,
          actionId: candidate.actionId,
          retiringBound: attemptBudgetReached
            ? "attempt_budget"
            : (pendingWake ? "pending_wake_ceiling" : "timeout_horizon"),
        });
        // PEN-3989: this gate is the horizon's DOMINANT retirement path, and it used to emit
        // nothing at all — no PEN-3000 counter, no source-row notice, only
        // `exhaustedSkipped += 1` on an in-memory tally that is logged and discarded. Because
        // `escalateExpiredWakeHorizons` (the path that does emit both) selects
        // `status = 'active'` and nothing else, retiring the row here makes it permanently
        // unselectable there, so the announcement was not deferred — it was lost. Four actions
        // retired silently this way on 2026-10-12; see `announceRecoveryHorizonRetirement`.
        //
        // `retireWakeAction` returns the updated row only when IT performed the transition
        // (its UPDATE is guarded on `retiring_bound IS NULL`), and `null` otherwise — so this
        // is exact transition evidence, not an inference, and a row another path already
        // retired cannot be announced twice from here.
        //
        // Gated on the horizon bounds (`timeout_horizon` and PEN-4006's
        // `pending_wake_ceiling`, see `isHorizonRetiringBound`): `attempt_budget` is a
        // different retirement with a different meaning, and PEN-3322's alerts key on the
        // horizon arm.
        if (retired && isHorizonRetiringBound(retired.retiringBound)) {
          try {
            await announceRecoveryHorizonRetirement(retired, {
              runId: opts?.runId ?? null,
              retiredBy: "stranded_recovery_wake_backstop",
            });
          } catch (error) {
            // Never abort the backstop for an announcement failure: the retirement is already
            // committed and the remaining candidates still need sweeping.
            logger.warn(
              { err: error, actionId: candidate.actionId, sourceIssueId: candidate.issueId },
              "failed to announce recovery wake horizon expiry from the stranded wake backstop",
            );
          }
        }
        result.exhaustedSkipped += 1;
        continue;
      }
      const lastAttemptAt = candidate.actionLastAttemptAt
        ? new Date(candidate.actionLastAttemptAt as Date | string)
        : null;
      if (lastAttemptAt && now.getTime() - lastAttemptAt.getTime() < cooldownMs) {
        result.cooldownSkipped += 1;
        continue;
      }
      // Split deliberately, and the order is load-bearing: this reproduces the exact
      // short-circuit of the single `||` it replaces, so a candidate held by a live run
      // still never evaluates the queued-wake probe. What changes is only that the two
      // arms are now countable apart. One counter over a union could not say whether the
      // queued-wake arm was doing any work at all, so BLO-19124 could not size a fix aimed
      // at it -- if the active-run arm dominates, an age bound on `hasQueuedIssueWake`
      // moves nothing and nobody could have told.
      if (await hasActiveExecutionPath(candidate.companyId, candidate.issueId, ownerAgentId)) {
        result.livePathSkipped += 1;
        continue;
      }
      if (await hasQueuedIssueWake(candidate.companyId, candidate.issueId, ownerAgentId)) {
        result.livePathQueuedWakeSkipped += 1;
        continue;
      }
      if (await hasPendingWakeInteraction(candidate.companyId, candidate.issueId)) {
        result.interactionSkipped += 1;
        continue;
      }
      if (await isAutomaticRecoverySuppressedByPauseHold(db, candidate.companyId, candidate.issueId, treeControlSvc)) {
        result.pauseHoldSkipped += 1;
        continue;
      }

      // Claim the retry before enqueueing. The persisted timestamp is both a cross-process
      // lease and a unique delivery token, so another sweep cannot reuse a completed wake if
      // this owner later becomes stranded again. If this process dies after the claim, the
      // cooldown expires and the same durable action is eligible on the next pass.
      const claimed = await db
        .update(issueRecoveryActions)
        .set({
          lastAttemptAt: now,
          updatedAt: now,
        })
        .where(and(
          eq(issueRecoveryActions.id, candidate.actionId),
           eq(issueRecoveryActions.companyId, candidate.companyId),
           eq(issueRecoveryActions.ownerAgentId, ownerAgentId),
           inArray(issueRecoveryActions.status, ["active", "escalated"]),
           isNull(issueRecoveryActions.retiringBound),
           or(isNull(issueRecoveryActions.lastAttemptAt), lt(issueRecoveryActions.lastAttemptAt, cooldownBefore)),
         ))
        .returning({ lastAttemptAt: issueRecoveryActions.lastAttemptAt })
        .then((rows) => rows[0] ?? null);
      if (!claimed) {
        result.claimLost += 1;
        continue;
      }
      const deliveryAttemptAt = claimed.lastAttemptAt ?? now;
      const idempotencyKey =
        `source_scoped_recovery_action:${candidate.actionId}:wake_backstop:${deliveryAttemptAt.getTime()}`;

      // BLO-32566: same escalation as `enqueueSourceScopedStrandedRecoveryWake`,
      // for the same reason. Both sites need it because they cover disjoint
      // issue statuses: that one fires from `reconcileStrandedAssignedIssues`
      // (todo/in_progress/in_review, re-escalating with an incremented
      // `attemptCount` on each sweep), while this backstop is the only re-wake
      // path for an action whose issue is `blocked` — see
      // `STRANDED_RECOVERY_WAKE_BACKSTOP_ISSUE_STATUSES`. Gating one and not the
      // other leaves the trap intact for half the status space.
      //
      // This site was NOT in the audit that produced this issue (that audit
      // named only the two paths in `enqueueSourceScopedStrandedRecoveryWake`),
      // so it is recorded here explicitly rather than left to be rediscovered.
      //
      // Read per candidate rather than joined into `queryCandidates`: it is one
      // query, taken only for candidates that have passed every gate and won the
      // claim — i.e. that are about to have a wake enqueued anyway — and this
      // loop already performs several per-candidate awaits (`hasActiveExecutionPath`,
      // `hasQueuedIssueWake`, `hasPendingWakeInteraction`). Keeping it out of the
      // paginated candidate query also leaves the `count(*) over()` page
      // accounting and the cursor semantics untouched.
      //
      // Inside the try deliberately. Everything between the claim above and this
      // try used to be pure string building, so nothing there could throw; this
      // is the first I/O in that window. Left outside, a transient failure would
      // escape the per-candidate catch, abort the whole sweep for every remaining
      // candidate, and leave this candidate's attempt claimed with no wake
      // delivered. Inside, it degrades exactly like an enqueue failure: counted,
      // logged, sweep continues.
      try {
        const backstopLatestRun = await getLatestIssueRun(candidate.companyId, candidate.issueId);
        const backstopEscalate = Boolean(backstopLatestRun?.statusOnlyDocumentWriteRefusedAt);
        const wake = await deps.enqueueWakeup(ownerAgentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "source_scoped_recovery_action",
          idempotencyKey,
          payload: withStrandedRecoveryWakeWorkClass({
            issueId: candidate.issueId,
            sourceIssueId: candidate.issueId,
            recoveryActionId: candidate.actionId,
            recoveryCause: candidate.actionCause,
            backstop: "stranded_recovery_wake_backstop",
          }, backstopEscalate),
          requestedByActorType: "system",
          requestedByActorId: null,
          contextSnapshot: withStrandedRecoveryWakeWorkClass({
            issueId: candidate.issueId,
            taskId: candidate.issueId,
            wakeReason: "source_scoped_recovery_action",
            skipIssueComment: true,
            source: "issue_recovery_action",
            recoveryActionId: candidate.actionId,
            sourceIssueId: candidate.issueId,
            recoveryCause: candidate.actionCause,
            backstop: "stranded_recovery_wake_backstop",
          }, backstopEscalate),
          expectedLockOwnerState: {
            executionRunId: candidate.executionRunId,
            checkoutRunId: candidate.checkoutRunId,
            assigneeAgentId: candidate.assigneeAgentId,
          },
        });
        if (!wake) {
          await recoveryActionsSvc.recordNonDeliverySweep({
            companyId: candidate.companyId,
            actionId: candidate.actionId,
            expectedOwnerAgentId: ownerAgentId,
            expectedLastAttemptAt: deliveryAttemptAt,
          });
          result.deferredOrFailed += 1;
          continue;
        }

        result.healed += 1;
        result.issueIds.push(candidate.issueId);
        await logActivity(db, {
          companyId: candidate.companyId,
          actorType: "system",
          actorId: "stranded_recovery_wake_backstop",
          agentId: ownerAgentId,
          runId: opts?.runId ?? null,
          action: "issue.updated",
          entityType: "issue",
          entityId: candidate.issueId,
          details: {
            source: "recovery.stranded_recovery_wake_backstop",
            identifier: candidate.identifier,
            status: candidate.issueStatus,
            wakeupRunId: wake.id,
            recoveryActionId: candidate.actionId,
            recoveryCause: candidate.actionCause,
            recoveryOwnerAgentId: ownerAgentId,
            idempotencyKey,
            // BLO-32566 AC: the refusal must be discoverable without reading the
            // blocked issue's own documents, which is the surface the previous
            // two occurrences were reported on and lost. The refusal fact itself
            // is queryable as `heartbeat_runs.status_only_document_write_refused_at`;
            // this records the *consequence* on the company activity stream, so
            // "which issues escalated off status-only, and when" is answerable
            // without knowing which incident to go read.
            recoveryWorkClass: backstopEscalate ? "planning_only" : "status_only",
            escalatedAfterDocumentWriteRefusal: backstopEscalate,
            documentWriteRefusedRunId: backstopEscalate ? backstopLatestRun?.id ?? null : null,
          },
        });
      } catch (err) {
        await recoveryActionsSvc.recordNonDeliverySweep({
          companyId: candidate.companyId,
          actionId: candidate.actionId,
          expectedOwnerAgentId: ownerAgentId,
          expectedLastAttemptAt: deliveryAttemptAt,
        });
        result.deferredOrFailed += 1;
        result.enqueueFailed += 1;
        logger.warn(
          { err, issueId: candidate.issueId, agentId: ownerAgentId, recoveryActionId: candidate.actionId },
          "failed to redeliver stranded recovery wake from backstop",
        );
      }
    }

    // After the page, not before: see the sibling comment in the resolved-dependency
    // backstop above. A throw mid-page must cost a duplicate pass, never a skipped one.
    await writeBackstopSweepCursor(cursorKey, nextCursor);

    if (result.healed > 0) {
      logger.warn(
        { healed: result.healed, issueIds: result.issueIds },
        "stranded recovery wake backstop redelivered undelivered recovery-action wakes",
      );
    } else if (result.checked > 0) {
      // The all-skipped sweep is the one that matters and it used to be the one that said
      // nothing: the healed>0 branch above was the only log here, and both callers in
      // index.ts log `reconcileIssueGraphLiveness` only when `escalationsCreated` or
      // `dependencyWakesHealed` moved. So a sweep that examined a full page of candidates
      // and redelivered none emitted no record at all, and the per-gate counters below were
      // computed and dropped on the floor. That is why BLO-19124 could measure the symptom
      // (actions reaching their 6h horizon at attemptCount 0-1 of a 5-attempt budget) but
      // not the cause: nothing said which gate consumed the ~11 unused redelivery slots.
      // `info` rather than `warn` because this fires on the 30s scheduler tick and an
      // idle-but-healthy fleet legitimately skips every candidate (live path, cooldown).
      // The value is the time series, not any single line.
      logger.info(
        {
          checked: result.checked,
          noOwnerSkipped: result.noOwnerSkipped,
          causeSkipped: result.causeSkipped,
          exhaustedSkipped: result.exhaustedSkipped,
          pendingWakeSkipped: result.pendingWakeSkipped,
          cooldownSkipped: result.cooldownSkipped,
          livePathSkipped: result.livePathSkipped,
          livePathQueuedWakeSkipped: result.livePathQueuedWakeSkipped,
          interactionSkipped: result.interactionSkipped,
          pauseHoldSkipped: result.pauseHoldSkipped,
          claimLost: result.claimLost,
          candidateLimitSkipped: result.candidateLimitSkipped,
          deferredOrFailed: result.deferredOrFailed,
          enqueueFailed: result.enqueueFailed,
          backlogParkedResolved: result.backlogParkedResolved,
        },
        "stranded recovery wake backstop redelivered nothing this sweep",
      );
    }

    for (const [reason, count] of [
      ["no_owner", result.noOwnerSkipped], ["cause", result.causeSkipped],
      ["exhausted", result.exhaustedSkipped], ["pending_wake", result.pendingWakeSkipped],
      ["cooldown", result.cooldownSkipped],
      ["live_path", result.livePathSkipped],
      ["live_path_queued_wake", result.livePathQueuedWakeSkipped],
      ["interaction", result.interactionSkipped],
      ["pause_hold", result.pauseHoldSkipped], ["claim_lost", result.claimLost],
      ["deferred_or_failed", result.deferredOrFailed], ["enqueue_failed", result.enqueueFailed],
    ] as const) {
      for (let i = 0; i < count; i++) recordBackstopCandidateSkipped("stranded_recovery_wake_backstop", reason);
    }
    if (result.candidateLimitSkipped === 0) recordBackstopSweepCompleted("stranded_recovery_wake_backstop");

    return result;
  }

  const reconcileResolvedDependencyWakeBackstop = serializeSweepInvocations(
    reconcileResolvedDependencyWakeBackstopImpl,
  );

  const reconcileStrandedRecoveryWakeBackstop = serializeSweepInvocations(
    reconcileStrandedRecoveryWakeBackstopImpl,
  );

  /**
   * Serialized like its sibling backstops: two overlapping passes would both read the same
   * pre-hand-back budget count and could spend the per-issue budget twice on one row.
   */
  const reconcileStrandedRecoveryHandBacks = serializeSweepInvocations(
    reconcileStrandedRecoveryHandBacksImpl,
  );

  type ReconcileIssueGraphLivenessOpts = {
    runId?: string | null;
    force?: boolean;
    lookbackHours?: number;
    issueCreatedAtGte?: Date | null;
    now?: Date;
    reescalationCooldownMs?: number;
    unchangedTargetSuppressionMs?: number;
    /** Idle bound after which an untouched recovery row is retired (BLO-28957). 0 disables. */
    abandonedRecoveryMs?: number;
    /** Join key onto the chain's `periodic heartbeat recovery pass timing` line (BLO-56185). */
    recoveryChainId?: string;
  };

  /**
   * BLO-56185 AC3. Pass 2 of the recovery chain went from 50-357s to 862s on 2026-11-12
   * and nothing recorded what it was spending that time on: its result object is logged
   * only when the pass changed graph state, and it carried no population at all. This
   * emits ONE line per pass, unconditionally, mirroring the stranded sweep's
   * `stranded assigned issue sweep phase timing` (BLO-48950 AC2). Read `population`
   * against `phases`: growth in the former with flat per-phase cost is load; flat
   * population with growing phase cost is per-candidate slowness or pool starvation
   * (check `paperclip_db_pool_waiting_queries` before calling it either).
   */
  async function reconcileIssueGraphLiveness(opts?: ReconcileIssueGraphLivenessOpts) {
    const passTimer = createPassTimer();
    let population: Record<string, number> | null = null;
    let result: Awaited<ReturnType<typeof reconcileIssueGraphLivenessTimed>> | null = null;
    try {
      result = await reconcileIssueGraphLivenessTimed(opts, passTimer, (counts) => {
        population = counts;
      });
      return result;
    } finally {
      // Bare catch for the same reason as the stranded sweep's phase-timing line: a
      // throw from a `finally` replaces the pass's real error.
      try {
        logger.info(
          {
            recoveryChainId: opts?.recoveryChainId,
            ...passTimer.summary(),
            population,
            // null when the pass threw before producing a result.
            counts: result
              ? {
                findings: result.findings,
                escalationsCreated: result.escalationsCreated,
                existingEscalations: result.existingEscalations,
                skipped: result.skipped,
                staleEscalationsChecked: result.staleEscalationsChecked,
                dependencyWakeBackstopChecked: result.dependencyWakeBackstopChecked,
                dependencyWakeCandidateLimitSkipped: result.dependencyWakeCandidateLimitSkipped,
                strandedRecoveryWakeBackstopChecked: result.strandedRecoveryWakeBackstopChecked,
                failedSweeps: result.failedSweeps,
              }
              : null,
          },
          "issue graph liveness phase timing",
        );
      } catch {
        // Intentionally empty — see above.
      }
    }
  }

  async function reconcileIssueGraphLivenessTimed(
    opts: ReconcileIssueGraphLivenessOpts | undefined,
    passTimer: PassTimer,
    reportPopulation: (counts: Record<string, number>) => void,
  ) {
    const collected = await collectIssueGraphLiveness(passTimer).catch((error: unknown) => {
      // PEN-4652: the cold-`in_review` gauge is published from this snapshot, so
      // a failed collect has to mark it stale. Without this the previous pass's
      // ages keep being served and read as current — the freezing-at-last-value
      // failure the freshness gauge exists to make visible.
      setColdInReviewIssueMetricsRefreshSuccess(false);
      throw error;
    });
    reportPopulation({
      ...collected.population,
      findings: collected.findings.length,
      escalationBlindFindings: collected.escalationBlindFindings.length,
    });

    // PEN-4652: publish the cold-`in_review` gauge from the verdicts this pass
    // has ALREADY computed, before anything narrows them.
    //
    // Unfiltered by `issueCreatedAtGte` on purpose, for the same reason the
    // stale-escalation re-check below is: that knob narrows which findings may
    // CREATE escalations, and the pre-cutoff backlog is precisely the
    // population this gauge exists to make visible. Filtering here would hide
    // the oldest rows — the ones whose invisibility is the defect.
    //
    // Reads the MINTING view (`findings`) rather than `escalationBlindFindings`:
    // an open escalation is a real, owned action path, so a row somebody is
    // already on is attended and should leave the gauge. That makes the series
    // measure the UNATTENDED backlog, which is the number escalation policy
    // should be set against. The escalation-blind view deliberately pretends
    // those paths are absent and would double-count them.
    //
    // Emitted here rather than on the scrape-metrics collector tick, which is
    // where this gauge first lived: the collector would have had to re-derive
    // "cold" in SQL as a second copy of `hasExplicitWaitingPath`, and that copy
    // was measurably wrong (see cold-in-review-gauge.ts). The cost is that the
    // series exists on the workers tier only and refreshes once per recovery
    // chain, NOT once per 30s tick — the chain routinely outlives one interval.
    // That is the right cadence anyway: the state it measures moves in hours to
    // weeks, and tying it to the classifier means it cannot report a verdict the
    // classifier did not reach.
    setColdInReviewIssueOldestAgeMetrics(
      coldInReviewGaugeEntries(
        collected.findings,
        new Map(collected.issues.map((issue) => [issue.id, issue])),
        collected.now,
      ),
      new Set(collected.agents.map((agent) => agent.id)),
    );
    setColdInReviewIssueMetricsRefreshSuccess(true);

    let findings = collected.findings;
    // BLO-29601: run the premise re-check FIRST, so a sweep that closes a dead
    // escalation does it before anything downstream reads the escalation as an owned
    // action path. Unfiltered by `issueCreatedAtGte` on purpose: that knob narrows which
    // findings may CREATE escalations, and applying it here would leave the pre-cutoff
    // backlog — the population this exists to drain — permanently unreachable.
    const staleEscalationCleanup = await passTimer.time("autoResolveStaleEscalations", () =>
      autoResolveStaleLivenessEscalations(
        collected.escalationBlindFindings,
        { runId: opts?.runId ?? null },
      ));
    if (opts?.issueCreatedAtGte) {
      const findingIssueIds = [...new Set(findings.map((finding) => finding.recoveryIssueId))];
      const eligibleIssueIds = new Set(
        findingIssueIds.length === 0
          ? []
          : (await db
              .select({ id: issues.id })
              .from(issues)
              .where(and(
                inArray(issues.id, findingIssueIds),
                gte(issues.createdAt, opts.issueCreatedAtGte),
              )))
              .map((issue) => issue.id),
      );
      findings = findings.filter((finding) => eligibleIssueIds.has(finding.recoveryIssueId));
    }
    const experimentalSettings = await instanceSettings.getExperimental();
    const autoRecoveryEnabled = asBoolean(
      experimentalSettings.enableIssueGraphLivenessAutoRecovery,
      true,
    ) || opts?.force === true;
    const lookbackHours = normalizeIssueGraphLivenessAutoRecoveryLookbackHours(
      opts?.lookbackHours ?? experimentalSettings.issueGraphLivenessAutoRecoveryLookbackHours,
    );
    const now = opts?.now ?? new Date();
    // `lookbackHours` is now a min-staleness threshold (post-2026-05-06
    // RCA gate inversion). Escalate when an issue has been silently quiet
    // for at least this long.
    const staleAt = new Date(now.getTime() - lookbackHours * 60 * 60 * 1000);
    // Shared with the preview so the paired operator endpoints cannot disagree
    // about the default windows (BLO-27676 review).
    const { reescalationCooldownMs, unchangedTargetSuppressionMs } =
      normalizeLivenessSuppressionWindows(opts);
    const obsoleteRecoveryCleanup = await passTimer.time("retireObsoleteRecoveries", () =>
      retireObsoleteLivenessRecoveryIssues(findings, {
        now,
        abandonedAfterMs: Math.max(
          0,
          Math.floor(asNumber(opts?.abandonedRecoveryMs, DEFAULT_LIVENESS_ABANDONED_RECOVERY_MS)),
        ),
      }));
    const activityByIssueKey = await passTimer.time("loadRecoveryActivity", () =>
      loadLivenessRecoveryIssueLastActivityByKey(findings));
    const doneRecoveryBlockerCleanup = await passTimer.time("retireDoneRecoveryBlockers", () =>
      retireDoneLivenessRecoveryBlockers());
    const result = {
      findings: findings.length,
      autoRecoveryEnabled,
      lookbackHours,
      cutoff: staleAt.toISOString(),
      escalationsCreated: 0,
      existingEscalations: 0,
      skipped: 0,
      skippedAutoRecoveryDisabled: 0,
      skippedOutsideLookback: 0,
      skippedReescalationCooldown: 0,
      skippedUnchangedTarget: 0,
      obsoleteRecoveriesRetired: obsoleteRecoveryCleanup.retired,
      // BLO-29601. `findings` above was collected BEFORE these closures landed, so the
      // subjects freed by this pass still carry their (now-cancelled) escalation as a
      // waiting path in the minting view and cannot be re-escalated on this same tick.
      // That is the wanted shape: closing a dead escalation should not immediately mint
      // a replacement. A subject that is genuinely still stuck re-fires next sweep,
      // through the normal staleness and cooldown gates.
      staleEscalationsChecked: staleEscalationCleanup.checked,
      staleEscalationsAutoResolved: staleEscalationCleanup.autoResolved,
      staleEscalationsPremiseStillTrueSkipped: staleEscalationCleanup.premiseStillTrueSkipped,
      staleEscalationsUnparsableSkipped: staleEscalationCleanup.unparsableSkipped,
      staleEscalationsLiveRunSkipped: staleEscalationCleanup.liveRunSkipped,
      staleEscalationRunsReleased: staleEscalationCleanup.runsReleased,
      staleEscalationBlockerRelationsRemoved: staleEscalationCleanup.blockerRelationsRemoved,
      staleEscalationAutoResolvedIssueIds: staleEscalationCleanup.autoResolvedIssueIds,
      obsoleteRecoveriesActiveSkipped: obsoleteRecoveryCleanup.activeSkipped,
      // Breakout of the dominant `activeSkipped` arm. `activeSkipped` stays the
      // total so existing consumers keep working; this names the "source is
      // still open" rows specifically -- rows still being held. Rows deferred by
      // an in-flight run are `activeSkipped - sourceStillOpenSkipped`.
      obsoleteRecoveriesSourceStillOpenSkipped: obsoleteRecoveryCleanup.sourceStillOpenSkipped,
      // Rows that fell THROUGH that skip because the row itself went untouched
      // past `abandonedRecoveryMs` (BLO-28957). These are the retirements that
      // hand a source its wake path back, so this is the counter to watch when
      // asking whether the bound is firing -- and, if it climbs while
      // `escalationsCreated` climbs with it one cooldown later, whether it is
      // firing on rows that should have been left alone.
      obsoleteRecoveriesAbandonedRetired: obsoleteRecoveryCleanup.abandonedRetired,
      obsoleteRecoveryBlockerRelationsRemoved: obsoleteRecoveryCleanup.blockerRelationsRemoved,
      // Edge cleared but the status restore did not land -- the source is left
      // in the `blocked_without_blockers` trigger state. Non-zero means the
      // detector has been silently re-armed against those sources.
      obsoleteRecoveryBlockerPruneRestoreDegraded: obsoleteRecoveryCleanup.blockerPruneRestoreDegraded,
      doneRecoveryBlockerRelationsRemoved: doneRecoveryBlockerCleanup.blockerRelationsRemoved,
      doneRecoveryBlockerPruneRestoreDegraded: doneRecoveryBlockerCleanup.blockerPruneRestoreDegraded,
      restoredExecutionRecoveryActionsDischarged: 0,
      restoredExecutionRecoveryActionIssueIds: [] as string[],
      dependencyWakeBackstopChecked: 0,
      dependencyWakesHealed: 0,
      dependencyWakeExistingSkipped: 0,
      dependencyWakeLivePathSkipped: 0,
      dependencyWakeInteractionSkipped: 0,
      dependencyWakePauseHoldSkipped: 0,
      dependencyWakeNotReadySkipped: 0,
      dependencyWakeCandidateLimitSkipped: 0,
      dependencyWakeDeferredOrFailed: 0,
      dependencyWakeEnqueueFailed: 0,
      dependencyWakeIssueIds: [] as string[],
      strandedRecoveryWakeBackstopChecked: 0,
      strandedRecoveryWakesHealed: 0,
      strandedRecoveryWakeExhaustedSkipped: 0,
      strandedRecoveryWakeCooldownSkipped: 0,
      strandedRecoveryWakeLivePathSkipped: 0,
      strandedRecoveryWakeDeferredOrFailed: 0,
      strandedRecoveryWakeEnqueueFailed: 0,
      strandedRecoveryWakeIssueIds: [] as string[],
      expiredRecoveryHorizonsEscalated: 0,
      expiredRecoveryHorizonsNeverDelivered: 0,
      expiredRecoveryHorizonsNeverDeliveredButWorked: 0,
      expiredRecoveryHorizonsAnnounced: 0,
      expiredRecoveryHorizonIssueIds: [] as string[],
      issueIds: [] as string[],
      escalationIssueIds: [] as string[],
      retiredRecoveryIssueIds: obsoleteRecoveryCleanup.retiredIssueIds,
      // Names the action-scoped sweeps that threw this tick (PEN-4094). Empty is the healthy
      // reading; their counters above read zero either way, so this is what tells a failed
      // sweep apart from a quiet one.
      failedSweeps: [] as ActionScopedSweepName[],
    };

    // PEN-4094: isolated, so a throw from any one of these cannot skip the others for this
    // tick. Each is itself a recovery backstop; see `runActionScopedRecoverySweeps`.
    const actionScopedSweeps = await runActionScopedRecoverySweeps({
      resolvedDependencyWakeBackstop: () => passTimer.time("sweep.resolvedDependencyWakeBackstop", () =>
        reconcileResolvedDependencyWakeBackstop({
          runId: opts?.runId ?? null,
        })),
      // PEN-3976. Ordered ahead of the two sweeps below, and that is load-bearing rather than
      // stylistic: a dischargeable action should not be woken for (the stranded backstop) or
      // escalated with an announcement comment (the horizon sweep) one tick before it is
      // discharged. Like them it is independent of liveness findings and stays enabled when
      // automatic liveness escalation is off, because it retires an already-committed action
      // rather than creating recovery work.
      restoredExecutionRecoveryActions: () => passTimer.time("sweep.restoredExecutionRecoveryActions", () =>
        reconcileRestoredExecutionRecoveryActions({
          runId: opts?.runId ?? null,
          now,
        })),
      // This sibling backstop is independent of liveness findings and remains enabled even
      // when automatic liveness escalation is disabled: it only redelivers an already-committed
      // recovery action rather than creating or re-routing recovery work.
      strandedRecoveryWakeBackstop: () => passTimer.time("sweep.strandedRecoveryWakeBackstop", () =>
        reconcileStrandedRecoveryWakeBackstop({
          runId: opts?.runId ?? null,
          now,
        })),
      // Also independent of liveness findings, and for the same reason: this only retires an
      // already-committed action that has stopped waking anyone, so it must keep running when
      // automatic liveness escalation is disabled. It is the pass that stops a spent recovery
      // from reading as healthy (BLO-24662).
      expiredRecoveryWakeHorizons: () => passTimer.time("sweep.expiredRecoveryWakeHorizons", () =>
        reconcileExpiredRecoveryWakeHorizons({
          runId: opts?.runId ?? null,
          now,
        })),
    });
    result.failedSweeps = actionScopedSweeps.failedSweeps;

    const dependencyWakeBackstop = actionScopedSweeps.resolvedDependencyWakeBackstop;
    if (dependencyWakeBackstop) {
      result.dependencyWakeBackstopChecked = dependencyWakeBackstop.checked;
      result.dependencyWakesHealed = dependencyWakeBackstop.healed;
      result.dependencyWakeExistingSkipped = dependencyWakeBackstop.existingWakeSkipped;
      result.dependencyWakeLivePathSkipped = dependencyWakeBackstop.livePathSkipped;
      result.dependencyWakeInteractionSkipped = dependencyWakeBackstop.interactionSkipped;
      result.dependencyWakePauseHoldSkipped = dependencyWakeBackstop.pauseHoldSkipped;
      result.dependencyWakeNotReadySkipped = dependencyWakeBackstop.notReadySkipped;
      result.dependencyWakeCandidateLimitSkipped = dependencyWakeBackstop.candidateLimitSkipped;
      result.dependencyWakeDeferredOrFailed = dependencyWakeBackstop.deferredOrFailed;
      result.dependencyWakeEnqueueFailed = dependencyWakeBackstop.enqueueFailed;
      result.dependencyWakeIssueIds = dependencyWakeBackstop.issueIds;
    }

    const restoredExecutionDischarges = actionScopedSweeps.restoredExecutionRecoveryActions;
    if (restoredExecutionDischarges) {
      result.restoredExecutionRecoveryActionsDischarged = restoredExecutionDischarges.discharged;
      result.restoredExecutionRecoveryActionIssueIds = restoredExecutionDischarges.issueIds;
    }

    const strandedRecoveryWakeBackstop = actionScopedSweeps.strandedRecoveryWakeBackstop;
    if (strandedRecoveryWakeBackstop) {
      result.strandedRecoveryWakeBackstopChecked = strandedRecoveryWakeBackstop.checked;
      result.strandedRecoveryWakesHealed = strandedRecoveryWakeBackstop.healed;
      result.strandedRecoveryWakeExhaustedSkipped = strandedRecoveryWakeBackstop.exhaustedSkipped;
      result.strandedRecoveryWakeCooldownSkipped = strandedRecoveryWakeBackstop.cooldownSkipped;
      // Stays the union total, which is what this field has always meant. The per-arm split
      // lives on the sweep result and the metric; widening this roll-up would only add an
      // unread field, while leaving it at the active-run arm alone would silently under-report.
      result.strandedRecoveryWakeLivePathSkipped = strandedRecoveryWakeBackstop.livePathSkipped
        + strandedRecoveryWakeBackstop.livePathQueuedWakeSkipped;
      result.strandedRecoveryWakeDeferredOrFailed = strandedRecoveryWakeBackstop.deferredOrFailed;
      result.strandedRecoveryWakeEnqueueFailed = strandedRecoveryWakeBackstop.enqueueFailed;
      result.strandedRecoveryWakeIssueIds = strandedRecoveryWakeBackstop.issueIds;
    }

    const expiredHorizons = actionScopedSweeps.expiredRecoveryWakeHorizons;
    if (expiredHorizons) {
      result.expiredRecoveryHorizonsEscalated = expiredHorizons.escalated;
      result.expiredRecoveryHorizonsNeverDelivered = expiredHorizons.neverDelivered;
      // BLO-19124: propagated, not just counted internally. Without it the sweep result cannot
      // distinguish "the wake channel refused and nothing got done" from "the wake channel
      // refused but the issue was worked anyway", which is the split that decides whether a
      // never-delivered spike is a scheduler incident or a discharge-bookkeeping gap.
      result.expiredRecoveryHorizonsNeverDeliveredButWorked = expiredHorizons.neverDeliveredButWorked;
      result.expiredRecoveryHorizonsAnnounced = expiredHorizons.announced;
      result.expiredRecoveryHorizonIssueIds = expiredHorizons.issueIds;
    }

    if (!autoRecoveryEnabled) {
      result.skippedAutoRecoveryDisabled = findings.length;
      return result;
    }

    for (const finding of findings) {
      if (!isLivenessFindingStaleEnoughForEscalation(finding, staleAt, activityByIssueKey)) {
        // Field name preserved for back-compat with existing telemetry/dashboards.
        result.skippedOutsideLookback += 1;
        result.skipped += 1;
        continue;
      }
      // The operator's forced run is uncapped: its preview promises to create them all.
      if (!opts?.force && result.escalationsCreated >= MAX_AUTOMATIC_LIVENESS_ESCALATIONS_PER_PASS) {
        result.skipped += 1;
        continue;
      }
      const escalation = await passTimer.time("escalate", () => createIssueGraphLivenessEscalation({
        finding,
        runId: opts?.runId ?? null,
        now,
        reescalationCooldownMs,
        unchangedTargetSuppressionMs,
      }));
      if (escalation.kind === "created") {
        result.escalationsCreated += 1;
        result.issueIds.push(finding.issueId);
        result.escalationIssueIds.push(escalation.escalationIssueId);
      } else if (escalation.kind === "existing") {
        result.existingEscalations += 1;
        result.issueIds.push(finding.issueId);
        result.escalationIssueIds.push(escalation.escalationIssueId);
      } else if (escalation.kind === "suppressed") {
        // `skippedReescalationCooldown` is the aggregate across BOTH suppressors
        // and is kept stable for existing dashboards; `skippedUnchangedTarget` is
        // the subset attributable to the target-state gate, so the true
        // cooldown-only count is the difference.
        result.skippedReescalationCooldown += 1;
        if (escalation.reason === "unchanged_target") result.skippedUnchangedTarget += 1;
        result.skipped += 1;
      } else {
        result.skipped += 1;
      }
    }

    return result;
  }

  function readRecoveryTimerIntervalMs(raw: unknown, fallback: number) {
    return Math.max(1, Math.floor(asNumber(raw, fallback)));
  }

  // Surface a pool that never recovered within the capacity auto-retry budget
  // (PEN-382). Coalesced per (company, target): a pool outage exhausts
  // many agents' retries at once, so the escalation is keyed on the target —
  // one open issue per pool, not one per cancelled run.
  //
  // ## The identifiers still say `ccrotate`; the prose deliberately does not
  //
  // ccrotate was removed 2026-08-19 and Penstock owns capacity server-side, so
  // BLO-29494 AC6 asked for the retired name to stop reaching operators. Only
  // the operator-facing title/description were changed. `originKind`,
  // `originId` and the `ccrotateTarget` field keep their names on purpose:
  // they are an identity contract, not a description. `findOpen` below matches
  // on (originKind, originId) and the partial unique index
  // `issues_active_ccrotate_capacity_exhaustion_uq` enforces it, so renaming
  // them would need a persisted-value migration plus a read-compatibility shim
  // for every already-open escalation — all to restate what this comment says
  // in one place. See ccrotate-target.ts, which keeps the same split for the
  // same reason. Do not "finish" this by renaming the key.
  async function escalateCcrotateCapacityExhausted(input: {
    companyId: string;
    ccrotateTarget: string;
    agentId: string;
    agentName: string | null;
    runId: string;
    attempts: number;
  }): Promise<{ kind: "created" | "coalesced"; issueId: string }> {
    const originId = input.ccrotateTarget;
    const findOpen = () =>
      db
        .select({ id: issues.id })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, input.companyId),
            eq(issues.originKind, RECOVERY_ORIGIN_KINDS.ccrotateCapacityExhausted),
            eq(issues.originId, originId),
            isNull(issues.hiddenAt),
            notInArray(issues.status, ["done", "cancelled"]),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);

    const existing = await findOpen();
    if (existing) return { kind: "coalesced", issueId: existing.id };

    const agentLabel = input.agentName
      ? `${input.agentName} (${input.agentId})`
      : input.agentId;
    try {
      const created = await issuesSvc.create(input.companyId, {
        title: `Penstock capacity exhausted — ${input.ccrotateTarget}`,
        description: [
          `The **${input.ccrotateTarget}** provider pool did not recover within the auto-retry budget.`,
          "",
          `- Agent: ${agentLabel}`,
          `- Cancelled run: ${input.runId}`,
          `- Retry attempts before giving up: ${input.attempts}`,
          "",
          "Agent runs are deferring and then cancelling because the Penstock capacity gate reports no usable capacity for this pool, and no future reset was advertised within the retry window. Capacity is managed server-side by Penstock, so the lever is this pool's Penstock provider capacity — there is no per-pool token to refresh here. This issue is coalesced per pool, so it represents the whole outage rather than a single run — mark it done once the pool recovers.",
        ].join("\n"),
        status: "todo",
        priority: "high",
        originKind: RECOVERY_ORIGIN_KINDS.ccrotateCapacityExhausted,
        originId,
      });
      return { kind: "created", issueId: created.id };
    } catch (error) {
      // Lost the check-then-create race to a concurrent exhaustion of the same
      // pool. The partial unique index issues_active_ccrotate_capacity_exhaustion_uq
      // guarantees only one open escalation per (company, target), so coalesce
      // onto whoever won the insert rather than surfacing the conflict. PEN-382.
      const conflict = unwrapDatabaseConflictError(error);
      const isDedupeConflict =
        conflict?.code === "23505" &&
        (conflict.constraint === "issues_active_ccrotate_capacity_exhaustion_uq" ||
          (typeof conflict.message === "string" &&
            conflict.message.includes("issues_active_ccrotate_capacity_exhaustion_uq")));
      if (!isDedupeConflict) throw error;
      const winner = await findOpen();
      if (winner) return { kind: "coalesced", issueId: winner.id };
      throw error;
    }
  }

  async function closeRecoveredCcrotateCapacityEscalations(input: {
    companyId: string;
    ccrotateTarget: string;
    runId: string;
    now: Date;
  }): Promise<{ closed: number; issueIds: string[] }> {
    const openEscalations = await db
      .select({ id: issues.id })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, input.companyId),
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.ccrotateCapacityExhausted),
          eq(issues.originId, input.ccrotateTarget),
          isNull(issues.hiddenAt),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );

    const issueIds = openEscalations.map((issue) => issue.id);
    if (issueIds.length === 0) return { closed: 0, issueIds: [] };

    const closedIssueIds: string[] = [];
    for (const issueId of issueIds) {
      const updated = await db
        .update(issues)
        .set({
          status: "done",
          completedAt: input.now,
          cancelledAt: null,
          checkoutRunId: null,
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(issues.id, issueId),
            eq(issues.companyId, input.companyId),
            eq(issues.originKind, RECOVERY_ORIGIN_KINDS.ccrotateCapacityExhausted),
            eq(issues.originId, input.ccrotateTarget),
            isNull(issues.hiddenAt),
            notInArray(issues.status, ["done", "cancelled"]),
          ),
        )
        .returning({ id: issues.id })
        .then((rows) => rows[0] ?? null);
      if (!updated) continue;
      closedIssueIds.push(issueId);

      await issuesSvc.addComment(
        issueId,
        [
          "Penstock capacity recovered for this pool; closing stale escalation.",
          "",
          `- Target: ${input.ccrotateTarget}`,
          `- Recovery run: \`${input.runId}\``,
          `- Recovered at: ${input.now.toISOString()}`,
        ].join("\n"),
        { runId: input.runId },
      );

      await logActivity(db, {
        companyId: input.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: input.runId,
        action: "issue.ccrotate_capacity_recovered",
        entityType: "issue",
        entityId: issueId,
        details: {
          source: "recovery.close_recovered_ccrotate_capacity_escalations",
          ccrotateTarget: input.ccrotateTarget,
        },
      });
    }

    return { closed: closedIssueIds.length, issueIds: closedIssueIds };
  }

  /**
   * PEN-3739 — drain `deferred_issue_execution` wakes on issues that hold no
   * execution lock.
   *
   * The sibling of {@link restoreStrandedCheckoutPromotions}, for the same
   * reason and at the same call site. Two components promote a deferred wake,
   * and only one of them is a repair mechanism:
   *
   * - `releaseIssueExecutionAndPromote` (heartbeat.ts) drains the backlog
   *   whenever a run finalizes on the issue. It is lock-blind, so it DOES reach
   *   these rows — this drain is not covering an unreachable state, and the
   *   earlier framing of it as one is wrong.
   * - `sweepStaleIssueLocks` selects on `checkout_run_id is not null or
   *   execution_run_id is not null`, and its own repair nulls both. Every pass
   *   mints rows the next pass cannot select.
   *
   * So the wake's only promoter is "the next run that finalizes on this issue",
   * and whether one is coming is a property of the issue's future traffic, not
   * of the wake. On an ACTIVE issue it clears eventually — unbounded, measured
   * at 89.8h. On a QUIET one — work finished, nothing further scheduled —
   * nothing is coming at all. The second population is what this drains.
   *
   * ## The predicate is `execution_run_id`, not both lock columns
   *
   * PEN-3739 states the condition as "both lock columns NULL", inherited from
   * the restore drain above. The deferral gate does not read `checkout_run_id`:
   * `shouldDeferAgainstActiveRun` is computed from `activeExecutionRun`, which
   * is derived from `issues.execution_run_id` alone. A row holding a checkout
   * lock with no execution lock is therefore equally stranded, and a both-NULL
   * predicate would skip it. Widening a *promote* arm is normally the dangerous
   * direction; it is safe here only because of the next section.
   *
   * ## It re-enters `enqueueWakeup` rather than reimplementing promotion
   *
   * The promotion in `releaseIssueExecutionAndPromote` is a ~350-line inline
   * loop, and every branch in it — external-wait yield, agent invokability,
   * subtree pause holds, the BLO-23206 self-authored-and-self-directed terminal
   * suppression, comment-reopen of closed rows, zero-token session-reset
   * supersession — reads the FINALIZING RUN (`run.id`, `run.agentId`,
   * `run.companyId`, `run.responsibleUserId`). A drain has no finalizing run, so
   * copying it would mean inventing four substitutes, and BLO-33144's own
   * comment names that hazard: the drain and the steady-state path must not
   * diverge. `sweepStaleIssueLocks` already carries a second copy of that loop;
   * a third would be the one that rots.
   *
   * Re-entering the live entry point also dissolves the race rather than
   * guarding against it. If a run claims the issue between this scan and the
   * re-enqueue, `enqueueWakeup` reads `execution_run_id`, sees it set, and
   * re-defers — the ordinary outcome, no duplicate run and no lost wake. The
   * correct move was not to invent a guard but to not bypass the one that
   * exists. That is also why the wider predicate above cannot force a run past a
   * live holder.
   *
   * ## Order of operations: enqueue first, cancel only on a delivered wake
   *
   * Cancel-then-enqueue would destroy the wake on any path where `enqueueWakeup`
   * declines, and it declines on nine non-delivery paths plus a 409 throw for a
   * non-invokable agent or an exhausted budget. Enqueue-then-cancel can at worst
   * leave a redundant wake behind if this process dies mid-pair, and a redundant
   * wake is absorbed by the very deferral this row is about. Losing an order is
   * the failure being fixed; duplicating one is not.
   *
   * ## Declining is never permission to cancel
   *
   * The "leave" arm covers a declined enqueue precisely because the decline may
   * be transient (cooldown, provider capacity) or may BE a re-deferral that
   * coalesced into the very row we would be cancelling. The row stays, the next
   * pass retries, and {@link LOCKLESS_DEFERRED_WAKE_DRAIN_BATCH} bounds the cost
   * of that retry.
   *
   * Two states are cancelled outright, on different grounds, and the difference
   * matters to anyone changing either arm:
   *
   * - **an unresolved dependency edge** — a policy choice, not forced.
   *   Promoting does NOT re-queue the wake into suppression: `enqueueWakeup`
   *   writes a durable dep-blocked park that carries the whole context forward
   *   and fires on its own backoff, which is a delivery. What would not
   *   converge is this drain's own bookkeeping — `enqueueWakeup` returns `null`
   *   for that park exactly as for a decline, so `if (!queued) continue` would
   *   re-select this row and mint a fresh park every pass. Telling the two
   *   apart needs a sink this drain does not take. Recorded at the arm itself,
   *   along with what cancelling costs.
   * - **a closed issue whose wake is not reopen-eligible** — a policy choice,
   *   not forced. `enqueueWakeup` has no terminal-issue suppression and the
   *   promotion would succeed. The grounds are recorded at the arm itself.
   *
   * @returns the wake ids actually promoted and cancelled, which is what makes
   *   done-when 2 checkable: a row leaving `deferred_issue_execution` proves
   *   nothing on its own while `releaseIssueExecutionAndPromote` can equally
   *   have caused it.
   */
  async function drainLocklessDeferredIssueWakes(): Promise<{
    promotedWakeIds: string[];
    cancelledWakeIds: string[];
    skippedWakeIds: string[];
  }> {
    const promotedWakeIds: string[] = [];
    const cancelledWakeIds: string[] = [];
    // Candidates this pass could neither promote nor retire. They are selected
    // again next pass, and because the scan is oldest-first they are selected
    // FIRST — so an indefinitely non-invokable assignee holds its batch slot
    // permanently and can starve every newer stranded wake behind it. Reported
    // so that saturation is distinguishable from "nothing to drain": both read
    // `promotions: 0, cancellations: 0` otherwise.
    const skippedWakeIds: string[] = [];

    // The issue a wake names is written to any of four payload paths depending
    // on which producer enqueued it; `sweepStaleIssueLocks`' own deferred scan
    // reads the same four. Resolve it once here so the join below is a plain
    // equality rather than four correlated predicates.
    const wakeIssueId = sql<string>`coalesce(
      ${agentWakeupRequests.payload} ->> 'issueId',
      ${agentWakeupRequests.payload} ->> 'taskId',
      ${agentWakeupRequests.payload} -> ${DEFERRED_WAKE_CONTEXT_KEY} ->> 'issueId',
      ${agentWakeupRequests.payload} -> ${DEFERRED_WAKE_CONTEXT_KEY} ->> 'taskId'
    )`;

    const candidates = await db
      .select({
        wakeId: agentWakeupRequests.id,
        companyId: agentWakeupRequests.companyId,
        agentId: agentWakeupRequests.agentId,
        source: agentWakeupRequests.source,
        triggerDetail: agentWakeupRequests.triggerDetail,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
        requestedByActorType: agentWakeupRequests.requestedByActorType,
        requestedByActorId: agentWakeupRequests.requestedByActorId,
        issueId: issues.id,
        issueStatus: issues.status,
        issueAssigneeAgentId: issues.assigneeAgentId,
        issueAssigneeUserId: issues.assigneeUserId,
        issueCompletedAt: issues.completedAt,
        issueCancelledAt: issues.cancelledAt,
        executionRunId: issues.executionRunId,
      })
      .from(agentWakeupRequests)
      // Scoped by company as well as id, matching the comment lookup further
      // down. No producer is known to mint a wake whose issue lives in another
      // company, so this is consistency rather than a fix — but it is the only
      // place that could catch one, and the failure it forecloses is not a
      // mis-read: the reopen writes `candidate.issueId` and the activity row is
      // stamped `candidate.companyId`, so a mismatch would be a cross-company
      // write. Dropping the row from the scan is the fail-closed direction.
      .innerJoin(
        issues,
        and(
          sql`${issues.id}::text = ${wakeIssueId}`,
          eq(issues.companyId, agentWakeupRequests.companyId),
        ),
      )
      .where(
        and(
          eq(agentWakeupRequests.status, "deferred_issue_execution"),
          isNull(issues.executionRunId),
          lt(
            agentWakeupRequests.requestedAt,
            new Date(Date.now() - LOCKLESS_DEFERRED_WAKE_MIN_AGE_MS),
          ),
        ),
      )
      .orderBy(asc(agentWakeupRequests.requestedAt), asc(agentWakeupRequests.id))
      .limit(LOCKLESS_DEFERRED_WAKE_DRAIN_BATCH);

    if (candidates.length === 0) return { promotedWakeIds, cancelledWakeIds, skippedWakeIds };

    // Cancel a wake this drain has decided cannot promote. Guarded on the status
    // it was selected under, so a finalizer that promoted the row between the
    // scan and here keeps its promotion and this writes nothing.
    const cancelWake = async (wakeId: string, error: string) => {
      const now = new Date();
      const cancelled = await db
        .update(agentWakeupRequests)
        .set({ status: "cancelled", finishedAt: now, error, updatedAt: now })
        .where(
          and(
            eq(agentWakeupRequests.id, wakeId),
            eq(agentWakeupRequests.status, "deferred_issue_execution"),
          ),
        )
        .returning({ id: agentWakeupRequests.id })
        .then((rows) => rows[0] ?? null);
      return cancelled !== null;
    };

    const readinessByIssueId = new Map<string, IssueDependencyReadiness>();
    // Hoisted out of the per-candidate loop below. This ran once per candidate
    // and selected every column of every agent in the company — up to 25 full
    // company reads per pass, on a ~30s cadence, precisely when a stuck cohort
    // exists. The five columns below are all `evaluateAgentInvokability` reads.
    const companyAgentsByCompanyId = new Map<string, AgentOrgRow[]>();
    for (const companyId of new Set(candidates.map((row) => row.companyId))) {
      const issueIds = candidates
        .filter((row) => row.companyId === companyId)
        .map((row) => row.issueId);
      const readiness = await issuesSvc.listDependencyReadiness(companyId, issueIds);
      for (const [issueId, value] of readiness) readinessByIssueId.set(issueId, value);
      companyAgentsByCompanyId.set(
        companyId,
        await db
          .select({
            id: agents.id,
            companyId: agents.companyId,
            name: agents.name,
            status: agents.status,
            reportsTo: agents.reportsTo,
          })
          .from(agents)
          .where(eq(agents.companyId, companyId)),
      );
    }

    for (const candidate of candidates) {
      const payload = parseObject(candidate.payload);
      const context = parseObject(payload[DEFERRED_WAKE_CONTEXT_KEY]);
      const wakeReason =
        readNonEmptyString(context.wakeReason) ?? readNonEmptyString(candidate.reason);

      if (!readinessByIssueId.get(candidate.issueId)?.isDependencyReady) {
        // A policy choice, stated as one — and NOT the mechanism an earlier
        // revision of this comment claimed. Promoting here does not "re-queue
        // the wake into suppression". `enqueueWakeup` takes its
        // `!activeExecutionRun && !isDependencyReady` branch and writes a
        // durable dep-blocked PARK: a fresh `agent_wakeup_requests` row at
        // `scheduled` plus a `heartbeat_runs` row at `scheduled_retry`, carrying
        // `depBlockedSnapshot` — the whole enriched context, `wakeCommentId`
        // included — and a `depBlockedFirstParkedAt` age ceiling. That park
        // fires on its own backoff. It is a delivery, not a suppression.
        //
        // The real convergence hazard is narrower and is about this drain's own
        // bookkeeping row, not about the wake: `enqueueWakeup` returns `null`
        // for a park exactly as it does for a decline, so the `if (!queued)
        // continue` below would leave this row deferred and re-select it every
        // pass — minting a new park each time. Distinguishing the two needs the
        // `WakeSuppressionOutcome.dependencyBlockedRetryAt` sink threaded
        // through `RecoveryWakeup`, which this drain does not take.
        //
        // So we cancel, and the cost is real and worth naming: the park would
        // have carried `wakeCommentId` forward, and cancelling drops it.
        // `issue_blockers_resolved_sweep` still wakes this assignee when the
        // edge clears, but generically — the agent is pointed at the issue, not
        // at the comment that asked for the work. Preferring the park is a
        // defensible change; it is a change to the verb PEN-3739 prescribes for
        // this arm, so it belongs in a row of its own rather than here.
        if (await cancelWake(
          candidate.wakeId,
          LOCKLESS_DEFERRED_WAKE_DEPENDENCY_BLOCKED_ERROR,
        )) {
          cancelledWakeIds.push(candidate.wakeId);
        }
        continue;
      }

      // Seeds the context the promoted wake carries. The reopen below stamps
      // `reopenedFrom` into it when it revives a closed issue, exactly as
      // `releaseIssueExecutionAndPromote` stamps its own promotion seed.
      const promotedContextSeed: Record<string, unknown> = { ...context };

      // Set by the terminal arm when this wake has earned a reopen; the reopen
      // is performed further down, below the invokability gate. Deciding and
      // writing are split on purpose — see that gate for why.
      let reopenFromStatus: typeof candidate.issueStatus | null = null;

      if (isTerminalIssueStatus(candidate.issueStatus)) {
        // Not a blanket terminal cancel, and not the forced consequence an
        // earlier revision of this comment claimed. `enqueueWakeup` has no
        // terminal-issue suppression, so promoting here would succeed; the
        // drain would not regenerate its own trigger. This arm is a policy
        // choice and is recorded as one.
        //
        // What makes it the right one is where an unreopened promotion lands.
        // `evaluateQueuedRunStaleness` prunes a queued run on a terminal issue
        // ONLY when the wake carries no comment id; a wake carrying one is
        // exempt, which is precisely the BLO-23206 leak — the announcement of a
        // closure dispatching a run against the closed issue. So promoting a
        // terminal wake we are not willing to reopen for either costs a run
        // that the prune then discards, or evades the prune and spends an agent
        // on work that is already finished. Cancelling retires it attributably
        // for the price of neither.
        //
        // The exception is the wake class whose entire purpose is reviving
        // closed work. `releaseIssueExecutionAndPromote` reopens the issue for
        // those, and this arm must do the same rather than merely re-queueing:
        // delivering such a wake against a still-`done` issue consumes it without
        // reviving anything, which is strictly worse than leaving it deferred.
        //
        // The other exception is `predates_close` (BLO-65061): the close already
        // came after the comment, so the issue stays closed, but the comment is
        // still owed and is delivered, not cancelled.
        const commentIds = extractWakeCommentIds(context);
        // Only the terminal arm pays for this, and only when the wake names a
        // comment — the common promote path below never reaches it.
        let commentWakeIsSelfAuthored = false;
        const commentCreatedAtById = new Map<string, Date>();
        if (commentIds.length > 0) {
          // The promoter tests `createdByRunId === run.id`. There is no
          // finalizing run here, so resolve each comment's authoring run to its
          // agent and ask the question that survives without one: is this agent
          // waking itself about its own comment?
          const commentAuthorAgentIds = await db
            .select({
              commentId: issueComments.id,
              createdAt: issueComments.createdAt,
              runAgentId: heartbeatRuns.agentId,
            })
            .from(issueComments)
            .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, issueComments.createdByRunId))
            .where(
              and(
                eq(issueComments.companyId, candidate.companyId),
                eq(issueComments.issueId, candidate.issueId),
                inArray(issueComments.id, commentIds),
              ),
            );
          for (const row of commentAuthorAgentIds) {
            commentCreatedAtById.set(row.commentId, row.createdAt);
          }
          // Reduced over the INPUT ids, not the returned rows: reducing over the
          // rows let one resolvable self-authored id vouch for an unresolved
          // sibling, failing closed (cancel) exactly where the rule below says open.
          const authorByCommentId = new Map(
            commentAuthorAgentIds.map((row) => [row.commentId, row.runAgentId]),
          );
          commentWakeIsSelfAuthored = commentIds.every(
            (id) => authorByCommentId.get(id) === candidate.agentId,
          );
          // Fails OPEN, deliberately and in the same direction as the promoter:
          // a comment id that resolves to no row — deleted, or scoped to a
          // different issue, since the query filters on `issueId` — leaves this
          // `false` and so reads as reopen-ELIGIBLE. The surrounding conjuncts
          // state which way each of them fails, so this one says so too. Open
          // is right here because the only wake classes that reach
          // `classifyDeferredWakeReopen` with a comment id are
          // human follow-ups, and stranding one on the strength of a vanished
          // row is worse than reviving an issue a human just commented on.
        }

        const reopenVerdict = classifyDeferredWakeReopen({
          issueStatus: candidate.issueStatus,
          commentIds,
          commentWakeIsSelfAuthored,
          requestedByActorType: candidate.requestedByActorType,
          wakeReason,
          wakeAgentId: candidate.agentId,
          assigneeAgentId: candidate.issueAssigneeAgentId,
          assigneeUserId: candidate.issueAssigneeUserId,
          completedAt: candidate.issueCompletedAt,
          cancelledAt: candidate.issueCancelledAt,
          commentCreatedAtById,
        });

        if (reopenVerdict === "ineligible") {
          if (await cancelWake(
            candidate.wakeId,
            locklessDeferredWakeTerminalError(candidate.issueStatus),
          )) {
            cancelledWakeIds.push(candidate.wakeId);
          }
          continue;
        }

        // `predates_close` falls through unreopened: the comment is still owed,
        // and its comment id exempts the run from the terminal-status prune.
        if (reopenVerdict === "reopen") reopenFromStatus = candidate.issueStatus;
      }

      // Gated BEFORE the reopen below, not merely before the enqueue, and that
      // ordering is the whole point: the reopen is an irreversible `done` →
      // `todo` write, and a skip here is a `continue`, so performing it above
      // this gate left a non-invokable assignee's issue permanently reopened
      // with nothing promoted and nothing retired. The next pass then saw a
      // NON-terminal issue, skipped the terminal arm entirely, and skipped here
      // again — forever. `releaseIssueExecutionAndPromote` has it this way
      // round too (`heartbeat.ts` fails the wake on invokability long before it
      // reopens), so the drain now matches the promoter it mirrors.
      //
      // Checked here rather than by catching the enqueue's 409 because a paused
      // or mis-chained agent is the one decline that would otherwise repeat on
      // every pass AND write a `skipped` row each time. Both cancel arms above
      // stay in front of it deliberately: an unresolved blocker and an
      // unreopenable terminal issue are facts about the row, true whatever the
      // assignee's state, so those retire normally rather than piling up behind
      // a paused seat.
      const companyAgents = companyAgentsByCompanyId.get(candidate.companyId) ?? [];
      const agent = companyAgents.find((row) => row.id === candidate.agentId) ?? null;
      if (!agent || !evaluateAgentInvokability(agent, companyAgents).invokable) {
        // Leaving it untouched costs nothing and keeps the wake for when the
        // seat is invokable again — but it does hold a batch slot, which is
        // what `skippedWakeIds` exists to make visible.
        skippedWakeIds.push(candidate.wakeId);
        continue;
      }

      if (reopenFromStatus !== null) {
        // Reopen BEFORE enqueuing, as the promoter does — the dispatch screens
        // `enqueueWakeup` runs read the issue's status. If the enqueue is then
        // declined or coalesced, the issue is left `todo` with the wake still
        // deferred: the next pass sees a non-terminal issue and takes the
        // ordinary promote path, and in the meantime a `todo` assigned issue is
        // visible to its agent. Convergent either way — which is true of the
        // paths that remain below this line, and was NOT true while the
        // invokability skip sat between the reopen and the enqueue.
        const reopenedIssue = await issuesSvc.update(candidate.issueId, {
          status: "todo",
          executionState: null,
        });
        if (!reopenedIssue) {
          // The issue vanished between the scan and here. Nothing to promote
          // onto; leave the row for the next pass rather than guessing.
          skippedWakeIds.push(candidate.wakeId);
          continue;
        }
        if (!readNonEmptyString(promotedContextSeed.reopenedFrom)) {
          promotedContextSeed.reopenedFrom = reopenFromStatus;
        }
        await logActivity(db, {
          companyId: candidate.companyId,
          actorType: "system",
          actorId: "recovery",
          agentId: candidate.agentId,
          // No finalizing run exists — that is the condition this drain
          // repairs — so the activity is attributed to the sweep itself.
          runId: null,
          action: "issue.updated",
          entityType: "issue",
          entityId: candidate.issueId,
          issueId: candidate.issueId,
          details: {
            status: "todo",
            reopened: true,
            reopenedFrom: reopenFromStatus,
            source: "lockless_deferred_wake_drain",
            identifier: reopenedIssue.identifier,
          },
        });
      }

      const promotedPayload = { ...payload };
      delete promotedPayload[DEFERRED_WAKE_CONTEXT_KEY];

      let queued: Awaited<ReturnType<typeof deps.enqueueWakeup>> = null;
      try {
        queued = await deps.enqueueWakeup(candidate.agentId, {
          source:
            (readNonEmptyString(candidate.source) as RecoveryWakeupOptions["source"]) ??
              "automation",
          triggerDetail:
            (readNonEmptyString(candidate.triggerDetail) as
              RecoveryWakeupOptions["triggerDetail"]) ?? undefined,
          // Always the promoted reason, never the candidate's own. The deferral
          // insert hardcodes `reason: "issue_execution_deferred"`, so carrying
          // it forward made every drained wake indistinguishable from a fresh
          // deferral in the table — against the attributability this drain
          // exists to provide. Matches what the steady-state promoter writes.
          reason: "issue_execution_promoted",
          payload: promotedPayload,
          // Carried verbatim, plus any `reopenedFrom` the terminal arm stamped.
          // If the issue was claimed between the scan and here, `enqueueWakeup`
          // re-defers and may coalesce this back into the very row being
          // drained — which under PEN-3743's last-write-wins merge would
          // overwrite that row's `wakeCommentId` with whatever this call
          // supplies. Supplying the preserved snapshot is what makes that merge
          // write the same values back instead of destroying the orders the
          // wake was carrying.
          contextSnapshot: promotedContextSeed,
          requestedByActorType:
            (candidate.requestedByActorType as RecoveryWakeupOptions["requestedByActorType"]) ??
              undefined,
          requestedByActorId: candidate.requestedByActorId ?? undefined,
        });
      } catch (err) {
        // Treated exactly like a declined wake. Letting a 409 escape would abort
        // the whole drain mid-batch, so one paused assignee would strand every
        // other wake queued behind it in this pass.
        logger.warn(
          { err, wakeId: candidate.wakeId, issueId: candidate.issueId },
          "lockless deferred-wake drain could not re-queue a wake",
        );
        skippedWakeIds.push(candidate.wakeId);
        continue;
      }

      if (!queued) {
        skippedWakeIds.push(candidate.wakeId);
        continue;
      }

      if (await cancelWake(
        candidate.wakeId,
        LOCKLESS_DEFERRED_WAKE_PROMOTED_ERROR,
      )) {
        promotedWakeIds.push(candidate.wakeId);
      }
    }

    return { promotedWakeIds, cancelledWakeIds, skippedWakeIds };
  }

  // Backstop sweeper: clears stale lock columns on issues whose checkoutRunId
  // or executionRunId points at a heartbeat_runs row that is either missing or
  // in a terminal status. Provides self-heal for stale locks that fell outside
  // releaseIssueExecutionAndPromote / clearCheckoutRunIfTerminal / adoption.
  // Idempotent and safe: clears at most one row's worth of lock columns per
  // candidate, and only when the referenced run row is unambiguously terminal.
  async function sweepStaleIssueLocks() {
    const result = {
      cleared: 0,
      issueIds: [] as string[],
      // BLO-22060: the sweep revalidates every candidate under FOR UPDATE and
      // bails out silently when the lock moved between the scan and the
      // transaction. That is correct — but it was also invisible, so a renewal
      // landing repeatedly on the sweep's own cadence (30s) could starve the
      // clear indefinitely and look identical to "nothing was stale". Count the
      // bailouts so the starvation is observable in the sweep result and in the
      // log line below.
      skippedByConcurrentLockChange: 0,
      skippedByConcurrentLockChangeIssueIds: [] as string[],
      // BLO-33144: promotions restored by the reconciliation pass at the end of
      // this sweep, which are disjoint from `issueIds` above — those had a lock
      // to clear, these had none left.
      restoredStrandedPromotions: 0,
      restoredStrandedPromotionIssueIds: [] as string[],
      // PEN-3739: deferred wakes re-queued or retired by the lockless drain at
      // the end of this sweep. Disjoint from everything above — those rows had a
      // lock to clear, these had none, which is exactly why the candidate scan
      // cannot see them. Reported separately from each other because "the drain
      // delivered this" and "the drain retired this" are different claims, and
      // the ids are what let a production observation be attributed to the drain
      // rather than to a finalizer that could equally have caused it.
      drainedDeferredWakePromotions: 0,
      drainedDeferredWakePromotionWakeIds: [] as string[],
      drainedDeferredWakeCancellations: 0,
      drainedDeferredWakeCancellationWakeIds: [] as string[],
      // Selected but neither promoted nor retired. Not an error — "leave" is a
      // real verb here — but the batch is oldest-first and capped, so a cohort
      // that never drains starves everything behind it while the two counts
      // above stay at zero, which is also what "nothing to drain" looks like.
      // This is what tells those two apart.
      drainedDeferredWakeSkips: 0,
      drainedDeferredWakeSkippedWakeIds: [] as string[],
    };

    const candidates = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        assigneeAgentId: issues.assigneeAgentId,
        responsibleUserId: issues.responsibleUserId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(
        sql`(${issues.checkoutRunId} is not null or ${issues.executionRunId} is not null)`,
      );

    const referencedRunIds = [
      ...new Set(
        candidates
          .flatMap((issue) => [issue.checkoutRunId, issue.executionRunId])
          .filter((id): id is string => !!id),
      ),
    ];
    const runRows =
      referencedRunIds.length > 0
        ? await db
            .select({
              id: heartbeatRuns.id,
              status: heartbeatRuns.status,
              scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
              scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
              startedAt: heartbeatRuns.startedAt,
              lastOutputAt: heartbeatRuns.lastOutputAt,
              lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
            })
            .from(heartbeatRuns)
            .where(inArray(heartbeatRuns.id, referencedRunIds))
        : [];
    const runById = new Map<string, {
      status: string;
      scheduledRetryAt: Date | null;
      scheduledRetryReason: string | null;
      startedAt: Date | null;
      lastOutputAt: Date | null;
      lastUsefulActionAt: Date | null;
    }>();
    for (const row of runRows) runById.set(row.id, row);
    const activeReservationRunIds = new Set(
      referencedRunIds.length > 0
        ? await db
            .select({ runId: externalRuntimeReservations.runId })
            .from(externalRuntimeReservations)
            .where(
              and(
                inArray(externalRuntimeReservations.runId, referencedRunIds),
                isNull(externalRuntimeReservations.releasedAt),
              ),
            )
            .then((rows) => rows.map((row) => row.runId))
        : [],
    );

    const isCleanable = (runId: string | null) => {
      if (!runId) return true;
      const run = runById.get(runId);
      if (!run) return true; // missing run row → no real claim
      return TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status) && !activeReservationRunIds.has(runId);
    };

    // BLO-18995: older deployments stamped executionRunId/executionLockedAt at
    // enqueue time. Keep cleaning those persisted pre-claim locks after the
    // writer paths move to claim-time locking; otherwise an upgraded instance
    // can retain a queued lock indefinitely.
    //
    // Bound it: once a pre-claim lock has been held longer than
    // STALE_PRE_CLAIM_ISSUE_LOCK_MS, treat it as cleanable. Clearing is safe
    // and does not cancel the run — claimQueuedRun's lock update is guarded by
    // `or(isNull(executionRunId), eq(executionRunId, claimed.id))`, so the run
    // simply re-acquires the lock if and when it is finally claimed, and the
    // per-issue dedupe in startNextQueuedRunForAgent still prevents two runs
    // for one issue from executing concurrently.
    const isPreClaimLockExpired = (runId: string | null, lockedAt: Date | null) => {
      if (!runId || !lockedAt) return false;
      const run = runById.get(runId);
      if (run?.status === "queued") {
        return Date.now() - lockedAt.getTime() >= STALE_PRE_CLAIM_ISSUE_LOCK_MS;
      }
      if (run?.status === "scheduled_retry") {
        // BLO-19848: these retry kinds must retain issue.executionRunId through
        // promotion, so for them clearing is NOT a safe reacquire. heartbeat.ts
        // gates them on the lock at promotion (requiresIssueExecutionRetryLock,
        // ~13281) and again in the pre-start staleness check (~15124), where a
        // changed executionRunId cancels the run outright with
        // `issue_execution_lock_changed`. Clearing here would therefore destroy
        // a max-turns continuation rather than delay it. Keep the lock and let
        // the promotion path own the lifecycle.
        //
        // This guard is why the "clearing early is always safe" reasoning below
        // is scoped to the reasons that survive losing the lock.
        if (
          SCHEDULED_RETRY_REASONS_REQUIRING_CONTINUOUS_ISSUE_LOCK.has(
            run.scheduledRetryReason ?? "",
          )
        ) {
          return false;
        }
        // BLO-21309: measured from `lockedAt`, exactly like the `queued` branch
        // above — NOT from `scheduledRetryAt`.
        //
        // This used to key off `run.scheduledRetryAt ?? lockedAt`, on the theory
        // that a parked retry holds a legitimate future claim and should keep its
        // lock until that deadline goes stale. But `scheduledRetryAt` is set from
        // the *provider's* capacity-reset horizon, so a `ccrotate_capacity` retry
        // is routinely parked days out — and since the basis was in the future,
        // `now - basis` was negative and this returned false for the entire park.
        // Effective lock lifetime became `scheduledRetryAt + 6h` rather than 6h.
        //
        // Nothing else could release it either: `scheduled_retry` is not in
        // TERMINAL_HEARTBEAT_RUN_STATUSES, so isCleanable(), clearStaleExecutionLock()
        // and clearCheckoutRunIfTerminal() all decline, and every route that can
        // force a release is board-only. Net effect on BLO-20983: the *assignee*
        // could not set status or re-arm its own monitor for ~4 days, from a live
        // run, while `executionState` reported `idle` and `activeRun` was null.
        //
        // Clearing early is safe for the remaining reasons, and for the same
        // reason the `queued` case is: promoteDueScheduledRetry's UPDATE is
        // conditioned only on the run row (`status='scheduled_retry' and
        // scheduledRetryAt <= now`) and never reads the issue lock, and
        // claimQueuedRun re-stamps under
        // `or(isNull(executionRunId), eq(executionRunId, claimed.id))` — so the
        // retry still fires and simply re-acquires. If a fresh run has taken the
        // issue in the meantime, the retry declines to claim and is cancelled,
        // which is the correct outcome: live work outranks a days-old continuation.
        return Date.now() - lockedAt.getTime() >= STALE_PRE_CLAIM_ISSUE_LOCK_MS;
      }
      return false;
    };

    // BLO-19941: the `running` counterpart. Keyed on the run's own most-recent
    // genuine activity, never on executionLockedAt (a healthy long run holds an
    // old lock) and never on updatedAt (churn-renewable, BLO-8827). Clearing is
    // non-destructive in exactly the same way as the pre-claim case: the run row
    // is left alone, releaseIssueExecutionAndPromote's write is guarded by
    // `eq(executionRunId, run.id)` so a late finish cannot stomp a new holder,
    // and a fresh claim re-stamps under `or(isNull, eq(self))`.
    // Returns the timestamp the `running` bound is measured from, or null when
    // the holder is not a `running` run at all.
    const runningLockStaleBasis = (runId: string | null, lockedAt: Date | null) => {
      if (!runId) return null;
      const run = runById.get(runId);
      if (run?.status !== "running") return null;
      // A `running` row that has not stamped any signal yet is anomalous, but it
      // is also the shape of a run mid-claim, so fall back to the lock timestamp
      // rather than clearing a lock that was taken seconds ago.
      return latestRunActivityAt(
        run.lastUsefulActionAt,
        run.lastOutputAt,
        run.startedAt,
      ) ?? lockedAt;
    };
    const isRunningLockSilent = (runId: string | null, lockedAt: Date | null) => {
      const basis = runningLockStaleBasis(runId, lockedAt);
      if (!basis) return false;
      return Date.now() - basis.getTime() >= STALE_RUNNING_ISSUE_LOCK_MS;
    };

    // BLO-30087: silence alone is no longer sufficient evidence that a `running`
    // holder is dead. PR #1465 taught the hard-stale reaper to SPARE a run whose
    // pod is demonstrably burning CPU, up to AGENT_POD_BUSY_MAX_STALE_MS (3h) —
    // but that probe is a read at decision time and writes no activity column,
    // so lastOutputAt / lastUsefulActionAt stay frozen at the original silence
    // timestamp. This sweeper reads exactly those frozen columns.
    //
    // Net effect before this guard: between STALE_RUNNING_ISSUE_LOCK_MS (2h) and
    // AGENT_POD_BUSY_MAX_STALE_MS (3h) the reaper kept the run alive while the
    // sweeper freed its issue lock. A sibling then took a legitimate clean
    // acquire on an issue whose holder was still writing, and in
    // `shared_workspace` mode both runs held the same cwd — two live writers
    // interleaving into one file. Before #1465 the 45min reaper always killed
    // first, so the state was unreachable and the reaper was an accidental
    // mutual-exclusion backstop. Extending the liveness signal to this consumer
    // is what replaces it.
    //
    // Fails CLOSED, matching #1465's own posture: only positive "busy" evidence
    // spares a lock. With no metrics-server every probe returns "unknown" and
    // behaviour is byte-for-byte pre-change.
    //
    // The probe is memoized per run and performed HERE, in the pre-transaction
    // candidate scan. The in-transaction revalidation below reads the memo
    // synchronously — issuing a k8s metrics call inside `db.transaction` would
    // hold a Postgres transaction open across a network round-trip.
    //
    // BLO-30245: the memo records ONLY what the probe saw — "this pod was busy
    // when we asked" — never the derived spare decision. One run can hold locks
    // on several candidates, `silentMs` is re-derived per candidate, and the
    // candidates are walked sequentially, so the ceiling is the one input that
    // can change between two reads of the same memo. Both read sites therefore
    // evaluate it themselves. Folding it into the memoized value let a run
    // probed at 2h58m answer a later candidate at 3h03m from the memo and keep
    // that lock past the advertised bound for the rest of the invocation.
    const podBusyAtProbeByRunId = new Map<string, boolean>();
    const isBusySparedRunningHolder = async (runId: string | null, lockedAt: Date | null) => {
      if (!runId) return false;
      const basis = runningLockStaleBasis(runId, lockedAt);
      if (!basis) return false;
      const silentMs = Date.now() - basis.getTime();
      // Only holders that have actually crossed the sweeper's bound matter here;
      // anything younger is kept by the bound itself and must not cost a probe.
      if (silentMs < STALE_RUNNING_ISSUE_LOCK_MS) return false;
      // Past the shared ceiling a busy pod is a CPU-burning zombie and loses its
      // lock regardless, exactly as the reaper kills it regardless — so the
      // BLO-19941 reclamation guarantee still has a bound.
      //
      // Evaluated BEFORE the memo so a holder that crossed the ceiling mid-loop
      // cannot be answered from an earlier in-band spare. Deliberately does NOT
      // write the memo: a past-ceiling candidate learns nothing about the pod,
      // and `runningLockStaleBasis` falls back to the per-issue lock timestamp
      // when a run has stamped no activity at all, so a later candidate of the
      // same run can legitimately be in-band and is still owed its one probe.
      if (silentMs >= AGENT_POD_BUSY_MAX_STALE_MS) return false;
      const memoized = podBusyAtProbeByRunId.get(runId);
      if (memoized !== undefined) return memoized;
      const podBusy = (await probeAgentPodActivity(runId)) === "busy";
      podBusyAtProbeByRunId.set(runId, podBusy);
      if (podBusy) {
        logger.info(
          { runId, silentMs, staleBoundMs: STALE_RUNNING_ISSUE_LOCK_MS, ceilingMs: AGENT_POD_BUSY_MAX_STALE_MS },
          "sweepStaleIssueLocks: keeping issue lock — holder pod is executing a live subprocess (BLO-30087)",
        );
      }
      return podBusy;
    };

    for (const issue of candidates) {
      const runningLockSilent = isRunningLockSilent(
        issue.executionRunId,
        issue.executionLockedAt,
      ) && !(await isBusySparedRunningHolder(
        issue.executionRunId,
        issue.executionLockedAt,
      ));
      // BLO-21309: distinguishes a parked-retry release from an unclaimed-`queued`
      // release in the audit trail below. Both go through the same 6h bound, but
      // only this one implies a provider-capacity park whose `scheduledRetryAt`
      // may still be days out, so an operator reading `issue.stale_lock_cleared`
      // can tell that the retry is expected to re-acquire later.
      const parkedRetryLockExpired = issue.executionRunId != null
        && runById.get(issue.executionRunId)?.status === "scheduled_retry"
        && isPreClaimLockExpired(issue.executionRunId, issue.executionLockedAt);
      const executionLockExpired = isPreClaimLockExpired(
        issue.executionRunId,
        issue.executionLockedAt,
      ) || runningLockSilent;
      // sweep a no-op for exactly the case it needs to cover.
      //
      // BLO-19566 extends that allowance from `running`-silent to the pre-claim
      // (`queued`) case, which BLO-19941 deliberately left out. The exclusion
      // made the BLO-18995 pre-claim path dead code for every issue checked out
      // the normal way, because checkout stamps both columns at once.
      //
      // BLO-19848 applies the same reasoning to `scheduled_retry`: a retry
      // deadline can be parked far into the future, and if checkoutRunId and
      // executionRunId both point at that same expired holder, the checkout guard
      // would otherwise keep the issue wedged forever.
      //
      // The same-run-id restriction is what keeps this narrow. A different live
      // checkout holder still keeps its lock no matter how stale the execution
      // lock is, while a late claim by the expired run can re-acquire through the
      // usual `or(isNull(executionRunId), eq(executionRunId, self))` guard.
      const checkoutHeldBySameExpiredRun = executionLockExpired
        && issue.checkoutRunId != null
        && issue.checkoutRunId === issue.executionRunId;
      // Guards are kept separate on purpose. The update below nulls the
      // checkout *and* execution columns together, so the expiry allowance must
      // not become a blanket bypass of the checkout check.
      if (!isCleanable(issue.checkoutRunId) && !checkoutHeldBySameExpiredRun) continue;
      if (!isCleanable(issue.executionRunId) && !executionLockExpired) continue;

      // PEN-6577: as above — logged on `tx`, published after this commits.
      const restoredMonitorClearSweepPublishes: ActivityPublish[] = [];
      const sweepOutcome = await db.transaction(async (tx) => {
        await deps.beforeStaleIssueLockSweepClearForTest?.(issue);

        const currentIssue = await tx
          .select({
            id: issues.id,
            companyId: issues.companyId,
            assigneeAgentId: issues.assigneeAgentId,
            responsibleUserId: issues.responsibleUserId,
            checkoutRunId: issues.checkoutRunId,
            executionRunId: issues.executionRunId,
            executionLockedAt: issues.executionLockedAt,
            executionPolicy: issues.executionPolicy,
            monitorNextCheckAt: issues.monitorNextCheckAt,
          })
          .from(issues)
          .where(eq(issues.id, issue.id))
          .for("update")
          .then((rows) => rows[0] ?? null);

        if (!currentIssue) return null;
        // BLO-22060: concurrent-bump bailouts — the lock moved between the
        // pre-transaction scan and this revalidation. Report them distinctly
        // from "revalidated and found not stale" (plain null below) so a lock
        // that keeps being renewed under the sweep is visible rather than
        // indistinguishable from a quiet pass.
        if (currentIssue.checkoutRunId !== issue.checkoutRunId) return LOCK_CHANGED_UNDER_SWEEP;
        if (currentIssue.executionRunId !== issue.executionRunId) return LOCK_CHANGED_UNDER_SWEEP;
        if ((currentIssue.executionLockedAt?.getTime() ?? null) !== (issue.executionLockedAt?.getTime() ?? null)) {
          return LOCK_CHANGED_UNDER_SWEEP;
        }

        const currentReferencedRunIds = [
          ...new Set(
            [currentIssue.checkoutRunId, currentIssue.executionRunId]
              .filter((id): id is string => !!id),
          ),
        ];
        const currentRunRows =
          currentReferencedRunIds.length > 0
            ? await tx
                .select({
                  id: heartbeatRuns.id,
                  status: heartbeatRuns.status,
                  scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
                  scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
                  startedAt: heartbeatRuns.startedAt,
                  lastOutputAt: heartbeatRuns.lastOutputAt,
                  lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
                })
                .from(heartbeatRuns)
                .where(inArray(heartbeatRuns.id, currentReferencedRunIds))
                .for("update")
            : [];
        const currentRunById = new Map<string, {
          status: string;
          scheduledRetryAt: Date | null;
          scheduledRetryReason: string | null;
          startedAt: Date | null;
          lastOutputAt: Date | null;
          lastUsefulActionAt: Date | null;
        }>();
        for (const row of currentRunRows) currentRunById.set(row.id, row);
        const currentActiveReservationRunIds = new Set(
          currentReferencedRunIds.length > 0
            ? await tx
                .select({ runId: externalRuntimeReservations.runId })
                .from(externalRuntimeReservations)
                .where(
                  and(
                    inArray(externalRuntimeReservations.runId, currentReferencedRunIds),
                    isNull(externalRuntimeReservations.releasedAt),
                  ),
                )
                .then((rows) => rows.map((row) => row.runId))
            : [],
        );

        const currentIsCleanable = (runId: string | null) => {
          if (!runId) return true;
          const run = currentRunById.get(runId);
          if (!run) return true;
          return TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status) && !currentActiveReservationRunIds.has(runId);
        };
        const currentPreClaimLockExpired = (runId: string | null, lockedAt: Date | null) => {
          if (!runId || !lockedAt) return false;
          const run = currentRunById.get(runId);
          if (run?.status === "queued") {
            return Date.now() - lockedAt.getTime() >= STALE_PRE_CLAIM_ISSUE_LOCK_MS;
          }
          if (run?.status === "scheduled_retry") {
            // Mirror of isPreClaimLockExpired — keep both in sync. See the full
            // rationale there (BLO-19848 lock-required guard, BLO-21309 basis).
            if (
              SCHEDULED_RETRY_REASONS_REQUIRING_CONTINUOUS_ISSUE_LOCK.has(
                run.scheduledRetryReason ?? "",
              )
            ) {
              return false;
            }
            return Date.now() - lockedAt.getTime() >= STALE_PRE_CLAIM_ISSUE_LOCK_MS;
          }
          return false;
        };
        const currentRunningLockStaleBasis = (runId: string | null, lockedAt: Date | null) => {
          if (!runId) return null;
          const run = currentRunById.get(runId);
          if (run?.status !== "running") return null;
          // Newest signal, not first non-null — see latestRunActivityAt.
          return latestRunActivityAt(
            run.lastUsefulActionAt,
            run.lastOutputAt,
            run.startedAt,
          ) ?? lockedAt;
        };
        const currentRunningLockSilent = (runId: string | null, lockedAt: Date | null) => {
          const basis = currentRunningLockStaleBasis(runId, lockedAt);
          if (!basis) return false;
          const silentMs = Date.now() - basis.getTime();
          if (silentMs < STALE_RUNNING_ISSUE_LOCK_MS) return false;
          // BLO-30087: mirror of the busy-pod spare in the pre-transaction scan.
          // Reads the memo rather than probing, so this stays synchronous and no
          // k8s round-trip happens while this transaction holds `issues` and
          // `heartbeat_runs` FOR UPDATE. Safe to key by runId alone: the
          // concurrent-bump bailouts above already guarantee
          // currentIssue.executionRunId === issue.executionRunId here.
          //
          // BLO-30245: the ceiling is re-derived here rather than inherited from
          // the memo. The memo says only that the pod was busy WHEN PROBED; this
          // revalidation necessarily runs later than that probe, so it has to
          // re-ask whether the holder is still inside the band. Without this the
          // pre-transaction hoist would only relocate the overshoot: a holder
          // that crossed the ceiling mid-loop now reaches this transaction
          // (where before it was filtered out earlier), and a memoized `true`
          // would spare it here instead — one layer further down, where the
          // hoist cannot see it.
          if (
            silentMs < AGENT_POD_BUSY_MAX_STALE_MS
            && runId
            && podBusyAtProbeByRunId.get(runId) === true
          ) {
            return false;
          }
          return true;
        };
        const currentExecutionLockExpired = currentPreClaimLockExpired(
          currentIssue.executionRunId,
          currentIssue.executionLockedAt,
        ) || currentRunningLockSilent(
          currentIssue.executionRunId,
          currentIssue.executionLockedAt,
        );
        const currentCheckoutHeldBySameExpiredRun = currentExecutionLockExpired
          && currentIssue.checkoutRunId != null
          && currentIssue.checkoutRunId === currentIssue.executionRunId;
        if (!currentIsCleanable(currentIssue.checkoutRunId) && !currentCheckoutHeldBySameExpiredRun) {
          return null;
        }
        if (!currentIsCleanable(currentIssue.executionRunId) && !currentExecutionLockExpired) {
          return null;
        }

        const clearedAt = new Date();
        const detachedQueuedRunId = currentIssue.executionRunId
          && currentRunById.get(currentIssue.executionRunId)?.status === "queued"
          && currentPreClaimLockExpired(currentIssue.executionRunId, currentIssue.executionLockedAt)
          ? currentIssue.executionRunId
          : null;
        const updated = await tx
          .update(issues)
          .set({
            checkoutRunId: null,
            executionRunId: null,
            executionAgentNameKey: null,
            executionLockedAt: null,
            updatedAt: clearedAt,
          })
          .where(
            and(
              eq(issues.id, currentIssue.id),
              currentIssue.checkoutRunId
                ? eq(issues.checkoutRunId, currentIssue.checkoutRunId)
                : isNull(issues.checkoutRunId),
              currentIssue.executionRunId
                ? eq(issues.executionRunId, currentIssue.executionRunId)
                : isNull(issues.executionRunId),
              currentIssue.executionLockedAt
                ? eq(issues.executionLockedAt, currentIssue.executionLockedAt)
                : isNull(issues.executionLockedAt),
            ),
          )
          .returning({
            id: issues.id,
            companyId: issues.companyId,
            assigneeAgentId: issues.assigneeAgentId,
            responsibleUserId: issues.responsibleUserId,
          })
          .then((rows) => rows[0] ?? null);

        if (!updated) return LOCK_CHANGED_UNDER_SWEEP;

        // BLO-22060: the release must outlive the issue row we just nulled.
        // The run itself is deliberately left alive (a `scheduled_retry` park
        // still has to fire at its deadline, and a `queued` run must stay
        // claimable), and enqueueWakeup's legacy-run fallback would otherwise
        // re-adopt that same run and re-stamp executionLockedAt, restarting the
        // 6h clock on every wake. Recording the release on the run is what lets
        // adoption decline. Counted for whatever status held the lock — the
        // fallback can select `queued`, `running` and `scheduled_retry` alike,
        // and a released park that is later promoted reaches it as `queued`.
        if (currentIssue.executionRunId) {
          await tx
            .update(heartbeatRuns)
            .set({
              issueLockReleaseCount: sql`${heartbeatRuns.issueLockReleaseCount} + 1`,
              updatedAt: clearedAt,
            })
            .where(eq(heartbeatRuns.id, currentIssue.executionRunId));
        }

        // BLO-21621: clearing a stale pre-claim lock is the only positive
        // evidence that a queued row previously owned, and then lost, this
        // issue lock. Persist that lineage in the same transaction as the
        // release. The detached-run reconciler must never infer this state from
        // old age plus NULL issue pointers because that is also the normal
        // lazy-lock backlog shape.
        if (detachedQueuedRunId) {
          await tx
            .insert(detachedQueuedRunRecoveries)
            .values({
              companyId: updated.companyId,
              issueId: updated.id,
              sourceRunId: detachedQueuedRunId,
              status: "detached",
              detachedAt: clearedAt,
              updatedAt: clearedAt,
            })
            .onConflictDoNothing({ target: detachedQueuedRunRecoveries.sourceRunId });
        }

        const skippedDeferredWakeIds: string[] = [];

        while (true) {
          const deferred = await tx
            .select()
            .from(agentWakeupRequests)
            .where(
              and(
                eq(agentWakeupRequests.companyId, updated.companyId),
                eq(agentWakeupRequests.status, "deferred_issue_execution"),
                wakeRequestTargetsIssueCondition(updated.id),
              ),
            )
            .orderBy(asc(agentWakeupRequests.requestedAt), asc(agentWakeupRequests.id))
            .limit(1)
            .for("update")
            .then((rows) => rows[0] ?? null);

          if (!deferred) {
            // BLO-29913: the sweep is the LAST writer that can ever restore this
            // row, so it has to do it here.
            //
            // Clearing the lock columns is what makes the restore unreachable
            // from anywhere else. Every other `restoreCheckoutPromotedStatus`
            // call site takes its issue ids from run context — a finalizer's
            // `candidateIssueIds`, a superseded capacity retry's released ids —
            // and this sweep exists precisely for runs whose finalizer never ran
            // (pod OOM, adapter auth failure, provider throttle before first
            // token). Once both lock columns are NULL there is no run left to
            // carry the row back to any of those call sites, so the promotion
            // survives forever: `in_progress`, `checkout_restore_status` still
            // set, no live run, no monitor. That is the exact shape of the
            // stranded rows this fixes, and `restorableCheckoutPromotion` was
            // already written to match it — its NOT EXISTS clause documents the
            // both-columns-NULL case as restorable. Nothing was calling it.
            //
            // Deliberately placed on the no-promotion exit. When the loop above
            // promotes a deferred wake it has just queued a replacement
            // execution path for this issue, and demoting the status out from
            // under it is the failure mode the `suppressPromotion` handling in
            // the run finalizer already guards against. Rows whose deferred
            // wakes were all skipped fall through to here with no replacement,
            // which is the case that does need restoring.
            //
            // The call re-evaluates `restorableCheckoutPromotion` itself, so an
            // armed dispatchable monitor still declines the demotion and a row
            // with no promotion marker is a no-op.
            await restoreCheckoutPromotedStatus(tx, {
              issueId: updated.id,
              companyId: updated.companyId,
            }, { deferredPublishes: restoredMonitorClearSweepPublishes });
            return {
              updated,
              promotedRunId: null,
              promotedWakeId: null,
              promotedAgentId: null,
              skippedDeferredWakeIds,
            };
          }

          const externalWaitDeferredPayload = parseObject(deferred.payload);
          const deferredContext = parseObject(externalWaitDeferredPayload[DEFERRED_WAKE_CONTEXT_KEY]);
          const deferredWakeReason =
            readNonEmptyString(deferredContext.wakeReason) ?? readNonEmptyString(deferred.reason);
          const hasExternalWait =
            currentIssue.monitorNextCheckAt !== null &&
            normalizeIssueExecutionPolicy(currentIssue.executionPolicy ?? null)?.monitor?.kind === "external_service";
          const resumesExternalWait =
            deferredContext.externalWaitResumeRequested === true ||
            EXTERNAL_WAIT_RESUME_WAKE_REASONS.has(deferredWakeReason ?? "");
          if (hasExternalWait && !resumesExternalWait) {
            await tx
              .update(agentWakeupRequests)
              .set({
                status: "cancelled",
                finishedAt: new Date(),
                error: "Deferred wake superseded by persisted external-service wait",
                updatedAt: new Date(),
              })
              .where(eq(agentWakeupRequests.id, deferred.id));
            skippedDeferredWakeIds.push(deferred.id);
            continue;
          }

          const deferredAgent = await tx
            .select({
              id: agents.id,
              companyId: agents.companyId,
              name: agents.name,
              reportsTo: agents.reportsTo,
              status: agents.status,
              adapterType: agents.adapterType,
            })
            .from(agents)
            .where(eq(agents.id, deferred.agentId))
            .then((rows) => rows[0] ?? null);
          const companyAgents = deferredAgent
            ? await tx
              .select({
                id: agents.id,
                companyId: agents.companyId,
                name: agents.name,
                reportsTo: agents.reportsTo,
                status: agents.status,
              })
              .from(agents)
              .where(eq(agents.companyId, updated.companyId))
            : [];
          const invokability =
            deferredAgent?.companyId === updated.companyId
              ? evaluateAgentInvokability(deferredAgent, companyAgents)
              : evaluateAgentInvokability(null, companyAgents);

          if (!deferredAgent || deferredAgent.companyId !== updated.companyId || !invokability.invokable) {
            const now = new Date();
            skippedDeferredWakeIds.push(deferred.id);
            await tx
              .update(agentWakeupRequests)
              .set({
                status: "failed",
                finishedAt: now,
                error: "Deferred wake could not be promoted: agent is not invokable",
                updatedAt: now,
              })
              .where(eq(agentWakeupRequests.id, deferred.id));
            continue;
          }

          const deferredPayload = { ...parseObject(deferred.payload) };
          const deferredContextSeed = {
            ...parseObject(deferredPayload[DEFERRED_WAKE_CONTEXT_KEY]),
          };
          delete deferredPayload[DEFERRED_WAKE_CONTEXT_KEY];

          const activePauseHold = await treeControlSvc.getActivePauseHoldGate(
            updated.companyId,
            updated.id,
            tx,
          );
          const treeHoldInteractionWake = activePauseHold && await isVerifiedIssueTreeControlInteractionWake(tx, {
            companyId: updated.companyId,
            issueId: updated.id,
            agentId: deferred.agentId,
            contextSnapshot: deferredContextSeed,
            requestedByActorType: deferred.requestedByActorType,
            requestedByActorId: deferred.requestedByActorId,
            wakeupRequestId: deferred.id,
          });
          if (activePauseHold && !treeHoldInteractionWake) {
            const now = new Date();
            skippedDeferredWakeIds.push(deferred.id);
            await tx
              .update(agentWakeupRequests)
              .set({
                status: "cancelled",
                finishedAt: now,
                error: "Deferred wake suppressed by active subtree pause hold",
                updatedAt: now,
              })
              .where(eq(agentWakeupRequests.id, deferred.id));
            continue;
          }

          const promotedReason = readNonEmptyString(deferred.reason) ?? "issue_execution_promoted";
          const promotedSource = readNonEmptyString(deferred.source) ?? "automation";
          const promotedTriggerDetail = readNonEmptyString(deferred.triggerDetail);
          const promotedContextSnapshot: Record<string, unknown> = { ...deferredContextSeed };
          if (activePauseHold) {
            promotedContextSnapshot.treeHoldInteraction = true;
            promotedContextSnapshot.activeTreeHold = {
              holdId: activePauseHold.holdId,
              rootIssueId: activePauseHold.rootIssueId,
              mode: activePauseHold.mode,
              reason: activePauseHold.reason,
              releasePolicy: activePauseHold.releasePolicy,
              interaction: true,
            };
          }
          if (!readNonEmptyString(promotedContextSnapshot.issueId)) {
            promotedContextSnapshot.issueId = updated.id;
          }
          if (!readNonEmptyString(promotedContextSnapshot.taskId)) {
            promotedContextSnapshot.taskId = updated.id;
          }
          if (!readNonEmptyString(promotedContextSnapshot.wakeReason)) {
            promotedContextSnapshot.wakeReason = promotedReason;
          }
          if (!readNonEmptyString(promotedContextSnapshot.wakeSource)) {
            promotedContextSnapshot.wakeSource = promotedSource;
          }
          if (
            promotedTriggerDetail &&
            !readNonEmptyString(promotedContextSnapshot.wakeTriggerDetail)
          ) {
            promotedContextSnapshot.wakeTriggerDetail = promotedTriggerDetail;
          }
          if (
            readNonEmptyString(deferredPayload.commentId) &&
            !readNonEmptyString(promotedContextSnapshot.commentId)
          ) {
            promotedContextSnapshot.commentId = deferredPayload.commentId;
          }
          if (
            readNonEmptyString(deferredPayload.taskKey) &&
            !readNonEmptyString(promotedContextSnapshot.taskKey)
          ) {
            promotedContextSnapshot.taskKey = deferredPayload.taskKey;
          }

          const now = new Date();
          const promotedRetryOfRunId = readNonEmptyString(promotedContextSnapshot.retryOfRunId);
          const promotedScheduledRetryAttempt = promotedContextSnapshot.scheduledRetryAttempt;
          if (
            readNonEmptyString(promotedContextSnapshot.retryReason) ===
            ZERO_TOKEN_SESSION_RESET_RETRY_REASON
          ) {
            const latestIssueRunId = await tx
              .select({ id: heartbeatRuns.id })
              .from(heartbeatRuns)
              .where(
                and(
                  eq(heartbeatRuns.companyId, updated.companyId),
                  sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${updated.id}`,
                ),
              )
              .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
              .limit(1)
              .then((rows) => rows[0]?.id ?? null);
            if (!promotedRetryOfRunId || latestIssueRunId !== promotedRetryOfRunId) {
              skippedDeferredWakeIds.push(deferred.id);
              await tx
                .update(agentWakeupRequests)
                .set({
                  status: "cancelled",
                  finishedAt: now,
                  error: "Deferred session reset was superseded by newer issue execution",
                  updatedAt: now,
                })
                .where(eq(agentWakeupRequests.id, deferred.id));
              continue;
            }
            await tx
              .delete(agentTaskSessions)
              .where(
                and(
                  eq(agentTaskSessions.companyId, updated.companyId),
                  eq(agentTaskSessions.agentId, deferredAgent.id),
                  eq(
                    agentTaskSessions.taskKey,
                    readNonEmptyString(promotedContextSnapshot.taskKey) ?? updated.id,
                  ),
                  eq(agentTaskSessions.adapterType, deferredAgent.adapterType),
                ),
              );
          }
          const newRun = await tx
            .insert(heartbeatRuns)
            .values({
              companyId: deferredAgent.companyId,
              agentId: deferredAgent.id,
              invocationSource: promotedSource,
              triggerDetail: promotedTriggerDetail,
              status: "queued",
              wakeupRequestId: deferred.id,
              contextSnapshot: promotedContextSnapshot,
              responsibleUserId: updated.responsibleUserId,
              retryOfRunId: promotedRetryOfRunId,
              scheduledRetryAttempt:
                typeof promotedScheduledRetryAttempt === "number" &&
                Number.isInteger(promotedScheduledRetryAttempt) &&
                promotedScheduledRetryAttempt >= 0
                  ? promotedScheduledRetryAttempt
                  : undefined,
              updatedAt: now,
            })
            .returning({ id: heartbeatRuns.id })
            .then((rows) => rows[0]);

          const promotedWake = await tx
            .update(agentWakeupRequests)
            .set({
              status: "queued",
              reason: "issue_execution_promoted",
              runId: newRun.id,
              claimedAt: null,
              finishedAt: null,
              error: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(agentWakeupRequests.id, deferred.id),
                eq(agentWakeupRequests.status, "deferred_issue_execution"),
              ),
            )
            .returning({ id: agentWakeupRequests.id })
            .then((rows) => rows[0] ?? null);

          if (!promotedWake) {
            await tx.delete(heartbeatRuns).where(eq(heartbeatRuns.id, newRun.id));
            skippedDeferredWakeIds.push(deferred.id);
            continue;
          }

          return {
            updated,
            promotedRunId: newRun.id,
            promotedWakeId: deferred.id,
            promotedAgentId: deferredAgent.id,
            skippedDeferredWakeIds,
          };
        }
      });

      for (const publish of restoredMonitorClearSweepPublishes) {
        try {
          await publish();
        } catch (err) {
          logger.warn({ err }, "failed to publish restored-monitor clear activity event");
        }
      }

      if (sweepOutcome === LOCK_CHANGED_UNDER_SWEEP) {
        result.skippedByConcurrentLockChange += 1;
        result.skippedByConcurrentLockChangeIssueIds.push(issue.id);
        logger.warn(
          {
            issueId: issue.id,
            companyId: issue.companyId,
            executionRunId: issue.executionRunId,
            checkoutRunId: issue.checkoutRunId,
            scannedExecutionLockedAt: issue.executionLockedAt?.toISOString() ?? null,
          },
          "stale issue lock sweep skipped: lock changed between scan and clear",
        );
        continue;
      }
      if (!sweepOutcome) continue;
      const { updated } = sweepOutcome;

      result.cleared += 1;
      result.issueIds.push(updated.id);

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.stale_lock_cleared",
        entityType: "issue",
        entityId: updated.id,
        details: {
          source: "recovery.sweep_stale_issue_locks",
          clearedCheckoutRunId: issue.checkoutRunId,
          clearedExecutionRunId: issue.executionRunId,
          referencedRunStatuses: Object.fromEntries(
            [...runById.entries()].map(([id, run]) => [id, run.status]),
          ),
          promotedDeferredWakeId: sweepOutcome.promotedWakeId,
          promotedRunId: sweepOutcome.promotedRunId,
          promotedAgentId: sweepOutcome.promotedAgentId,
          skippedDeferredWakeIds: sweepOutcome.skippedDeferredWakeIds,
          // BLO-18995: distinguishes the original terminal/missing-run path from
          // the pre-claim lock timeout, so an operator reading the audit trail
          // can tell whether a lock was released because its run finished or
          // because it was never claimed within STALE_PRE_CLAIM_ISSUE_LOCK_MS.
          // BLO-19941 adds the third case: a holder wedged at `running`.
          reason: runningLockSilent
            ? "running_lock_silent"
            : parkedRetryLockExpired
            ? "parked_retry_lock_expired"
            : executionLockExpired
            ? "pre_claim_lock_expired"
            : "run_terminal_or_missing",
          ...(runningLockSilent
            ? {
              runningLockSilentMs: (() => {
                const basis = runningLockStaleBasis(
                  issue.executionRunId,
                  issue.executionLockedAt,
                );
                return basis ? Date.now() - basis.getTime() : null;
              })(),
              runningLockTimeoutMs: STALE_RUNNING_ISSUE_LOCK_MS,
            }
            : parkedRetryLockExpired
            ? {
              // The park is not cancelled by this release — surfacing the
              // horizon it will re-acquire at is the point (BLO-21309).
              parkedRetryLockHeldMs: issue.executionLockedAt
                ? Date.now() - issue.executionLockedAt.getTime()
                : null,
              parkedRetryLockTimeoutMs: STALE_PRE_CLAIM_ISSUE_LOCK_MS,
              parkedRetryScheduledRetryAt: issue.executionRunId
                ? runById.get(issue.executionRunId)?.scheduledRetryAt?.toISOString() ?? null
                : null,
            }
            : executionLockExpired
            ? {
              preClaimLockHeldMs: issue.executionLockedAt
                ? Date.now() - issue.executionLockedAt.getTime()
                : null,
              preClaimLockTimeoutMs: STALE_PRE_CLAIM_ISSUE_LOCK_MS,
            }
            : {}),
        },
      });
    }

    if (result.cleared > 0) {
      logger.warn(
        { cleared: result.cleared, issueIds: result.issueIds },
        "swept stale issue lock columns",
      );
    }

    // BLO-33144: drain the promotions whose locks an EARLIER pass already
    // cleared without restoring.
    //
    // The candidate scan above requires a non-null lock column, so it cannot
    // see these rows at all — that is not a tuning gap, it is the selection
    // criterion. Before BLO-29913 every pass of this sweep nulled both lock
    // columns and left the status alone, minting exactly the shape that is now
    // permanently outside its own reach. The fix stops new ones; this clears
    // the accumulated ones, and keeps clearing any that a future gap produces.
    //
    // Runs here rather than as its own sweeper so it cannot drift onto a
    // different cadence from the pass that produces its input, and so both the
    // startup and periodic call sites get it without wiring.
    try {
      result.restoredStrandedPromotionIssueIds =
        await restoreStrandedCheckoutPromotions(db);
      result.restoredStrandedPromotions =
        result.restoredStrandedPromotionIssueIds.length;
      if (result.restoredStrandedPromotions > 0) {
        logger.warn(
          {
            restored: result.restoredStrandedPromotions,
            issueIds: result.restoredStrandedPromotionIssueIds,
          },
          "restored checkout promotions stranded by an earlier lock sweep",
        );
      }
    } catch (err) {
      // Never let reconciliation failure mask a successful lock clear: stale
      // ownership blocks every later run, the drain only costs visibility.
      logger.error(
        { err },
        "stranded checkout-promotion reconciliation failed",
      );
    }

    // PEN-3739: drain the deferred wakes whose issue holds no execution lock.
    //
    // Same placement, same cadence and same failure posture as the restore
    // above, and for the same structural reason: the candidate scan requires a
    // non-null lock column, so neither pass can see its own input from there.
    // Runs inside this sweep rather than as its own sweeper so it cannot drift
    // onto a different cadence from the pass that produces its input, and so
    // both the startup and periodic call sites get it with no wiring.
    try {
      const drained = await drainLocklessDeferredIssueWakes();
      result.drainedDeferredWakePromotionWakeIds = drained.promotedWakeIds;
      result.drainedDeferredWakePromotions = drained.promotedWakeIds.length;
      result.drainedDeferredWakeCancellationWakeIds = drained.cancelledWakeIds;
      result.drainedDeferredWakeCancellations = drained.cancelledWakeIds.length;
      result.drainedDeferredWakeSkippedWakeIds = drained.skippedWakeIds;
      result.drainedDeferredWakeSkips = drained.skippedWakeIds.length;
      if (
        result.drainedDeferredWakePromotions > 0 ||
        result.drainedDeferredWakeCancellations > 0 ||
        // Logged on skips alone too. A pass that only skips is the saturation
        // case, and it is the one pass that would otherwise be silent.
        result.drainedDeferredWakeSkips > 0
      ) {
        logger.warn(
          {
            promoted: result.drainedDeferredWakePromotions,
            promotedWakeIds: result.drainedDeferredWakePromotionWakeIds,
            cancelled: result.drainedDeferredWakeCancellations,
            cancelledWakeIds: result.drainedDeferredWakeCancellationWakeIds,
            skipped: result.drainedDeferredWakeSkips,
            skippedWakeIds: result.drainedDeferredWakeSkippedWakeIds,
            // Skips at the cap mean the batch is full of rows this pass could
            // not act on, so a newer stranded wake may never be reached.
            batchSaturatedBySkips:
              result.drainedDeferredWakeSkips >= LOCKLESS_DEFERRED_WAKE_DRAIN_BATCH,
          },
          "drained deferred issue wakes stranded with no execution lock",
        );
      }
    } catch (err) {
      // Same reasoning as the restore above: reconciliation failure must never
      // mask a successful lock clear. Stale ownership blocks every later run;
      // the drain only costs visibility.
      logger.error(
        { err },
        "lockless deferred issue-wake drain failed",
      );
    }

    return result;
  }

  // Self-review non-convergence escalation (BLO-13353 (b)). When a PR authored
  // by the reviewer bot keeps getting actionable self-review feedback without
  // converging, the author↔self-review loop can spin forever — a same-identity
  // self-review can't formally block, so nothing forces a resolution. Once the
  // caller (github-webhook) detects the Nth actionable reopen cycle, hand the
  // issue up the chain of command — manager agent first (reportsTo → creator →
  // CTO/CEO), board only when no agent is invokable (SKILL.md rule #1) — via a
  // recovery action + owner wake. Mirrors the stranded-recovery upsert+wake
  // flow; re-fetches the full issue row so the caller can pass just an id.
  async function escalateStalledSelfReviewPr(input: {
    issueId: string;
    prNumber: number;
    repoFullName: string | null;
    cycleCount: number;
    // BLO-35909: the findings the latest review's ledger asserts are still
    // present, as the ledger names them. The evidence for "not converging" is
    // this list, NOT cycleCount — cycleCount counts every actionable round,
    // converging ones included, so a PR with five converging rounds and one
    // re-raise arrives here as 6 and the old "cycled 6 times without
    // converging" overstated by five. The count is reported as context only.
    reRaisedFindings?: readonly string[];
  }): Promise<{ escalated: boolean; ownerAgentId: string | null; ownerType: "agent" | "board" }> {
    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, input.issueId))
      .then((rows) => rows[0] ?? null);
    if (!issue) return { escalated: false, ownerAgentId: null, ownerType: "board" };

    const resolvedOwnerAgentId = await resolveStrandedIssueRecoveryOwnerAgentId(issue);
    // resolveStrandedIssueRecoveryOwnerAgentId falls back to the current
    // assignee as its last candidate — correct for stranded-run recovery, but
    // here the assignee IS the looping author we're escalating away from.
    // Escalating back to them would just re-arm the loop, so if the only
    // invokable candidate is the assignee, go to the board instead.
    const ownerAgentId =
      resolvedOwnerAgentId && resolvedOwnerAgentId === issue.assigneeAgentId
        ? null
        : resolvedOwnerAgentId;
    const reRaised = input.reRaisedFindings?.length
      ? `re-raised ${input.reRaisedFindings.join(", ")}`
      : "re-raised a finding an earlier review round already raised";
    const action = await recoveryActionsSvc.upsertSourceScoped({
      companyId: issue.companyId,
      sourceIssueId: issue.id,
      kind: "pr_review_non_convergence",
      ownerType: ownerAgentId ? "agent" : "board",
      ownerAgentId,
      previousOwnerAgentId: issue.assigneeAgentId,
      returnOwnerAgentId: issue.assigneeAgentId,
      cause: "self_review_pr_non_convergence",
      fingerprint: `pr_review_non_convergence:${issue.id}:${input.repoFullName ?? "unknown"}:${input.prNumber}`,
      evidence: {
        repoFullName: input.repoFullName,
        prNumber: input.prNumber,
        cycleCount: input.cycleCount,
        reRaisedFindings: input.reRaisedFindings ?? [],
        priorAssigneeAgentId: issue.assigneeAgentId,
      },
      nextAction: ownerAgentId
        // PEN-3397: name the discharge route explicitly. This used to end at
        // "or record a disposition", which names an outcome and no mechanism.
        // Two agents independently read that as an instruction to find a write
        // route, probed four shapes that all put the action id in the PATH
        // (`POST .../recovery-actions/{actionId}/resolve`, `PATCH
        // .../recovery-actions/{actionId}`, ...), got a uniform
        // `404 API route not found`, and filed the conclusion that NO
        // agent-facing discharge route exists and a grant could not fix it.
        // The route exists and always did — the action id belongs in the BODY,
        // and is optional there, because the endpoint resolves the issue's one
        // active action. Spelling the call out is what stops that misreading.
        //
        // The `${reRaised}, after N actionable review rounds` lead-in is
        // BLO-35909's and is kept verbatim: the evidence for non-convergence is
        // the re-raised findings, not the round count, which counts converging
        // rounds too. The two changes are not alternatives — this one replaces
        // only the "or record a disposition" tail.
        //
        // Ally review on #2584 asked that this point at `blocked` +
        // `sourceIssueStatus: "blocked"` for a blocked issue, to stop generating
        // PEN-3991 downgrades at source. Named CONDITIONALLY rather than as the
        // instruction, because `blocked` is not always available: the route
        // refuses it with 422 unless the source issue carries an unresolved
        // first-class `blocks` relation (`routes/issues.ts`), and the measured
        // PEN-3991 population was blocked by infra faults with no such edge. An
        // unconditional steer would hand that population a deterministic refusal
        // in place of a working exit. For them `restored_unverified` is not a row
        // to eliminate — it is the honest record of a discharge on an issue that
        // was not left runnable, which is the whole point of PEN-3991, so the
        // text says plainly what gets recorded instead of hiding it.
        ? `Self-reviewed PR #${input.prNumber} ${reRaised}, after ${input.cycleCount} actionable review rounds. Take over the PR, unblock or reassign the author, or discharge this action yourself: POST /issues/${issue.id}/recovery-actions/resolve with body {"outcome":"restored","resolutionNote":"<why>"} (the action id goes in the BODY as an optional "actionId", never in the path; omit "sourceIssueStatus" to leave the source issue's status untouched. If the issue is waiting on an unresolved first-class blocker, prefer {"outcome":"blocked","sourceIssueStatus":"blocked"} — that returns ownership without claiming a repair, and is refused unless such a blocker exists. On an issue left blocked or cancelled, "restored" is still accepted but recorded as "restored_unverified"). Do not leave the author looping on its own self-review.`
        : `Self-reviewed PR #${input.prNumber} ${reRaised}, after ${input.cycleCount} actionable review rounds, and no invokable agent can own it. Board intervention needed.`,
      wakePolicy: ownerAgentId
        ? { type: "wake_owner", reason: "self_review_pr_non_convergence", ownerAgentId }
        : { type: "board_escalation", reason: "no_invokable_recovery_owner" },
      monitorPolicy: null,
      // PEN-2756: bound this the same way every other owner-waking shape is bounded.
      // The rule stated on `strandedRecoveryWakeAttemptsExhausted` and at the stranded
      // creation site is "a shape that wakes an owner is bounded; the monitor-only and
      // manual-repair shapes are not, because they wake nobody". This path wakes an owner
      // (`enqueueWakeup` below) and yet passed `maxAttempts: null` with no `timeoutAt`,
      // which put it on the wrong side of that rule.
      //
      // The consequence was not merely an unbounded wake budget. `maxAttempts === null`
      // short-circuits `strandedRecoveryWakeAttemptsExhausted` before it reads the horizon,
      // and `escalateExpiredWakeHorizons` — the only sweep that retires a spent action —
      // requires BOTH `maxAttempts` and `timeoutAt` to be non-null. So this shape could not
      // expire, could not exhaust, and could not be retired: once minted it stayed `active`
      // until an agent resolved it by hand. Observed on PEN-2190 (5 days active; its PR
      // merged 4h11m after the beacon fired) and PEN-2370 (9.4h; PR merged after 42m).
      //
      // Bounded only when an owner is actually woken. The board-escalation shape below
      // (`ownerAgentId === null`) wakes nobody and stays unbounded, consistent with the rule.
      ...(ownerAgentId ? recoveryActionBoundsAtCreation(new Date()) : { maxAttempts: null }),
      lastAttemptAt: new Date(),
    });

    if (ownerAgentId) {
      await deps.enqueueWakeup(ownerAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "self_review_pr_non_convergence",
        idempotencyKey: `self_review_pr_non_convergence:${action.id}:${action.attemptCount}`,
        payload: {
          issueId: issue.id,
          sourceIssueId: issue.id,
          recoveryActionId: action.id,
          prNumber: input.prNumber,
          repoFullName: input.repoFullName,
          cycleCount: input.cycleCount,
        },
        requestedByActorType: "system",
        requestedByActorId: null,
        contextSnapshot: {
          issueId: issue.id,
          taskId: issue.id,
          wakeReason: "self_review_pr_non_convergence",
          source: "issue_recovery_action",
          recoveryActionId: action.id,
          sourceIssueId: issue.id,
          prNumber: input.prNumber,
        },
      });
    }

    return { escalated: true, ownerAgentId, ownerType: ownerAgentId ? "agent" : "board" };
  }

  /**
   * PEN-3397: discharge `pr_review_non_convergence` actions whose PR has closed.
   *
   * The escalation's entire premise is "an author is looping on its own
   * self-review and nothing forces a resolution". A closed PR ends that loop by
   * construction — merged, the loop converged; closed unmerged, it was abandoned
   * or superseded. Either way there is no author left to unstick.
   *
   * Nothing was watching for that. PEN-2756 bounded the shape so it can no longer
   * re-fire forever, and BLO-24662's `escalateExpiredWakeHorizons` moves a spent
   * one to `escalated` — but `escalated` is deliberately NOT terminal (it stays
   * inside `ACTIVE_RECOVERY_ACTION_STATUSES` so the row keeps holding
   * `issue_recovery_actions_active_source_uq`; see the note on
   * `escalateExpiredWakeHorizons`). So a moot action still read as active and
   * still sat on its owner's plate. Measured on two live rows: `6542ffc8` asked
   * the CTO to "take over" onprem-k8s#3076 for **3 days** after that PR merged —
   * it merged 3h22m after the action was created, and 3h22m after its own
   * `timeoutAt`.
   *
   * Discharging DOES free that uniqueness slot — the very thing the note above
   * declines to do — and that is deliberate here, because the difference is the
   * TRIGGER, not the status. That note's concern is a *sweep* freeing the slot
   * and then minting a brand-new action with a fresh budget and horizon on its
   * next pass, which is self-perpetuating precisely because the sweep runs
   * unconditionally on a timer. This path frees the slot only on an observed
   * PR-close, and re-minting requires a fresh actionable review cycle on that PR
   * (`github-webhook.ts` -> `escalateStalledSelfReviewPr`), which a closed PR
   * does not generate unaided. If the PR is reopened and review cycles genuinely
   * resume, a new action is the CORRECT outcome rather than a re-fire loop.
   *
   * Matched on the FINGERPRINT, which the creation site above builds from
   * `(issue.id, repoFullName, prNumber)` and is therefore exactly reconstructible
   * here. That is what makes passing a broad candidate issue list safe: an issue
   * that merely mentions this PR, or carries a non-convergence action for a
   * DIFFERENT PR, cannot match. Do not relax this to a `kind`-only predicate — an
   * issue can legitimately carry an action for another PR.
   *
   * Resolving (rather than cancelling) on merge is the honest outcome: the
   * condition the action flagged genuinely cleared. A PR closed unmerged is
   * recorded `cancelled`, matching how the wake backstop records an action whose
   * premise went stale rather than succeeded.
   */
  async function closePrReviewNonConvergenceForClosedPr(input: {
    repoFullName: string | null;
    prNumber: number;
    merged: boolean;
    candidateIssues: ReadonlyArray<{ id: string; companyId: string; identifier?: string | null }>;
    runId?: string | null;
  }): Promise<{ closed: number; issueIds: string[] }> {
    const closedIssueIds: string[] = [];
    for (const issue of input.candidateIssues) {
      // Contained per candidate: one issue's failure must not abort the rest,
      // and this whole path is best-effort decoration on the webhook.
      try {
        const fingerprint =
          `pr_review_non_convergence:${issue.id}:${input.repoFullName ?? "unknown"}:${input.prNumber}`;
        const resolutionNote = input.merged
          ? `Recovery action discharged automatically: PR #${input.prNumber} merged, so the self-review loop it flagged has converged and there is no author left to unstick.`
          : `Recovery action cancelled automatically: PR #${input.prNumber} closed without merging, so the self-review loop it flagged has ended.`;
        const resolved = await recoveryActionsSvc.resolveActiveForIssue({
          companyId: issue.companyId,
          sourceIssueId: issue.id,
          kind: "pr_review_non_convergence",
          fingerprint,
          // Deliberately no `sourceIssueStatus` equivalent: this closes the
          // recovery action ONLY. A merged PR does not by itself mean the source
          // issue is done, and moving it here would silently complete work whose
          // Done-when nobody evaluated.
          status: input.merged ? "resolved" : "cancelled",
          // `cancelled` is restricted to board actors on the REST surface
          // (`routes/issues.ts` -> `assertBoard`). That gate scopes who may
          // *assert* an action failed, and this is a system-initiated discharge
          // acting on an observed GitHub event rather than an agent's judgement,
          // so it deliberately does not go through it.
          outcome: input.merged ? "restored" : "cancelled",
          resolutionNote,
        });
        if (!resolved) continue;
        closedIssueIds.push(issue.id);

        // Contained SEPARATELY from the discharge above, and not merely for
        // tidiness: by this line the action is already resolved and already
        // counted in the returned `closed`. Sharing the outer catch would report
        // "auto-discharge failed" for a discharge that in fact SUCCEEDED, and
        // send the next reader debugging a write that worked. A failure here
        // costs an audit row, not the discharge.
        try {
          await logActivity(db, {
            companyId: issue.companyId,
            actorType: "system",
            actorId: "pr_review_non_convergence_pr_closed",
            agentId: resolved.ownerAgentId,
            runId: input.runId ?? null,
            action: "issue.recovery_action_resolved",
            entityType: "issue",
            entityId: issue.id,
            details: {
              source: "recovery.close_pr_review_non_convergence_for_closed_pr",
              identifier: issue.identifier ?? null,
              repoFullName: input.repoFullName,
              prNumber: input.prNumber,
              prMerged: input.merged,
              recoveryActionId: resolved.id,
              recoveryActionStatus: resolved.status,
              outcome: resolved.outcome,
              recoveryOwnerAgentId: resolved.ownerAgentId,
            },
          });
        } catch (err) {
          logger.warn(
            {
              err,
              issueId: issue.id,
              prNumber: input.prNumber,
              repoFullName: input.repoFullName,
              recoveryActionId: resolved.id,
            },
            "pr_review_non_convergence auto-discharge succeeded but its audit-log write failed (non-fatal)",
          );
        }
      } catch (err) {
        logger.warn(
          { err, issueId: issue.id, prNumber: input.prNumber, repoFullName: input.repoFullName },
          "pr_review_non_convergence auto-discharge failed for issue (non-fatal)",
        );
      }
    }

    return { closed: closedIssueIds.length, issueIds: closedIssueIds };
  }

  return {
    escalateStalledSelfReviewPr,
    closePrReviewNonConvergenceForClosedPr,
    buildRunOutputSilence,
    closeRecoveredCcrotateCapacityEscalations,
    escalateCcrotateCapacityExhausted,
    escalateStrandedRecoveryIssueInPlace,
    escalateStrandedAssignedIssue,
    recordWatchdogDecision,
    scanSilentActiveRuns,
    dismissStaleEvaluationOnRunTerminated,
    reconcileStrandedAssignedIssues,
    sweepStaleIssueLocks,
    buildIssueGraphLivenessAutoRecoveryPreview,
    reconcileResolvedDependencyWakeBackstop,
    reconcileStrandedRecoveryWakeBackstop,
    reconcileStrandedRecoveryHandBacks,
    reconcileExpiredRecoveryWakeHorizons,
    reconcileRestoredExecutionRecoveryActions,
    reconcileIssueGraphLiveness,
    readRecoveryTimerIntervalMs,
  };
}
