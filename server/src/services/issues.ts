import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, exists, gt, gte, inArray, isNotNull, isNull, like, lt, lte, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, DbTransaction } from "@paperclipai/db";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  authUsers,
  approvals,
  assets,
  companies,
  companyMemberships,
  costEvents,
  documentRevisions,
  issueFieldRevisions,
  documents,
  financeEvents,
  goals,
  heartbeatRuns,
  routineRuns,
  executionWorkspaces,
  externalRuntimeReservations,
  issueApprovals,
  issueAttachments,
  issueCreateIdempotencyKeys,
  issueInboxArchives,
  issueLabels,
  issueWatchdogs,
  issuePlanDecompositions,
  issueRecoveryActions,
  issueRelations,
  issueComments,
  issueDocuments,
  issueReadStates,
  issueThreadInteractions,
  issueWorkProducts,
  issues,
  labels,
  linearIssueLinks,
  milestones,
  projectWorkspaces,
  projects,
  workspaceOperations,
} from "@paperclipai/db";
import type {
  AcceptedPlanDecomposition,
  IssueComment,
  IssueCommentAuthorType,
  IssueCommentDerivedAuthorSource,
  IssueCommentMetadata,
  IssueCommentPresentation,
  IssueBlockerAttention,
  IssueBlockedInboxAttention,
  IssueBlockedInboxIssueRef,
  IssueProductivityReview,
  IssueProductivityReviewTrigger,
  IssueRelationIssueSummary,
  IssueParkedDispositionInput,
  IssueWatchdogSummary,
  LowTrustBoundary,
  SuccessfulRunHandoffState,
} from "@paperclipai/shared";
import {
  clampIssueRequestDepth,
  extractAgentMentionIds,
  extractProjectMentionIds,
  issueCommentAuthorTypeSchema,
  issueCommentMetadataSchema,
  issueCommentPresentationSchema,
  isAgentStatusInvokable,
  isUuidLike,
  NON_HUMAN_USER_SENTINEL_IDS,
  ISSUE_PRODUCTIVITY_REVIEW_TRIGGERS,
  normalizeIssueIdentifier as normalizeIssueReferenceIdentifier,
  SYSTEM_ISSUE_DOCUMENT_KEYS,
  ISSUE_STATUS_ADJUDICATION_DOCUMENT_KEY,
  ISSUE_STATUS_ADJUDICATION_DOCUMENT_ROUTE,
  type ExecutionWorkspaceConfig,
  type IssueExecutionMonitorStateStatus,
  type IssueExecutionState,
} from "@paperclipai/shared";
import { badRequest, conflict, HttpError, notFound, unprocessable } from "../errors.js";
import {
  assertPluginFencingGeneration,
  type ResolvedPluginFencingPrecondition,
} from "./plugin-fencing.js";
import { incrementBlockerResolvedWakeMetric } from "./blocker-resolved-wake-metrics.js";
import {
  checkoutRestoreStatusExpression,
  lockIssueOwnership,
  restoreCheckoutPromotedStatus,
} from "./issue-checkout-status.js";
import { externalWaitDescriptionCandidate, externalWaitFromDescription } from "./external-wait-declaration.js";
// PEN-6587 moved the definition to a leaf module so `issue-checkout-status.ts` can read it
// without closing an import cycle. Re-exported here so every existing importer is unchanged.
export { externalWaitFromDescription };
import { logger } from "../middleware/logger.js";
import { captureIssueListAnalyzeProbe } from "../lib/issue-list-analyze-probe.js";
import { captureWakeDiagnosticsAnalyzeProbe } from "../lib/issue-wake-diagnostics-analyze-probe.js";
import {
  captureTimedOutIssueListPlan,
  type ExplainableQuery,
} from "../lib/issue-list-timeout-explain.js";
import { findPgError, STATEMENT_TIMEOUT_SQLSTATE } from "../lib/db-retry.js";
import { recordProjectPrimaryWorkspaceFallback } from "./metrics.js";
import { parseObject } from "../adapters/utils.js";
import {
  hydrateSuccessfulRunHandoffLiveness,
  resolveSuccessfulRunHandoffForTerminalIssues,
  resolveSuccessfulRunHandoffForLaterContinuation,
  SUCCESSFUL_RUN_HANDOFF_LIVE_WAKE_STATUSES,
} from "./successful-run-handoff-state.js";
import {
  defaultIssueExecutionWorkspaceSettingsForProject,
  gateProjectExecutionWorkspacePolicy,
  hasReusableExecutionWorkspaceBinding,
  issueExecutionWorkspaceModeForPersistedWorkspace,
  isUnrunnableWorktreeCombo,
  parseIssueExecutionWorkspaceSettings,
  parseProjectExecutionWorkspacePolicy,
  resolvePinnedIssueWorkspaceStrategyType,
  WORKSPACE_PREFLIGHT_BLOCKED_ACTIVITY_ACTION,
  WORKSPACE_PREFLIGHT_STATE_ACTIVITY_ACTIONS,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
  type ParsedExecutionWorkspaceMode,
} from "./execution-workspace-policy.js";
import { keepStoredBaseRefSnapshot, mergeExecutionWorkspaceConfig } from "./execution-workspaces.js";
import { buildInitialIssueMonitorFields, buildIssueMonitorEligibilityClear, normalizeIssueExecutionPolicy, parseIssueExecutionState } from "./issue-execution-policy.js";
import { logIssueMonitorClearedUndeliverable, type ActivityPublish } from "./activity-log.js";
import { isDeliberateParkActive, isIssueParkExpiryWakeStatus } from "./issue-park-expiry.js";
import {
  ISSUE_EXECUTION_LOCK_REAPABLE_NEVER_STARTED_RUN_STATUSES,
  TERMINAL_HEARTBEAT_RUN_STATUS_VALUES,
  TERMINAL_HEARTBEAT_RUN_STATUSES,
  runOwnsIssueExecutionLock,
} from "./issue-execution-lock.js";
import { instanceSettingsService, readInstanceSettingsOn } from "./instance-settings.js";
import {
  assertNotDuplicatePrReviewIssue,
  inferPrReviewTargetFromCanonicalTitle,
  canonicalReviewTitleHeadSha,
  lockPrReviewIssueScopes,
  normalizePrReviewRepoFullName,
} from "./pr-review-duplicate-issue-guard.js";
import { redactCurrentUserText } from "../log-redaction.js";
import { redactRunError, redactSensitiveText } from "../redaction.js";
import { resolveIssueGoalId, resolveNextIssueGoalId } from "./issue-goal-fallback.js";
import {
  evaluateIssueRepoBinding,
  formatIssueRepoBindingComment,
  issueRepoBindingCommentIdempotencyKey,
} from "./issue-repo-binding-guard.js";
import { getRunLogStore } from "./run-log-store.js";
import { getTelemetryClient } from "../telemetry.js";
import { getDefaultCompanyGoal } from "./goals.js";
import { assertAssignableAgent } from "./agent-assignability.js";
import { allocateIdentifier, deleteLinearIssueForCompany } from "./identifier-allocator.js";
import {
  summarizeIssueWatchdog,
  upsertIssueWatchdogForIssue,
} from "./task-watchdogs.js";
import {
  isVerifiedIssueTreeControlInteractionWake,
  issueTreeControlService,
  type ActiveIssueTreePauseHoldGate,
} from "./issue-tree-control.js";
import { runEvidenceGate, type EvidenceFetchResult } from "./evidence-gate-wiring.js";
import { countDoneWhenBullets } from "./evidence-gate.js";
import { shouldBlockNarratedDone } from "./done-gate.js";
import {
  githubFetchPrHeadSha,
  githubFetchCommitAuthorEmail,
  githubFetchPrAuthorLogin,
  githubGetPullRequestGate,
  githubHasCommitEvidence,
  githubListReviewerSurfacesAtPr,
} from "./github-app-auth.js";
import { buildGithubTruthProbe, type TruthProbe } from "./evidence-truth.js";
import { loadConfig } from "../config.js";
import {
  ALERTMANAGER_ORIGIN_KIND,
  parseIssueGraphLivenessIncidentKey,
  RECOVERY_ORIGIN_KINDS,
} from "./recovery/origins.js";
import {
  ROUTINE_EXECUTION_ORIGIN_KIND,
  postRoutineSchedulerFailureHeartbeat,
  type RoutineSchedulerHeartbeatIssue,
  type SchedulerHeartbeatAddComment,
} from "./recovery/routine-scheduler-heartbeat.js";
import { classifyIssueGraphLiveness, PENDING_INTERACTION_MAX_AGE_MS, type IssueLivenessFinding } from "./recovery/issue-graph-liveness.js";
import { readRecoveryRunWriteClass, type RecoveryRunWriteClass } from "./recovery/model-profile-hint.js";
import {
  ACTIVE_RECOVERY_ACTION_STATUSES,
  BLOCKED_AUTO_RESUME_SUPPRESSING_RECOVERY_ACTION_STATUSES,
} from "./issue-recovery-actions.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { wakeRequestTargetsIssueCondition } from "./agent-wakeup-target.js";
import { finalizeSummarySlotsForTerminalIssue } from "./summary-slot-finalization.js";

/** BLO-27572: a routine-execution cancellation observed under the row lock, held
 * until the transaction commits so the receipt is posted outside it. */
type PendingRoutineCancellationReceipt =
  | { issue: RoutineSchedulerHeartbeatIssue; previousStatus: string }
  | null;

const ALL_ISSUE_STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled"];
const OPEN_ROUTINE_EXECUTION_ISSUE_STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked"] as const;
const ISSUE_PARENT_ANCESTRY_VALIDATION_MAX_DEPTH = 256;
const ANCHOR_ALIAS = "after_cursor_anchor";
const MAX_ISSUE_COMMENT_PAGE_LIMIT = 500;
export const ISSUE_LIST_DEFAULT_LIMIT = 500;
export const ISSUE_LIST_MAX_LIMIT = 1000;
/**
 * Non-terminal issue statuses. This is the population an "open assignment"
 * census covers; `done` and `cancelled` are excluded.
 */
export const OPEN_ISSUE_STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked"] as const;
/**
 * Safety bound on the number of per-agent groups a single census may return.
 * A company has tens of agents, so this never fires in practice — but the
 * contract must be able to *say* it was truncated rather than silently
 * returning a prefix, which is exactly the failure mode this census exists to
 * remove (`limit=10000` silently clamped to 1000 with no completion signal).
 */
export const OPEN_ASSIGNMENT_CENSUS_MAX_AGENT_GROUPS = 5000;
const BLOCKED_PROMOTION_AWAITING_USER_EVENT = "sweep_blocked_promotion_skipped_awaiting_user";
const BLOCKED_PROMOTION_AWAITING_USER_COUNTER = "sweep.blocked_promotion_skipped_awaiting_user";
export const ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS = 100;
export const ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS = 50;
export const ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS = 50;
export const ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS = 14;
/**
 * Per-statement budget for the two wake-diagnostics reads (PEN-6085).
 *
 * ## Why this route needs its own bound rather than the 30 s role default
 *
 * Neither read can be index-served. `wakeRequestTargetsIssue` is a four-arm
 * disjunction over `agent_wakeup_requests.payload`, and that column carries no
 * index of any kind (`packages/db/src/schema/agent_wakeup_requests.ts`) — so
 * the only object available is `agent_wakeup_requests_company_requested_idx`
 * `(company_id, requested_at)`, and the JSONB arms are a per-row recheck on top
 * of it. The activity read is the same shape against `activity_log`: its
 * `action` allowlist and the `details ->> 'issueId'` arms are both unindexed,
 * so it walks `(company_id, created_at)` too.
 *
 * ⚠️ **`LIMIT 51` does not bound either walk.** It short-circuits only while
 * matches are DENSE near the top of the range. A row whose wakes are sparse in
 * the window — which is most rows, and every row the operator is most likely to
 * be investigating — is answered only after the whole 14-day company range has
 * been walked and rechecked. Both tables are in the `large` bucket
 * (`packages/db/src/table-size-estimates.ts`: ~13.2M and ~5.7M estimated rows)
 * and `agent_wakeup_requests` is pruned by nothing, so that range grows
 * without bound while the cap on what is RETURNED stays at 50.
 *
 * Measured on production 2026-11-08 (`GET /api/issues/:id/diagnostics/wakes`,
 * `paperclip_http_request_duration_seconds_bucket`, 24 h): ~77% of requests
 * answer under 2.5 s, and ~9% land in the **30–60 s** bucket. The upper bucket
 * is the two reads being SEQUENTIAL `await`s, each separately bounded by the
 * 30 s role default — so the route's worst case was 2x `statement_timeout`,
 * and a caller saw `503` after a minute.
 *
 * ## Why 10 s, and why not 5
 *
 * The burn is the point: PEN-5591 measured that a statement's cost is paid IN
 * FULL even when it is cancelled, and that this burn is the mechanism by which
 * one route sheds the rest of the fleet. A diagnostic read — low traffic, never
 * on a user request path — has no claim on 30 s of a pool whose contention was
 * measured at 47–69 waiting queries against a max of 72 at the exact minutes
 * this route returned `503`.
 *
 * ⚠️ But a degraded answer is still a FAILURE of what this surface is for, and
 * the bound must not be tuned against quiet-period numbers. The 24 h histogram
 * (p77 ≈ 2.5 s) is dominated by idle time and is the wrong calibration input:
 * re-probed under live load on 2026-11-08T09:21Z, one row answered correctly in
 * **14.3 s** having taken 1.6 s an hour earlier, while two others were cancelled
 * at 30.9 s and 32.9 s.
 *
 * That is the whole tension. This instrument is needed MOST during the
 * high-contention incidents that make it slowest, so a bound tight enough to
 * look good against the median would blind the tool exactly when it is being
 * read.
 *
 * ⛔ 10 s does NOT cover that measurement, and this comment must not be read as
 * claiming it does: the 14.3 s read above is a read that SUCCEEDED and that
 * 10 s would have degraded. No bound below ~15 s covers it, and a bound that
 * high gives up most of the burn reduction that motivates this change at all.
 * So 10 s is a burn-vs-coverage COMPROMISE, not a fitted value — twice the
 * idle-period p77 (≈2.5 s), a third of the 30 s it replaces, and short of the
 * one loaded success we have. It is picked against a sample of ONE loaded
 * success and is the weakest-evidenced number in this change.
 *
 * ⇒ Re-tune it against the `degraded` rate once this has run in production:
 * that flag is what makes the question answerable, and it was not measurable
 * before. If degraded reads are common, raise it; the burn ceiling is the cost
 * to weigh, not the median latency.
 *
 * Either way 10 s still cuts the worst case from ~60 s wall (two sequential
 * 30 s budgets) to ~10 s wall and 20 connection-seconds.
 *
 * This bounds the burn; it does not remove it. Making the predicate
 * index-served is the structural fix and is filed separately — see the module
 * note on {@link wakeRequestTargetsIssue}.
 */
export const ISSUE_WAKE_DIAGNOSTICS_STATEMENT_TIMEOUT_MS = 10_000;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_DEPTH = 8;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_NODES = 100;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_BLOCKERS_PER_NODE = 20;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_WAKE_REQUESTS_PER_NODE = 5;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS_PER_NODE = 5;
const ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE = 500;
export const MAX_CHILD_ISSUES_CREATED_BY_HELPER = 25;
const MAX_CHILD_COMPLETION_SUMMARIES = 20;
const CHILD_COMPLETION_SUMMARY_BODY_MAX_CHARS = 500;

function preserveInReviewExecutionStageCheckoutCondition() {
  return sql`(
    ${issues.status} = 'in_review'
    AND ${issues.executionState} ->> 'status' = 'pending'
    AND coalesce(${issues.executionState} -> 'currentParticipant', 'null'::jsonb) <> 'null'::jsonb
  )`;
}

// BLO-22666 AC3: the row-level half of the `currentParticipant` claim — the
// stage is still pending AND pinned to this agent. Written as a SQL predicate so
// it can be re-asserted inside the claiming UPDATE, making the claim a genuine
// compare-and-swap against a stage that may advance underneath it.
//
// Mirrors the null-safety of preserveInReviewExecutionStageCheckoutCondition:
// `->>` on a JSONB `null` yields SQL NULL, and `NULL = <agentId>` is NULL rather
// than true, so an absent or user-typed participant can never match.
function pendingExecutionStageAgentParticipantCondition(agentId: string) {
  return sql`(
    ${issues.executionState} ->> 'status' = 'pending'
    AND ${issues.executionState} -> 'currentParticipant' ->> 'type' = 'agent'
    AND ${issues.executionState} -> 'currentParticipant' ->> 'agentId' = ${agentId}
  )`;
}

function checkoutStatusForCurrentRow() {
  return sql<string>`CASE
    WHEN ${preserveInReviewExecutionStageCheckoutCondition()} THEN 'in_review'
    ELSE 'in_progress'
  END`;
}

function checkoutStartedAtForCurrentRow(now: Date) {
  const nowIso = now.toISOString();
  return sql<Date | null>`CASE
    WHEN ${preserveInReviewExecutionStageCheckoutCondition()} THEN ${issues.startedAt}
    WHEN ${issues.status} = 'in_progress' THEN ${issues.startedAt}
    ELSE ${nowIso}::timestamptz
  END`;
}
// Non-human author sentinels that agents post under. These ARE eligible for
// agent-attribution derivation even though `local-board` is also materialized
// as a row in the `user` table (it is the implicit board admin). Genuine human
// users — real signups with their own ids — are never reattributed.
const NON_HUMAN_SENTINEL_AUTHOR_USER_IDS = NON_HUMAN_USER_SENTINEL_IDS;
const ISSUE_COMMENT_RUN_LOG_DERIVATION_MAX_LOG_BYTES = 2_000_000;
const ISSUE_COMMENT_RUN_LOG_DERIVATION_CHUNK_BYTES = 256_000;
const ISSUE_COMMENT_RUN_LOG_DERIVATION_END_SLACK_MS = 60_000;
const EVIDENCE_DESCRIPTION_HISTORY_LIMIT = 100;
const ISSUE_COMMENT_RUN_LOG_DERIVATION_MAX_PARALLEL_READS = 8;
function awaitingUserInputReason(body: string): string | null {
  const normalized = body.toLowerCase();
  const hasExplicitPhrase = [
    /\bpick (?:a|an)\b/,
    /\bconfirm\b/,
    /\blet me know\b/,
    /\bblocked on clarification\b/,
    /\bblocked awaiting\b/,
    /\bawaiting user\b/,
    /\bawaiting your\b/,
  ].some((phrase) => phrase.test(normalized));
  if (hasExplicitPhrase) return "explicit_phrase";

  const hasQuestion = body.includes("?");
  const hasUserMention = /(^|\s)@[^\s]+|user:\/\//.test(body);
  if (hasQuestion && hasUserMention) return "question_with_user_mention";

  return null;
}

async function findBlockedPromotionsAwaitingUserInput(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
) {
  if (issueIds.length === 0) return new Map<string, {
    commentId: string;
    commentCreatedAt: Date;
    reason: string;
  }>();

  const latestAgentComments = await dbOrTx
    .selectDistinctOn([issueComments.issueId], {
      id: issueComments.id,
      issueId: issueComments.issueId,
      body: issueComments.body,
      createdAt: issueComments.createdAt,
    })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.companyId, companyId),
        inArray(issueComments.issueId, issueIds),
        or(
          sql<boolean>`${issueComments.authorAgentId} IS NOT NULL`,
          sql<boolean>`${issueComments.createdByRunId} IS NOT NULL`,
          eq(issueComments.authorType, "agent"),
        )!,
      ),
    )
    .orderBy(issueComments.issueId, desc(issueComments.createdAt), desc(issueComments.id)) as Array<{
      id: string;
      issueId: string;
      body: string;
      createdAt: Date;
    }>;

  const awaitingComments = latestAgentComments.flatMap((comment) => {
    const reason = awaitingUserInputReason(comment.body);
    return reason ? [{ ...comment, reason }] : [];
  });
  if (awaitingComments.length === 0) return new Map();

  const latestUserReplies = await dbOrTx
    .selectDistinctOn([issueComments.issueId], {
      issueId: issueComments.issueId,
      createdAt: issueComments.createdAt,
    })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.companyId, companyId),
        inArray(issueComments.issueId, awaitingComments.map((comment) => comment.issueId)),
        sql<boolean>`${issueComments.authorUserId} IS NOT NULL`,
      ),
    )
    .orderBy(issueComments.issueId, desc(issueComments.createdAt), desc(issueComments.id)) as Array<{
      issueId: string;
      createdAt: Date;
    }>;
  const latestUserReplyByIssueId = new Map(
    latestUserReplies.map((comment) => [comment.issueId, comment.createdAt] as const),
  );

  return new Map(awaitingComments.flatMap((comment) => {
    const latestUserReply = latestUserReplyByIssueId.get(comment.issueId);
    if (latestUserReply && latestUserReply > comment.createdAt) return [];
    return [[comment.issueId, {
      commentId: comment.id,
      commentCreatedAt: comment.createdAt,
      reason: comment.reason,
    }] as const];
  }));
}

function recordBlockedPromotionAwaitingUserSkip(input: {
  issueId: string;
  commentId: string;
  commentCreatedAt: Date;
  reason: string;
  triggerPath: BlockedIssueAutoResumeTriggerPath;
}) {
  const details = {
    event: BLOCKED_PROMOTION_AWAITING_USER_EVENT,
    counter: BLOCKED_PROMOTION_AWAITING_USER_COUNTER,
    ...input,
    commentCreatedAt: input.commentCreatedAt.toISOString(),
  };
  logger.info(details, "automatic blocked issue wake skipped because latest agent comment awaits user input");
  getTelemetryClient()?.track(BLOCKED_PROMOTION_AWAITING_USER_COUNTER, {
    reason: input.reason,
    triggerPath: input.triggerPath,
  });
}

export const ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_DAYS = 7;
const ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_MS = ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const ISSUE_CREATE_IDEMPOTENCY_KEY_CLEANUP_BATCH_SIZE = 500;
const DELETED_ISSUE_COMMENT_BODY = "";
const ISSUE_WAKE_DIAGNOSTICS_ACTIVITY_ACTIONS = ["issue.tree_hold_wakeup_deferred"] as const;

/**
 * Match the wake requests that target `issueId`.
 *
 * ⚠️ **This predicate cannot be index-served, and that is the whole cost of
 * `GET /api/issues/:id/diagnostics/wakes` (PEN-6085).** `payload` carries no
 * index — not btree, not GIN, not an expression index — so each of these four
 * arms is a per-row recheck that forces a heap fetch and a `jsonb` detoast.
 * The only object the planner can use is
 * `agent_wakeup_requests_company_requested_idx` `(company_id, requested_at)`,
 * which bounds the walk to the caller's lookback window and nothing finer.
 *
 * The same four-arm shape is read by `heartbeat.ts`, `recovery/service.ts`,
 * `task-watchdogs.ts` and `successful-run-handoff-state.ts`, so an index that
 * serves it would serve those too — but `agent_wakeup_requests` is the largest
 * table in the schema and the candidate shapes differ in what they cost to
 * maintain, so that is a sized change rather than a drive-by. It is filed
 * separately; {@link ISSUE_WAKE_DIAGNOSTICS_STATEMENT_TIMEOUT_MS} bounds the
 * damage until it lands.
 *
 * ⛔ Do NOT collapse these arms to the `coalesce(...)` used by the blocked-inbox
 * and subtree reads. `coalesce` returns the FIRST non-null key, so it matches
 * only one identity per row; this disjunction matches a row whose nested
 * `_paperclipWakeContext` names a different issue than its top-level `issueId`.
 * Narrowing it would silently drop wake history from an audit surface, which is
 * the failure this row exists to fix rather than reproduce.
 */
function wakeRequestTargetsIssue(issueId: string) {
  return wakeRequestTargetsIssueCondition(issueId);
}

function wakeDiagnosticActivityTargetsIssue(issueId: string) {
  return sql`(
    (${activityLog.entityType} = 'issue' and ${activityLog.entityId} = ${issueId})
    or ${activityLog.details} ->> 'issueId' = ${issueId}
    or ${activityLog.details} ->> 'rootIssueId' = ${issueId}
  )`;
}

/**
 * Run one wake-diagnostics read under its own bounded transaction, degrading to
 * an empty section instead of failing the request when the bound is hit
 * (PEN-6085).
 *
 * `SET LOCAL statement_timeout` NARROWS the role default here rather than
 * widening it, and it reverts with the transaction, so the tightened bound can
 * never leak onto a pooled connection serving ordinary traffic.
 *
 * ⚠️ A degraded section is NOT a truncated one and the response reports them
 * separately. `truncated` means "more rows exist beyond the cap" — the answer is
 * correct as far as it goes. `degraded` means "this section could not be read at
 * all", so an EMPTY list is not evidence of absence. Collapsing the two would
 * let a timed-out read present as a confident "no wakes recorded", which is the
 * worst possible failure for an audit surface whose whole job is reconstructing
 * wakes that went missing.
 *
 * Only `57014` degrades. Any other error is a real fault and still throws.
 *
 * Exported for tests.
 */
export async function readBoundedWakeDiagnosticsSection<T>(
  db: Db,
  section: "wakeRequests" | "activityRecords",
  issueId: string,
  read: (tx: DbTransaction) => Promise<T[]>,
): Promise<{ rows: T[]; degraded: boolean }> {
  try {
    const rows = await db.transaction(async (tx) => {
      await tx.execute(
        sql.raw(`SET LOCAL statement_timeout = '${ISSUE_WAKE_DIAGNOSTICS_STATEMENT_TIMEOUT_MS}ms'`),
      );
      return read(tx);
    });
    return { rows, degraded: false };
  } catch (error) {
    if (findPgError(error)?.code !== STATEMENT_TIMEOUT_SQLSTATE) throw error;
    logger.warn(
      {
        issueId,
        section,
        statementTimeoutMs: ISSUE_WAKE_DIAGNOSTICS_STATEMENT_TIMEOUT_MS,
      },
      "issue wake diagnostics section degraded on statement timeout",
    );
    return { rows: [], degraded: true };
  }
}

function assertTransition(from: string, to: string) {
  if (from === to) return;
  if (!ALL_ISSUE_STATUSES.includes(to)) {
    throw conflict(`Unknown issue status: ${to}`);
  }
}

function applyStatusSideEffects(
  status: string | undefined,
  patch: Partial<typeof issues.$inferInsert>,
): Partial<typeof issues.$inferInsert> {
  if (!status) return patch;

  if (status === "in_progress" && !patch.startedAt) {
    patch.startedAt = new Date();
  }
  if (status === "done") {
    patch.completedAt = new Date();
  }
  if (status === "cancelled") {
    patch.cancelledAt = new Date();
  }
  return patch;
}

function workspaceWorktreeRequiresProjectDetails() {
  return {
    code: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
    remediation: WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
  };
}

function assertExplicitPinnedWorktreeIssueRunnable(input: {
  projectId: string | null | undefined;
  projectWorkspaceId: string | null | undefined;
  executionWorkspaceId: string | null | undefined;
  executionWorkspacePreference: string | null | undefined;
  executionWorkspaceSettings: unknown;
}) {
  const settings = parseIssueExecutionWorkspaceSettings(input.executionWorkspaceSettings);
  const mode = settings?.mode;
  if (mode !== "isolated_workspace" && mode !== "operator_branch") return;

  const resolvedMode = mode as ParsedExecutionWorkspaceMode;
  if (
    isUnrunnableWorktreeCombo({
      issue: {
        projectId: input.projectId ?? null,
        projectWorkspaceId: input.projectWorkspaceId ?? null,
        executionWorkspaceId: input.executionWorkspaceId ?? null,
        executionWorkspacePreference: input.executionWorkspacePreference ?? null,
      },
      resolvedMode,
      resolvedStrategy: resolvePinnedIssueWorkspaceStrategyType({
        mode: resolvedMode,
        issueSettings: settings,
      }),
      hasResolvablePriorSessionWorkspace: false,
    })
  ) {
    throw unprocessable(
      WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
      workspaceWorktreeRequiresProjectDetails(),
    );
  }
}

// Two deliberately different questions about the same three fields. Collapsing
// them into one `!= null` predicate regressed recovery escalation once already
// (PR #811), so they stay separate and each call site picks explicitly.
//
// Did the caller *mention* any workspace field? An explicit `null` counts.
// Passing all three as null is how a caller opts OUT of inheriting a parent's
// execution workspace — recovery/service.ts does exactly that for a liveness
// escalation it parents to the recovery issue, to stop the escalation adopting
// the blocker's checkout. The inheritance-suppression sites must therefore read
// null as a real override, or that opt-out silently stops working.
function hasExplicitExecutionWorkspaceOverride(input: {
  executionWorkspaceId?: string | null;
  executionWorkspacePreference?: string | null;
  executionWorkspaceSettings?: unknown;
}) {
  return (
    input.executionWorkspaceId !== undefined ||
    input.executionWorkspacePreference !== undefined ||
    input.executionWorkspaceSettings !== undefined
  );
}

// Did the caller supply an actual workspace *value*? Explicit nulls do not
// count. Sole-led-project inference keys off this one, because the board/UI
// intake path serializes explicit nulls and must still get inference — that
// intake case is the whole point of BLO-18760.
function hasExecutionWorkspaceIntent(input: {
  executionWorkspaceId?: string | null;
  executionWorkspacePreference?: string | null;
  executionWorkspaceSettings?: unknown;
}) {
  return (
    input.executionWorkspaceId != null ||
    input.executionWorkspacePreference != null ||
    input.executionWorkspaceSettings != null
  );
}

function readStringFromRecord(record: unknown, key: string) {
  if (!record || typeof record !== "object") return null;
  const value = (record as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

async function findOpenRoutineExecutionLockOwnerForIssue(db: Db, companyId: string, issueId: string) {
  const target = await db
    .select({
      id: issues.id,
      originKind: issues.originKind,
      originId: issues.originId,
      originFingerprint: issues.originFingerprint,
    })
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
    .limit(1)
    .then((rows) => rows[0] ?? null);

  if (!target || target.originKind !== "routine_execution" || !target.originId) return null;

  return db
    .select({
      id: issues.id,
      identifier: issues.identifier,
      executionRunId: issues.executionRunId,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        eq(issues.originKind, "routine_execution"),
        eq(issues.originId, target.originId),
        eq(issues.originFingerprint, target.originFingerprint),
        inArray(issues.status, OPEN_ROUTINE_EXECUTION_ISSUE_STATUSES),
        isNull(issues.hiddenAt),
        isNotNull(issues.executionRunId),
        ne(issues.id, issueId),
      ),
    )
    .orderBy(desc(issues.updatedAt), desc(issues.createdAt))
    .limit(1)
    .then((rows) => rows[0] ?? null);
}

async function resolveResponsibleUserIdForIssueCreate(
  reader: DbReader,
  companyId: string,
  input: {
    explicitResponsibleUserId?: string | null;
    createdByUserId?: string | null;
    parentId?: string | null;
    originKind?: string | null;
    originRunId?: string | null;
    actorRunId?: string | null;
    actorResponsibleUserId?: string | null;
    trustExplicitResponsibleUserId?: boolean;
  },
) {
  const explicitResponsibleUserId = readStringFromRecord(input, "explicitResponsibleUserId");
  if (explicitResponsibleUserId && input.trustExplicitResponsibleUserId === true) return explicitResponsibleUserId;

  if (input.originKind === "routine_execution" && input.originRunId) {
    const routineRun = await reader
      .select({ responsibleUserId: routineRuns.responsibleUserId })
      .from(routineRuns)
      .where(and(eq(routineRuns.companyId, companyId), eq(routineRuns.id, input.originRunId)))
      .then((rows) => rows[0] ?? null);
    if (routineRun?.responsibleUserId) return routineRun.responsibleUserId;
  }

  const actorResponsibleUserId = readStringFromRecord(input, "actorResponsibleUserId");
  if (actorResponsibleUserId) return actorResponsibleUserId;

  if (input.actorRunId) {
    const actorRun = await reader
      .select({ responsibleUserId: heartbeatRuns.responsibleUserId })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, input.actorRunId)))
      .then((rows) => rows[0] ?? null);
    if (actorRun?.responsibleUserId) return actorRun.responsibleUserId;
  }

  if (input.parentId) {
    const parent = await reader
      .select({
        responsibleUserId: issues.responsibleUserId,
        createdByUserId: issues.createdByUserId,
      })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, input.parentId)))
      .then((rows) => rows[0] ?? null);
    if (parent?.responsibleUserId) return parent.responsibleUserId;
    if (parent?.createdByUserId) return parent.createdByUserId;
  }

  return input.createdByUserId ?? null;
}

/**
 * BLO-43103 — every inbox selects by assignee, not by status (see
 * `agent-inbox-lite.ts`), so an issue with both assignee columns null is
 * reachable by no routing path at any status: mutable by anyone, discoverable
 * by nobody, and invisible to the sweeps that would otherwise bounce it. 74
 * live `todo` rows were in that state on 2026-10-10 with zero wake paths
 * between them. An owner is therefore assigned at creation rather than left to
 * a sweep — a wrong default costs one PATCH to correct, which is one more
 * remedy than `null` has.
 *
 * The union return type carries the single-assignee invariant: a branch cannot
 * set both columns, so this cannot reproduce the `"Issue can only have one
 * assignee"` loop BLO-42855 hit one layer up. And no default here can assign
 * work to a third party, so none needs the `assertCanAssignTasks` gate the
 * routes apply to an explicit assignee: `createdByAgentId` is stamped by the
 * route from the authenticated actor, and both user fallbacks are attribution
 * already written to this row or configured on the company.
 *
 * `companyDefaultResponsibleUserId` is what makes the final throw safe to ship.
 * A census of the 40,972 live rows on 2026-10-10 found 2,919 whose create had
 * neither a creating agent nor a resolvable responsible user — 2,559
 * `plugin:paperclip-plugin-alertmanager` (0 of its 7,564 rows ever set
 * `createdByAgentId`) and 351 `github_dependabot_alert`. Throwing on those
 * would not produce an owned alert, it would refuse to record the alert at all,
 * which is worse than the ownerless row this exists to prevent. Resolved
 * lazily, so an ordinary create still costs zero extra queries.
 *
 * Origins whose writer fills the owner in later are left as created. The
 * alertmanager owner retrofit (BLO-40764) patches `{ assigneeAgentId }` alone
 * and skips its user leg once `assigneeUserId` is set, so a pre-filled default
 * user turned every agent retrofit into the `"Issue can only have one
 * assignee"` 422 and every user retrofit into a silent no-op. Those rows were
 * ownerless before this change and stay that way until their writer decides.
 */
async function resolveCreateIssueAssignee(
  input: {
    assigneeAgentId?: string | null;
    assigneeUserId?: string | null;
    createdByAgentId?: string | null;
    responsibleUserId?: string | null;
    originKind?: string | null;
  },
  companyDefaultResponsibleUserId: () => Promise<string | null>,
): Promise<{ assigneeAgentId: string } | { assigneeUserId: string } | Record<string, never>> {
  if (input.assigneeAgentId) return { assigneeAgentId: input.assigneeAgentId };
  if (input.assigneeUserId) return { assigneeUserId: input.assigneeUserId };
  if (input.originKind?.startsWith("plugin:") || input.originKind === "github_dependabot_alert") return {};
  if (input.createdByAgentId) return { assigneeAgentId: input.createdByAgentId };
  if (input.responsibleUserId) return { assigneeUserId: input.responsibleUserId };
  const companyDefault = await companyDefaultResponsibleUserId();
  if (companyDefault) return { assigneeUserId: companyDefault };
  throw unprocessable(
    "Issue requires an assignee: no explicit assignee, creating agent, responsible user, "
      + "or company default responsible user to default to",
  );
}

// BLO-27706: a reused execution workspace is shared by every issue bound to it, so
// an issue update must patch only the config keys that issue actually supplies.
// Emitting `null` for an absent key defeated mergeExecutionWorkspaceConfig's
// leave-unchanged semantics (it keys off `!== undefined`), so updating issue A
// silently wiped the runtime services issue B depends on. Absent now means "leave
// unchanged"; deliberate clearing goes through PATCH /execution-workspaces/:id,
// whose `config` body still honours an explicit null.
function buildReusedExecutionWorkspaceConfigPatchFromIssueSettings(
  settings: ReturnType<typeof parseIssueExecutionWorkspaceSettings>,
): Partial<ExecutionWorkspaceConfig> {
  const patch: Partial<ExecutionWorkspaceConfig> = {};
  if (settings?.environmentId !== undefined) {
    patch.environmentId = settings.environmentId;
  }
  if (settings?.workspaceStrategy?.provisionCommand !== undefined) {
    patch.provisionCommand = settings.workspaceStrategy.provisionCommand;
  }
  if (settings?.workspaceStrategy?.teardownCommand !== undefined) {
    patch.teardownCommand = settings.workspaceStrategy.teardownCommand;
  }
  if (settings?.workspaceRuntime !== undefined) {
    patch.workspaceRuntime = settings.workspaceRuntime;
  }
  return patch;
}

// Accepted-plan children are not realized yet, so carry only unresolved
// workspace intent and let the first child run render/persist its own branch.
function buildPreRealizationExecutionWorkspaceSettings(raw: unknown): Record<string, unknown> | null {
  const settings = parseIssueExecutionWorkspaceSettings(raw, { includeEnvironmentId: true });
  if (!settings) return null;
  const mode =
    settings.mode && settings.mode !== "inherit" && settings.mode !== "reuse_existing"
      ? settings.mode
      : null;
  const next: Record<string, unknown> = {};
  if (mode) next.mode = mode;
  if (settings.environmentId !== undefined) next.environmentId = settings.environmentId;
  if (settings.workspaceRuntime) next.workspaceRuntime = settings.workspaceRuntime;
  if (settings.workspaceStrategy) {
    next.workspaceStrategy = {
      type: settings.workspaceStrategy.type,
      ...(settings.workspaceStrategy.baseRef ? { baseRef: settings.workspaceStrategy.baseRef } : {}),
      ...(settings.workspaceStrategy.branchTemplate ? { branchTemplate: settings.workspaceStrategy.branchTemplate } : {}),
      ...(settings.workspaceStrategy.worktreeParentDir ? { worktreeParentDir: settings.workspaceStrategy.worktreeParentDir } : {}),
      ...(settings.workspaceStrategy.provisionCommand ? { provisionCommand: settings.workspaceStrategy.provisionCommand } : {}),
      ...(settings.workspaceStrategy.teardownCommand ? { teardownCommand: settings.workspaceStrategy.teardownCommand } : {}),
    };
  }
  return Object.keys(next).length > 0 ? next : null;
}

function toTimestampMs(value: Date | string | null | undefined) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  const timestamp = date.getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

type IssueCommentRunLogAttributionCandidate = {
  id: string;
  createdAt: Date | string;
  authorAgentId?: string | null;
  authorUserId?: string | null;
  createdByRunId?: string | null;
};

type IssueCommentRunLogAttributionRun = {
  runId: string;
  agentId: string;
  createdAt: Date | string;
  startedAt?: Date | string | null;
  finishedAt?: Date | string | null;
  // Best-effort run log text. May be empty when logs were not read for a tier
  // that does not need them (run-id / run-window-unique); only the
  // `run_log_comment_post` tier consults this.
  logContent: string;
};

type DerivedIssueCommentAttribution = {
  derivedAuthorAgentId: string;
  derivedCreatedByRunId: string;
  derivedAuthorSource: IssueCommentDerivedAuthorSource;
};

/**
 * Best-effort agent attribution for comments whose stored author is a non-human
 * sentinel (e.g. `local-board`). Callers MUST pre-filter `comments` to drop any
 * comment whose `authorUserId` maps to a genuine user profile so a real board /
 * user comment is never reattributed.
 *
 * Only LOSSLESS signals are used — a comment is reattributed solely when a run
 * provably authored it. Pure run-window timing overlap is intentionally NOT a
 * signal: because agents post through the `local-board` subprocess, an agent
 * comment and a genuine human board comment are indistinguishable rows, so any
 * timing-based guess mis-attributes human board comments that merely coincided
 * with an agent run (Option A).
 *
 * Tiers, in descending confidence (first match wins per comment):
 *  1. `run_id` — the comment's own `createdByRunId` resolves to an agent run
 *     (lossless: that run authored the comment).
 *  2. `run_log_comment_post` — an overlapping run log contains the explicit
 *     `comment id: {id}` post marker (lossless: the run recorded posting it).
 */
export function deriveIssueCommentRunLogAttribution(
  comments: readonly IssueCommentRunLogAttributionCandidate[],
  runs: readonly IssueCommentRunLogAttributionRun[],
) {
  const derivedByCommentId = new Map<string, DerivedIssueCommentAttribution>();
  const runById = new Map(runs.map((run) => [run.runId, run] as const));

  for (const comment of comments) {
    if (comment.authorAgentId || !comment.authorUserId) continue;

    // Tier 1: the comment carries the run that authored it. Lossless even when
    // the author was recorded as the `local-board` sentinel.
    if (comment.createdByRunId) {
      const ownRun = runById.get(comment.createdByRunId);
      if (ownRun?.agentId) {
        derivedByCommentId.set(comment.id, {
          derivedAuthorAgentId: ownRun.agentId,
          derivedCreatedByRunId: ownRun.runId,
          derivedAuthorSource: "run_id",
        });
        continue;
      }
    }

    const commentCreatedAtMs = toTimestampMs(comment.createdAt);
    if (commentCreatedAtMs === null) continue;

    const overlappingRuns: Array<{ run: IssueCommentRunLogAttributionRun; runEndMs: number }> = [];
    for (const run of runs) {
      const runStartMs = toTimestampMs(run.startedAt ?? run.createdAt);
      const runEndMs = toTimestampMs(run.finishedAt ?? run.createdAt);
      if (runStartMs === null || runEndMs === null) continue;
      if (
        commentCreatedAtMs < runStartMs
        || commentCreatedAtMs > runEndMs + ISSUE_COMMENT_RUN_LOG_DERIVATION_END_SLACK_MS
      ) {
        continue;
      }
      overlappingRuns.push({ run, runEndMs });
    }

    // Tier 2: an overlapping run log explicitly recorded posting this comment.
    let bestLogMatch: { runId: string; agentId: string; distanceMs: number } | null = null;
    for (const { run, runEndMs } of overlappingRuns) {
      if (!run.logContent.includes(`comment id: ${comment.id}`)) continue;
      const distanceMs = Math.abs(runEndMs - commentCreatedAtMs);
      if (!bestLogMatch || distanceMs < bestLogMatch.distanceMs) {
        bestLogMatch = { runId: run.runId, agentId: run.agentId, distanceMs };
      }
    }
    if (bestLogMatch) {
      derivedByCommentId.set(comment.id, {
        derivedAuthorAgentId: bestLogMatch.agentId,
        derivedCreatedByRunId: bestLogMatch.runId,
        derivedAuthorSource: "run_log_comment_post",
      });
      continue;
    }

    // No lossless signal — leave unresolved. A pure run-window timing overlap is
    // deliberately NOT enough to reattribute (it cannot tell an agent comment
    // from a human board comment that happened during the run).
  }

  return derivedByCommentId;
}

// Express's default `qs` parser binds repeated query keys to a `string[]`,
// so a request like `?status=todo&status=in_progress` arrives here as an
// array. Single-key + comma-separated forms remain valid too; normalize the
// supported shapes once so the service contract matches runtime reality.
export function parseStatusFilter(input: string | readonly string[] | undefined): string[] {
  if (input === undefined || input === null) return [];
  const entries = Array.isArray(input) ? input : typeof input === "string" ? [input] : [];
  return entries
    .flatMap((entry) => (typeof entry === "string" ? entry.split(",") : []))
    .map((status) => status.trim())
    .filter(Boolean);
}

export interface IssueFilters {
  attention?: "blocked";
  status?: string | readonly string[];
  /**
   * Filter by assignee agent ID.
   * - `string` (UUID): match issues assigned to that agent.
   * - `null`: match unassigned issues (IS NULL).
   * - The literal string `"null"` is also accepted as a sentinel for `null`
   *   so that query-string callers can pass `?assigneeAgentId=null` directly.
   *   The route layer normalises it before calling the service, but the service
   *   also normalises it for direct callers.
   */
  assigneeAgentId?: string | null;
  participantAgentId?: string;
  assigneeUserId?: string;
  touchedByUserId?: string;
  inboxArchivedByUserId?: string;
  unreadForUserId?: string;
  projectId?: string;
  workspaceId?: string;
  executionWorkspaceId?: string;
  parentId?: string;
  descendantOf?: string;
  labelId?: string;
  originKind?: string;
  originKindPrefix?: string;
  originId?: string;
  originFingerprint?: string;
  includeRoutineExecutions?: boolean;
  excludeRoutineExecutions?: boolean;
  includePluginOperations?: boolean;
  includeBlockedBy?: boolean;
  includeBlockedInboxAttention?: boolean;
  includeLiveDescendantSummary?: boolean;
  hasPlanDocument?: boolean;
  lowTrustBoundary?: LowTrustBoundary & { companyId: string };
  q?: string;
  limit?: number;
  offset?: number;
  /**
   * "updated" sorts by canonical last activity, which mutates constantly. Paginating
   * over it re-orders rows mid-sweep, so an exhaustive walk both duplicates and skips
   * rows. "id" sorts by the immutable primary key instead: rows never move, so a walk
   * is safe to paginate. Pair it with `afterId` for a keyset cursor.
   *
   * "pick" is the agent work-pick order (BLO-44922): priority band first, then OLDEST
   * first within the band. The default order is newest-activity first within a band,
   * so under inflow >= drain the oldest row's in-band rank grows without bound and it
   * is never reached. Created-at is also immutable, so offset paging stays stable.
   */
  sortField?: "updated" | "id" | "pick";
  sortDir?: "asc" | "desc";
  /** Keyset cursor: return only rows with `id > afterId`. Requires sortField "id". */
  afterId?: string;
}

/**
 * Filters accepted by the open-assignment census. Deliberately a small subset
 * of {@link IssueFilters}: the census is an authoritative company-wide
 * aggregate, so it takes only the knobs that change which issues are "open
 * work" and none of the pagination/sort knobs that would make it partial.
 */
export interface OpenAssignmentCensusFilters {
  /** Statuses treated as open. Defaults to {@link OPEN_ISSUE_STATUSES}. */
  status?: string | readonly string[];
  includeRoutineExecutions?: boolean;
  includePluginOperations?: boolean;
  lowTrustBoundary?: LowTrustBoundary & { companyId: string };
}

export interface OpenAssignmentCensusIssueIdentity {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  createdAt: string;
  updatedAt: string;
}

export interface OpenAssignmentCensusAgentRow {
  assigneeAgentId: string;
  openCount: number;
  highestPriority: string;
  highestPriorityIssue: OpenAssignmentCensusIssueIdentity;
  countsByStatus: Record<string, number>;
  countsByPriority: Record<string, number>;
}

export interface OpenAssignmentCensus {
  companyId: string;
  censusAt: string;
  /** Statuses the census counted, echoed so a consumer never has to guess. */
  openStatuses: string[];
  /**
   * `true` when the returned `agents` array is the entire per-agent grouping.
   * The only way this is `false` is the {@link OPEN_ASSIGNMENT_CENSUS_MAX_AGENT_GROUPS}
   * safety bound; there is no silent row cap.
   *
   * Gates the reconstruction invariant: `sum(agents[].openCount)` equals
   * `totals.openAssignedToAgents` only while this is `true`. When it is
   * `false` the sum is a strict lower bound — `totals` stays company-wide and
   * exact, but the tail of the grouping is absent.
   */
  complete: boolean;
  truncated: boolean;
  /**
   * The true number of agents with open work, counted before the group bound
   * is applied — so `agentGroupCount - agents.length` is exactly how many
   * groups truncation dropped.
   */
  agentGroupCount: number;
  /**
   * Company-wide and exact whatever `complete` says: these are counted over
   * the whole open population, not over the returned groups.
   */
  totals: {
    open: number;
    openAssignedToAgents: number;
    openAssignedToUsers: number;
    openUnassigned: number;
    agentsWithOpenWork: number;
  };
  agents: OpenAssignmentCensusAgentRow[];
}

type IssueRow = typeof issues.$inferSelect;type IssueLabelRow = typeof labels.$inferSelect;
type IssuePlanDecompositionRow = typeof issuePlanDecompositions.$inferSelect;
type IssueActiveRunRow = {
  id: string;
  status: string;
  agentId: string;
  invocationSource: string;
  triggerDetail: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  // BLO-19001: liveness signals, so a consumer can tell a run that is actually
  // holding this issue from one that has been silent long enough to be stale.
  lastOutputAt: Date | null;
  lastUsefulActionAt: Date | null;
  // PEN-3275: WHETHER the holder can act, not merely whether one exists.
  //
  // Every liveness surface we have answers "is a run attending this row?" and
  // none answers "can that run perform this row's remedy?". A write-contained
  // run reads as fully attended — `activeRun` populates, the wake is delivered
  // and serviced — while the writes the row needs are refused by the guards in
  // `routes/approvals.ts` and `routes/issues.ts`. Measured on PEN-3248 and
  // PEN-3328: an audit sweeping for unattended rows scores those rows as fine,
  // and the opposite reading ("nothing is chasing this") is equally available.
  // Both are wrong, and nothing on the row distinguished them.
  //
  // `null` means UNCONSTRAINED, never "unknown" — the same contract
  // `readRecoveryRunWriteClass` documents. Explicitly null, never absent: an
  // absent key reads as "no containment" to a consumer doing a truthiness test,
  // which is the expensive direction and the exact defect BLO-34421 closed on
  // the inbox-lite attendance scalars.
  writeContainment: RecoveryRunWriteClass | null;
};
type IssueScheduledRetryRow = {
  runId: string;
  status: "scheduled_retry" | "queued" | "running" | "cancelled";
  agentId: string;
  agentName: string | null;
  retryOfRunId: string | null;
  scheduledRetryAt: Date | null;
  scheduledRetryAttempt: number;
  scheduledRetryReason: string | null;
  retryExhaustedReason?: string | null;
  error?: string | null;
  errorCode?: string | null;
};
type IssueLabelAttachments = {
  labels: IssueLabelRow[];
  labelIds: string[];
  watchdog?: IssueWatchdogSummary | null;
};
type IssueWithLabels = IssueRow & IssueLabelAttachments;
/**
 * BLO-28843: the third liveness path, flattened onto every list row.
 *
 * An issue is *attended* by exactly one of three paths: a live run, an armed
 * monitor, or a scheduled retry. The list projection already carried the first
 * two (`activeRun`, six `monitor*` columns) and omitted the third entirely, so
 * an auditor filtering list rows for retry state read `undefined` on every row
 * and computed zero retry-attended issues — a plausible number, not an error.
 * Nothing signalled that the field had never been projected, and the bias only
 * ever runs one way: a run parked on a concrete `scheduledRetryAt` was
 * indistinguishable from an abandoned row.
 *
 * These keys are therefore **always present** on a list row, explicitly `null`
 * when there is no scheduled retry. An absent key is what made the failure
 * silent; a present `null` is honest. Flat scalars (not a nested object) to
 * match the existing `monitor*` convention, so no consumer has to special-case
 * a nullable sub-object.
 */
type IssueScheduledRetryProjection = {
  scheduledRetryAt: Date | null;
  scheduledRetryReason: string | null;
  scheduledRetryAttempt: number | null;
  // BLO-29965: WHICH run is parked on this retry. The single-issue read
  // (`getCurrentScheduledRetryForIssue`) has always returned `runId`; the list
  // projection dropped it, so a list consumer could see that *a* retry was
  // armed but not whether it was its own. Self-selection has to tell those
  // apart: deferring to your own parked retry strands the row.
  scheduledRetryRunId: string | null;
  // BLO-29965 review round 3. WHICH AGENT owns that retry. `scheduledRetryRunId`
  // alone only answers "is this my run?", and a reassigned issue keeps the
  // previous assignee's retry row alive, so the new assignee read "not my run"
  // as "a sibling holds it" and hid its own work. Sibling means same agent.
  scheduledRetryAgentId: string | null;
  // BLO-29965 review round 4. EVERY run parked on this issue, in the same
  // tie-break order. The fields above describe one row, the earliest-due, which
  // is what list/detail parity needs; the self-selection guard needs more. A
  // reassigned issue keeps the previous assignee's retry alive, and a stale row
  // is older, so it wins earliest-due by construction and would hide a live
  // sibling retry due later.
  scheduledRetryParkedRuns: ReadonlyArray<IssueParkedScheduledRetry>;
};
type IssueParkedScheduledRetry = {
  runId: string;
  agentId: string;
  scheduledRetryAt: Date | null;
  scheduledRetryReason: string | null;
};
const EMPTY_SCHEDULED_RETRY_PROJECTION: IssueScheduledRetryProjection = {
  scheduledRetryAt: null,
  scheduledRetryReason: null,
  scheduledRetryAttempt: null,
  scheduledRetryRunId: null,
  scheduledRetryAgentId: null,
  scheduledRetryParkedRuns: [],
};
/**
 * PEN-5295: the productivity-review opt-out, flattened onto every list row.
 *
 * `issueListSelect` computes this in SQL, so it is NOT on `IssueRow` — that is
 * `typeof issues.$inferSelect`, the *table* type, which by construction cannot carry a
 * projected column. Without this declaration the key exists at runtime and is invisible
 * to every TypeScript consumer of a list row, which is the half of the absent-key defect
 * that `tsc` is supposed to catch.
 *
 * Present on every list row, explicitly `false` when the row carries no opt-out — the
 * same key-presence rule `IssueScheduledRetryProjection` above states, for the same
 * reason: absent-vs-false is the defect, and here it fails toward *alarming* (a ratified
 * stand-down reads as an abandoned row). Non-optional precisely so a consumer cannot
 * silently read `undefined` where the projection guarantees a boolean.
 */
type IssueProductivityReviewProjection = {
  productivityReviewDisabled: boolean;
};
/**
 * PEN-5481: the monitor's lifecycle state, flattened onto every list row.
 *
 * Declared here for the same reason as the projection above: `issueListSelect` computes
 * it in SQL, so it is not on `IssueRow` (the table type), and without this declaration the
 * key exists at runtime and is invisible to every TypeScript consumer of a list row.
 *
 * NULLABLE, unlike its sibling — and the null is meaningful rather than a defaulting
 * oversight. "No monitor has ever been armed on this row" is a real, common state with no
 * honest member of the status union to stand for it, so inventing one would be the forged
 * null `issueListSelect` warns about. A consumer must branch on null explicitly.
 */
type IssueMonitorStatusProjection = {
  monitorStatus: IssueExecutionMonitorStateStatus | null;
};
/**
 * PEN-5935: the TypeScript half of the `monitorStatus` projection, for the surfaces that
 * cannot use the SQL half.
 *
 * `issueListSelect` derives the field in SQL. The single-issue reads below
 * (`getIssueByUuid` / `getIssueByIdentifier`) run a bare `select()` over the table, and
 * `monitorStatus` is not a column — so the key was simply ABSENT from the whole
 * `GET /api/issues/:id` surface while populated on every list row, for the same rows.
 * Absent is not null, but `jq` / `.get()` / optional chaining all render it as null, and
 * the published contract defines `monitorStatus: null` as "no monitor was ever armed on
 * this row". So the natural read of a GET reported a row with a FIRED monitor, actively
 * held by `tickExpiredIssueMonitors`, as never monitored — the fail-open direction for
 * every attendance sweep, and the exact shape of the nested `scheduledRetry` arm this
 * surface already warns about at length.
 *
 * ## Agreement with the SQL arm is the point, so this mirrors `->>`, not the parsed type
 *
 * `executionState -> 'monitor' ->> 'status'` yields SQL NULL when the state is absent,
 * when `monitor` is missing, when it is a JSON `null`, when it is a scalar or an array,
 * and when `status` itself is absent. Each of those returns null here, so the two
 * surfaces answer identically on every shape the writers can produce. The one boundary
 * where they could still differ is a `status` stored as a non-string JSON scalar, which
 * `->>` renders as text (`5` → `"5"`) and this returns as null; no write path can produce
 * it, since the three builders in `issue-execution-policy.ts` are the only writers of
 * `executionState.monitor` and they write the union.
 *
 * A `status` that IS a string is returned verbatim and deliberately NOT narrowed against
 * the union: narrowing would make a future member this build does not know about read
 * null on GET and non-null on the list, which is the divergence this closes, reopened one
 * value at a time.
 */
export function issueMonitorStatusFromExecutionState(
  executionState: unknown,
): IssueExecutionMonitorStateStatus | null {
  if (!executionState || typeof executionState !== "object" || Array.isArray(executionState)) {
    return null;
  }
  const monitor = (executionState as { monitor?: unknown }).monitor;
  if (!monitor || typeof monitor !== "object" || Array.isArray(monitor)) {
    return null;
  }
  const status = (monitor as { status?: unknown }).status;
  return typeof status === "string" ? (status as IssueExecutionMonitorStateStatus) : null;
}

/**
 * PEN-5935: attach `monitorStatus` to a single-issue read.
 *
 * Applied at every exit of the single-issue getters rather than in the route, so the UUID
 * path, the identifier path and the legacy-identifier path cannot drift apart, and so every
 * consumer of `issuesSvc.getById` sees the same key the list rows carry rather than only
 * the one route that remembered to compose it. Unconditional: the key is present on every
 * row, holding null where no monitor was ever armed, because a key a caller has to test for
 * is the defect this closes.
 */
function withMonitorStatus<T extends IssueRow>(row: T): T & IssueMonitorStatusProjection {
  return { ...row, monitorStatus: issueMonitorStatusFromExecutionState(row.executionState) };
}

/**
 * PEN-6129: the deliberate park, read back under the SAME NAME the writer used.
 *
 * The park had two vocabularies and they did not overlap. `PATCH /api/issues/:id` accepts
 * `parkedDisposition: {reason, until}` and REFUSES all four flat keys
 * (`misplacedIssueParkedInputShape`); both read surfaces carried only the flat `parked_*`
 * columns and never `parkedDisposition`. So the obvious post-write check — PATCH the
 * nested key, GET, read it back — was not a weak predicate but a CONSTANT: the key was
 * absent on a parked row and an unparked row alike, `jq` / `.get()` / optional chaining
 * render absent as `null`, and the standing defence against this whole class ("gate on key
 * presence, not on value") could not reach it, because `has("parkedDisposition")` was
 * false for both states. Measured 2026-11-08: a reader took `parkedDisposition: null` on a
 * parked row to mean the park was gone, and began building a second claim — an invented
 * sweep that had supposedly dropped it — on top of the false reading.
 *
 * ⚠️ NON-NULL MEANS "A PARK IS RECORDED ON THIS ROW", NOT "THE PARK IS ACTIVE". This
 * mirrors the columns exactly, and the columns OUTLIVE the park: expiry deliberately does
 * not clear them (`services/issue-park-expiry.ts`), which is what lets the release edge
 * reason about the window between the deadline and the next re-park. Suppression keys on
 * `parkedUntil` being in the FUTURE — `isDeliberateParkActive` — and so must any consumer
 * of this field. Mirroring is the deliberate choice: making this null on a lapsed park
 * would have the two names disagree about the same row, which is the defect this closes,
 * reopened one state at a time.
 */
export type IssueParkedDispositionRead = {
  reason: string | null;
  until: Date;
};
type IssueParkedDispositionProjection = {
  parkedDisposition: IssueParkedDispositionRead | null;
};

/**
 * Keyed on `parkedUntil` ALONE, so this agrees with `isDeliberateParkActive` and with the
 * liveness classifier about which rows carry a park at all — a projection that disagreed
 * with the suppression predicate about the existence of the park would be a third
 * vocabulary, not a fix for the second.
 *
 * `reason` is nullable here even though the write schema requires it. The two columns are
 * independently nullable at the DB level, and a projection that threw, or that reported
 * "not parked", on a half-written row would hide exactly the inconsistency a reader needs
 * to see. `until` is the `Date` the row already carries, not a re-formatted string, so
 * this key and the flat `parkedUntil` serialize to the identical instant through the same
 * `JSON.stringify` — two names for one value, which is the whole point.
 */
export function issueParkedDispositionFromRow(
  row: { parkedUntil?: Date | null; parkedReason?: string | null },
): IssueParkedDispositionRead | null {
  if (!row.parkedUntil) return null;
  return { reason: row.parkedReason ?? null, until: row.parkedUntil };
}

/**
 * PEN-6129: attach `parkedDisposition` to a single-issue read.
 *
 * Applied at every exit of the single-issue getters, for the reason `withMonitorStatus`
 * above is: the UUID path, the identifier path and the legacy-identifier path each have
 * their own `return`, so a fix applied in the route — or on one branch — drifts. The list
 * arm lives in `withActiveRuns`; both call `issueParkedDispositionFromRow`, so the two
 * surfaces agree by construction rather than by review, and
 * `issue-parked-disposition.test.ts` drives both off one set of stored rows.
 *
 * Unconditional: the key is present on every row, holding null where no park is recorded,
 * because a key the caller has to test for is the defect this closes.
 */
function withParkedDisposition<T extends IssueRow>(row: T): T & IssueParkedDispositionProjection {
  return { ...row, parkedDisposition: issueParkedDispositionFromRow(row) };
}
/**
 * A row as `issueListSelect` actually returns it: every table column, plus the columns that
 * projection computes in SQL. `dbOrTx` is untyped, so the select's shape cannot be inferred
 * at the call sites and has to be stated — state it as this, never as the bare `IssueRow`,
 * which silently drops the computed keys and is what hid PEN-5295's projection from `tsc`.
 */
type IssueListSelectRow = IssueRow & IssueProductivityReviewProjection & IssueMonitorStatusProjection;
type IssueWithLabelsAndRun = IssueWithLabels
  & { activeRun: IssueActiveRunRow | null }
  & IssueScheduledRetryProjection
  & IssueProductivityReviewProjection
  & IssueMonitorStatusProjection
  & IssueParkedDispositionProjection;
type IssueUserCommentStats = {
  issueId: string;
  myLastCommentAt: Date | null;
  lastExternalCommentAt: Date | null;
};
type IssueReadStat = {
  issueId: string;
  myLastReadAt: Date | null;
};
type IssueLastActivityStat = {
  issueId: string;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

function serializeAcceptedPlanDecomposition(
  decomposition: IssuePlanDecompositionRow,
): AcceptedPlanDecomposition {
  return {
    id: decomposition.id,
    companyId: decomposition.companyId,
    sourceIssueId: decomposition.sourceIssueId,
    acceptedPlanRevisionId: decomposition.acceptedPlanRevisionId,
    acceptedInteractionId: decomposition.acceptedInteractionId,
    status: decomposition.status as AcceptedPlanDecomposition["status"],
    requestFingerprint: decomposition.requestFingerprint,
    // Intentionally omit requestedChildren here; the API only needs stable counts
    // and child ids, while the durable table keeps the full child draft payload.
    requestedChildCount: decomposition.requestedChildCount,
    childIssueIds: normalizeIssuePlanDecompositionChildIds(decomposition.childIssueIds),
    ownerAgentId: decomposition.ownerAgentId,
    ownerUserId: decomposition.ownerUserId,
    ownerRunId: decomposition.ownerRunId,
    completedAt: decomposition.completedAt,
    createdAt: decomposition.createdAt,
    updatedAt: decomposition.updatedAt,
  };
}
type IssueUserContextInput = {
  createdByUserId: string | null;
  assigneeUserId: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
};
type ProjectGoalReader = Pick<Db, "select">;
type DbReader = Pick<Db, "select">;

/**
 * Serialize mutations to the issue parent/blocker graph for one company.
 *
 * Graph writers must take this advisory lock before locking any issue rows so
 * parent, blocker, and combined updates share one lock order. Recovery uses
 * the same boundary while it derives a blocker set that it will immediately
 * persist.
 */
export async function lockIssueParentMutationCompany(
  companyId: string,
  dbOrTx: Pick<Db, "execute">,
): Promise<void> {
  await dbOrTx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:issue-parent:${companyId}`}, 0))`,
  );
}
type IssueCreateInput = Omit<typeof issues.$inferInsert, "companyId"> & {
  labelIds?: string[];
  blockedByIssueIds?: string[];
  inheritExecutionWorkspaceFromIssueId?: string | null;
  /** The source above came from the caller's run, not from the caller. */
  runDerivedWorkspaceInheritance?: boolean;
  /**
   * Mirror-create signal from Linear-side imports (webhook, manual import,
   * bulk-import). Plumbs to allocateIdentifier so the linear-provider path
   * skips IssueCreate and uses this identifier verbatim, and ensures a
   * linear_issue_links row is written for paperclip-provider companies
   * too. Suppresses the compensating Linear-delete on tx rollback — the
   * Linear issue pre-existed.
   */
  linkedLinearIssue?: { id: string; identifier: string };
  skipExecutionWorkspaceInheritance?: boolean;
  watchdog?: { agentId: string; instructions?: string | null } | null;
  watchdogActorRunId?: string | null;
  actorRunId?: string | null;
  actorResponsibleUserId?: string | null;
  trustExplicitResponsibleUserId?: boolean;
  idempotencyKey?: string | null;
  allowDuplicate?: boolean;
  prReviewTarget?: { repoFullName: string; prNumber: number } | null;
  onDeduplicated?: (reason: "idempotency_key" | "recent_open_title" | "pr_review_target" | "pr_review_target_stale") => void;
  beforeSideEffects?: (tx: DbTransaction) => Promise<void> | void;
  /**
   * Fencing generation the caller must still hold for this create to run. Set
   * only by the plugin RPC host, which resolves the namespace from the
   * authenticated plugin. Checked under a share lock as the transaction's first
   * statement, so a displaced caller is rejected before it takes the aggregate
   * advisory lock or mints a provider-side issue. See `plugin-fencing.ts`.
   */
  fencingPrecondition?: ResolvedPluginFencingPrecondition | null;
};
type IssueChildCreateInput = IssueCreateInput & {
  acceptanceCriteria?: string[];
  blockParentUntilDone?: boolean;
  executionWorkspaceInheritanceMode?: "linkage" | "strategy_only";
  actorAgentId?: string | null;
  actorUserId?: string | null;
};
type AcceptedPlanDecompositionInput = {
  acceptedPlanRevisionId: string;
  children: IssueChildCreateInput[];
  actorAgentId?: string | null;
  actorUserId?: string | null;
  actorRunId?: string | null;
};
type AcceptedPlanDocumentInteraction = {
  id: string;
};
type IssueRelationSummaryMap = {
  blockedBy: IssueRelationIssueSummary[];
  blocks: IssueRelationIssueSummary[];
};
type IssueBlockerDiagnosticsIssueRow = {
  id: string;
  companyId: string;
  projectId: string | null;
  parentId: string | null;
  identifier: string | null;
  title: string;
  status: typeof ALL_ISSUE_STATUSES[number];
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};
type IssueWakeDiagnosticsWakeRequestRow = {
  agentId: string;
  source: string;
  reason: string | null;
  status: string;
  coalescedCount: number;
  runId: string | null;
  requestedAt: Date;
  claimedAt: Date | null;
  finishedAt: Date | null;
  error: string | null;
};
type IssueWakeDiagnosticsActivityRow = {
  action: string;
  entityType: string;
  entityId: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
};
type IssueSubtreeDiagnosticsIssueRow = IssueBlockerDiagnosticsIssueRow & {
  depth: number;
  createdAt: Date;
  updatedAt: Date;
};
type IssueSubtreeDiagnosticsBlockerRow = IssueBlockerDiagnosticsIssueRow & {
  blockedIssueId: string;
  relationCreatedAt: Date;
};
type IssueSubtreeDiagnosticsWakeRequestRow = IssueWakeDiagnosticsWakeRequestRow & {
  issueId: string;
};
type IssueSubtreeDiagnosticsActivityRow = IssueWakeDiagnosticsActivityRow & {
  issueId: string;
};
type IssueSubtreeDiagnosticsBlockerResultRow = IssueSubtreeDiagnosticsBlockerRow & {
  rowNumber: number | string;
};
type IssueSubtreeDiagnosticsWakeRequestResultRow = IssueSubtreeDiagnosticsWakeRequestRow & {
  rowNumber: number | string;
};
type IssueSubtreeDiagnosticsActivityResultRow = IssueSubtreeDiagnosticsActivityRow & {
  rowNumber: number | string;
};
export type IssueDependencyReadiness = {
  issueId: string;
  blockerIssueIds: string[];
  unresolvedBlockerIssueIds: string[];
  unresolvedBlockerCount: number;
  /** Blockers whose status is `done` but whose execution workspace has not yet finalized. */
  pendingFinalizeBlockerIssueIds: string[];
  allBlockersDone: boolean;
  isDependencyReady: boolean;
};
export type BlockedIssueAutoResumeSuppressionReason =
  | "pending_interaction"
  | "pending_approval"
  | "latest_agent_comment_awaiting_user"
  | "executive_hold"
  | "workspace_preflight_blocked"
  | "active_recovery_action"
  | "monitor_gate"
  | "convergence_stalled"
  /** A `doc/execution-semantics.md` two-line external-wait declaration (BLO-30445). */
  | "external_wait";
export type BlockedIssueAutoResumeSuppression = {
  issueId: string;
  reason: BlockedIssueAutoResumeSuppressionReason;
};
export type BlockedIssueAutoResumeTriggerPath =
  | "blocker_done"
  | "resolved_blocker_sweep"
  | "stranded_blocked_reconciler"
  | "eager_status_recompute";
export type ChildIssueCompletionSummary = {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  updatedAt: Date;
  summary: string | null;
};

function sameRunLock(checkoutRunId: string | null, actorRunId: string | null) {
  if (actorRunId) return checkoutRunId === actorRunId;
  return checkoutRunId == null;
}

function normalizeAgentNameKey(value: string | null | undefined) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}
export { TERMINAL_HEARTBEAT_RUN_STATUSES } from "./issue-execution-lock.js";
const STALE_ISSUE_CONTEXT_RUN_STATUSES = ISSUE_EXECUTION_LOCK_REAPABLE_NEVER_STARTED_RUN_STATUSES;
// Same statuses, as a lookup set: these are the non-terminal statuses a run can
// hold before it has ever executed.
const NEVER_STARTED_HEARTBEAT_RUN_STATUSES = new Set<string>(STALE_ISSUE_CONTEXT_RUN_STATUSES);

// BLO-20321: a run that exists but has never executed holds no real claim on an
// issue. `queued` and `scheduled_retry` are non-terminal, so a terminal-only
// staleness test read them as a live owner and answered the assignee's own write
// with 409 "Issue run ownership conflict". That made WIP monotonic: checkout adds
// WIP without a lock, while parking or closing needs the lock — and the lock was
// held by the very queue backlog being drained.
//
// Reaping is gated on `startedAt == null` as well as status, so a run that has
// actually begun is never reaped here even if its status column is momentarily
// out of step. The race protection the guard exists for is preserved: a genuinely
// `running` owner still conflicts.
//
// This is the single source of truth for "is this lock owner reapable". There are
// Transactional ownership paths read the run rows themselves and defer to this
// predicate; they must not drift, because adoptStaleCheckoutRun runs FIRST and a
// non-stale verdict there throws the 409 before another recovery path is reached.
function isReapableHeartbeatRunRow(
  run: { status: string; startedAt: Date | null } | null | undefined,
): boolean {
  if (!run) return true;
  if (TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status)) return true;
  return NEVER_STARTED_HEARTBEAT_RUN_STATUSES.has(run.status) && run.startedAt == null;
}
const ISSUE_LIST_DESCRIPTION_MAX_CHARS = 1200;
// PEN-4450: one code point past the cap, so a list row can be told apart from a
// description that merely happens to be exactly `MAX` long. The probe is what makes
// `descriptionTruncated` answerable without `length(description)`, which cannot be
// served from a TOAST slice — it detoasts the whole column and reintroduces the
// ~14% pg-CPU regression the cap exists to prevent (see `issueListSelect`).
const ISSUE_LIST_DESCRIPTION_PROBE_CHARS = ISSUE_LIST_DESCRIPTION_MAX_CHARS + 1;

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function clampIssueListLimit(limit: number): number {
  return Math.min(ISSUE_LIST_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

function truncateByCodePoint(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return Array.from(value).slice(0, maxChars).join("");
}

function exceedsCodePointLimit(value: string, maxChars: number): boolean {
  // `value.length` counts UTF-16 units and a surrogate pair counts twice, so it is an
  // upper bound on the code-point count and never an under-count. That makes the cheap
  // test sound in one direction only: `length <= max` proves `codePoints <= max`, while
  // `length > max` proves nothing and has to be counted properly.
  if (value.length <= maxChars) return false;
  let count = 0;
  for (const _ of value) {
    count += 1;
    if (count > maxChars) return true;
  }
  return false;
}

/**
 * PEN-4450: the one place that turns the `issueListSelect` description probe into the
 * two fields a list row publishes.
 *
 * The cap was silent: a caller holding 1200 characters could not tell a complete
 * description from the first 8% of a 15,908-character one, and in this corpus the
 * discarded tail is structurally where acceptance criteria live (24 of 26 sampled rows
 * had their whole `Done when` checklist past the boundary). A marker in the text is not
 * enough — PEN-4258 established that a marker is indistinguishable from stored text on a
 * single read — so the signal is an out-of-band boolean.
 *
 * `truncated` counts CODE POINTS, not UTF-16 units. `raw.length > MAX` is wrong in the
 * silent direction for astral characters: a row whose first `MAX` code points contain one
 * emoji arrives with `.length === MAX + 1` and would be reported truncated when it is
 * whole. PG `substring(text, 1, n)` counts code points, so the probe and this check agree.
 */
function projectIssueListDescription(value: string | null | undefined): {
  description: string | null;
  descriptionTruncated: boolean;
} {
  if (value == null) return { description: null, descriptionTruncated: false };
  const truncated = exceedsCodePointLimit(value, ISSUE_LIST_DESCRIPTION_MAX_CHARS);
  return {
    description: truncateByCodePoint(value, ISSUE_LIST_DESCRIPTION_MAX_CHARS),
    descriptionTruncated: truncated,
  };
}

function chunkList<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

function truncateInlineSummary(value: string | null | undefined, maxChars = CHILD_COMPLETION_SUMMARY_BODY_MAX_CHARS) {
  const normalized = value?.trim();
  if (!normalized) return null;
  return normalized.length > maxChars ? `${normalized.slice(0, Math.max(0, maxChars - 15)).trimEnd()} [truncated]` : normalized;
}

function appendAcceptanceCriteriaToDescription(description: string | null | undefined, acceptanceCriteria: string[] | undefined) {
  const criteria = (acceptanceCriteria ?? []).map((item) => item.trim()).filter(Boolean);
  if (criteria.length === 0) return description ?? null;
  const base = description?.trim() ?? "";
  const criteriaMarkdown = ["## Acceptance Criteria", "", ...criteria.map((item) => `- ${item}`)].join("\n");
  return base ? `${base}\n\n${criteriaMarkdown}` : criteriaMarkdown;
}

function normalizeAcceptedPlanDecompositionFingerprintValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (
    value == null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => normalizeAcceptedPlanDecompositionFingerprintValue(item));
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, normalizeAcceptedPlanDecompositionFingerprintValue(record[key])]),
    );
  }
  return String(value);
}

const ACCEPTED_PLAN_DECOMPOSITION_FINGERPRINT_CHILD_METADATA_KEYS = new Set([
  "id",
  "companyId",
  "parentId",
  "identifier",
  "checkoutRunId",
  "executionRunId",
  "executionLockedAt",
  "startedAt",
  "completedAt",
  "cancelledAt",
  "hiddenAt",
  "createdAt",
  "updatedAt",
  "createdByAgentId",
  "createdByUserId",
  "updatedByAgentId",
  "updatedByUserId",
  "actorAgentId",
  "actorUserId",
  "executionWorkspaceInheritanceMode",
  "skipExecutionWorkspaceInheritance",
]);

function normalizeAcceptedPlanDecompositionFingerprintChild(child: IssueChildCreateInput) {
  return Object.fromEntries(
    Object.entries(child).filter(([key]) => !ACCEPTED_PLAN_DECOMPOSITION_FINGERPRINT_CHILD_METADATA_KEYS.has(key)),
  );
}

function createAcceptedPlanDecompositionRequestFingerprint(input: {
  acceptedPlanRevisionId: string;
  children: IssueChildCreateInput[];
}) {
  const canonical = JSON.stringify(normalizeAcceptedPlanDecompositionFingerprintValue({
    acceptedPlanRevisionId: input.acceptedPlanRevisionId,
    children: input.children.map(normalizeAcceptedPlanDecompositionFingerprintChild),
  }));
  return createHash("sha256").update(canonical).digest("hex");
}

function normalizeIssuePlanDecompositionChildIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export function readAcceptedPlanConfirmationTarget(payload: unknown): {
  revisionId: string;
  key: string;
  issueId: string;
} | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const target = (payload as Record<string, unknown>).target;
  if (!target || typeof target !== "object" || Array.isArray(target)) return null;
  const record = target as Record<string, unknown>;
  if (record.type !== "issue_document") return null;
  const revisionId = readStringFromRecord(record, "revisionId");
  const key = readStringFromRecord(record, "key");
  const issueId = readStringFromRecord(record, "issueId");
  if (!revisionId || !key || !issueId) return null;
  return { revisionId, key, issueId };
}

async function resolveAcceptedPlanClaimOwner(input: {
  dbOrTx: Pick<Db, "select">;
  claim: Pick<typeof issuePlanDecompositions.$inferSelect, "ownerAgentId" | "ownerUserId" | "ownerRunId">;
  actorAgentId?: string | null;
  actorUserId?: string | null;
  actorRunId?: string | null;
}) {
  const nextOwner = {
    ownerAgentId: input.actorAgentId ?? null,
    ownerUserId: input.actorUserId ?? null,
    ownerRunId: input.actorRunId ?? null,
  };
  if (
    input.claim.ownerAgentId === nextOwner.ownerAgentId
    && input.claim.ownerUserId === nextOwner.ownerUserId
    && input.claim.ownerRunId === nextOwner.ownerRunId
  ) {
    return nextOwner;
  }

  if (!input.claim.ownerRunId) {
    return nextOwner;
  }

  const existingOwnerRun = await input.dbOrTx
    .select({ status: heartbeatRuns.status })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, input.claim.ownerRunId))
    .then((rows) => rows[0] ?? null);
  if (existingOwnerRun && !TERMINAL_HEARTBEAT_RUN_STATUSES.has(existingOwnerRun.status)) {
    return {
      ownerAgentId: input.claim.ownerAgentId,
      ownerUserId: input.claim.ownerUserId,
      ownerRunId: input.claim.ownerRunId,
    };
  }

  return nextOwner;
}

async function findAcceptedPlanDocumentInteraction(
  dbOrTx: Pick<Db, "select">,
  input: {
    companyId: string;
    sourceIssueId: string;
    acceptedPlanRevisionId: string;
  },
): Promise<AcceptedPlanDocumentInteraction | null> {
  const rows = await dbOrTx
    .select({
      id: issueThreadInteractions.id,
      payload: issueThreadInteractions.payload,
    })
    .from(issueThreadInteractions)
    .where(and(
      eq(issueThreadInteractions.companyId, input.companyId),
      eq(issueThreadInteractions.issueId, input.sourceIssueId),
      eq(issueThreadInteractions.kind, "request_confirmation"),
      eq(issueThreadInteractions.status, "accepted"),
    ))
    .orderBy(desc(issueThreadInteractions.resolvedAt), desc(issueThreadInteractions.createdAt));

  for (const row of rows) {
    const target = readAcceptedPlanConfirmationTarget(row.payload);
    if (
      target?.issueId === input.sourceIssueId &&
      target.key === "plan" &&
      target.revisionId === input.acceptedPlanRevisionId
    ) {
      return { id: row.id };
    }
  }
  return null;
}

function createIssueDependencyReadiness(issueId: string): IssueDependencyReadiness {
  return {
    issueId,
    blockerIssueIds: [],
    unresolvedBlockerIssueIds: [],
    unresolvedBlockerCount: 0,
    pendingFinalizeBlockerIssueIds: [],
    allBlockersDone: true,
    isDependencyReady: true,
  };
}

/**
 * Returns the set of execution-workspace ids whose most recent workspace operation
 * is NOT a successful `workspace_finalize`. These workspaces have either an in-flight
 * run, a failed finalize, or never reached the finalize barrier — dependents that
 * read this workspace must wait until finalize succeeds.
 *
 * Workspaces with no recorded operations are considered finalized (nothing has
 * touched them since they were realized).
 */
export async function listUnfinalizedExecutionWorkspaceIds(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  executionWorkspaceIds: string[],
): Promise<Set<string>> {
  const unfinalized = new Set<string>();
  if (executionWorkspaceIds.length === 0) return unfinalized;

  // Pull every workspace op for the candidate workspaces and pick the latest per
  // workspace in memory. Per-workspace LATERAL queries would be tighter, but the
  // candidate set is tiny in practice (one workspace per blocker per readiness call).
  const rows = await dbOrTx
    .select({
      executionWorkspaceId: workspaceOperations.executionWorkspaceId,
      phase: workspaceOperations.phase,
      status: workspaceOperations.status,
      startedAt: workspaceOperations.startedAt,
    })
    .from(workspaceOperations)
    .where(
      and(
        eq(workspaceOperations.companyId, companyId),
        inArray(workspaceOperations.executionWorkspaceId, executionWorkspaceIds),
      ),
    );

  const latestByWorkspace = new Map<string, { phase: string; status: string; startedAt: Date }>();
  for (const row of rows) {
    if (!row.executionWorkspaceId) continue;
    const current = latestByWorkspace.get(row.executionWorkspaceId);
    if (!current || row.startedAt > current.startedAt) {
      latestByWorkspace.set(row.executionWorkspaceId, {
        phase: row.phase,
        status: row.status,
        startedAt: row.startedAt,
      });
    }
  }

  for (const workspaceId of executionWorkspaceIds) {
    const latest = latestByWorkspace.get(workspaceId);
    if (!latest) continue; // no ops recorded → treat as finalized
    if (latest.phase === "workspace_finalize" && latest.status === "succeeded") continue;
    unfinalized.add(workspaceId);
  }

  return unfinalized;
}

async function listPendingFinalizeBlockerIssueIds(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  blockerWorkspacePairs: Array<{ blockerIssueId: string; executionWorkspaceId: string }>,
): Promise<Set<string>> {
  const pending = new Set<string>();
  const blockerIssueIds = [...new Set(blockerWorkspacePairs.map((pair) => pair.blockerIssueId))];
  const executionWorkspaceIds = [...new Set(blockerWorkspacePairs.map((pair) => pair.executionWorkspaceId))];
  if (blockerIssueIds.length === 0 || executionWorkspaceIds.length === 0) return pending;
  const blockerWorkspaceKeys = new Set(
    blockerWorkspacePairs.map((pair) => `${pair.blockerIssueId}:${pair.executionWorkspaceId}`),
  );

  const rows = await dbOrTx
    .select({
      issueId: workspaceOperations.issueId,
      executionWorkspaceId: workspaceOperations.executionWorkspaceId,
      heartbeatRunId: workspaceOperations.heartbeatRunId,
      phase: workspaceOperations.phase,
      status: workspaceOperations.status,
      startedAt: workspaceOperations.startedAt,
    })
    .from(workspaceOperations)
    .where(
      and(
        eq(workspaceOperations.companyId, companyId),
        inArray(workspaceOperations.executionWorkspaceId, executionWorkspaceIds),
        or(inArray(workspaceOperations.issueId, blockerIssueIds), isNull(workspaceOperations.issueId)),
      ),
    );

  type LatestOperation = {
    phase: string;
    status: string;
    startedAt: Date;
    heartbeatRunId: string | null;
  };
  const latestAttributedByBlockerWorkspace = new Map<string, LatestOperation>();
  const latestUnattributedByWorkspace = new Map<string, LatestOperation>();
  for (const row of rows) {
    if (!row.executionWorkspaceId) continue;
    if (row.issueId) {
      const key = `${row.issueId}:${row.executionWorkspaceId}`;
      if (!blockerWorkspaceKeys.has(key)) continue;
      const current = latestAttributedByBlockerWorkspace.get(key);
      if (!current || row.startedAt > current.startedAt) {
        latestAttributedByBlockerWorkspace.set(key, {
          phase: row.phase,
          status: row.status,
          startedAt: row.startedAt,
          heartbeatRunId: row.heartbeatRunId,
        });
      }
      continue;
    }

    const current = latestUnattributedByWorkspace.get(row.executionWorkspaceId);
    if (!current || row.startedAt > current.startedAt) {
      latestUnattributedByWorkspace.set(row.executionWorkspaceId, {
        phase: row.phase,
        status: row.status,
        startedAt: row.startedAt,
        heartbeatRunId: row.heartbeatRunId,
      });
    }
  }

  // The barrier waits for a finalize that only a *run* can deliver. Resolve the
  // status of the run that owes each unfinalized operation so a run that can no
  // longer deliver one does not gate its dependents forever (see below).
  //
  // Resolved ONCE, deliberately. The run-id lookup below and the decision loop
  // after it must agree on which op is the relevant one for a pair: the first
  // decides which run ids get fetched, the second decides using those fetches.
  // Written as two loops they agree only by convention, and an edit to the
  // resolution rule landing in just one of them produces a silent miss — the
  // decision asks `owingRunStatusById` for an id the lookup never fetched,
  // `get()` returns `undefined`, and the barrier fails closed on a run that is
  // in fact dead. That is the PEN-3255 strand restored, with both loops still
  // individually self-consistent and no test able to see it. Sharing the array
  // makes the coupling structural instead.
  //
  // Note on the `??` fallback below: on a `shared_workspace` it is keyed by
  // workspace alone, so a blocker with no attributed op inherits whichever run
  // last wrote an *unattributed* op there. Before the run-status check that
  // fallback could only ever hold the gate SHUT; it can now also RELEASE it,
  // off the death of a run that may never have worked on this blocker. Its
  // precision is therefore load-bearing in both directions where it used to be
  // load-bearing in one. Left as-is deliberately: reaching it needs a blocker
  // with zero attributed ops on a workspace that has unattributed ones, and the
  // direction it errs in is the one this module's "fail toward releasing"
  // doctrine prefers to a permanent strand. If those unattributed rows turn out
  // to be legacy-only, narrow this to an `issueId`-scoped lookup.
  const unfinalized = blockerWorkspacePairs.flatMap((pair) => {
    const latest = latestAttributedByBlockerWorkspace.get(`${pair.blockerIssueId}:${pair.executionWorkspaceId}`)
      ?? latestUnattributedByWorkspace.get(pair.executionWorkspaceId);
    // No ops recorded -> nothing to finalize for this blocker. An op that IS a
    // succeeded finalize has already cleared the barrier.
    if (!latest) return [];
    if (latest.phase === "workspace_finalize" && latest.status === "succeeded") return [];
    return [{ pair, latest }];
  });

  const owingRunIds = new Set<string>();
  for (const { latest } of unfinalized) {
    if (latest.heartbeatRunId) owingRunIds.add(latest.heartbeatRunId);
  }

  const owingRunStatusById = new Map<string, string>();
  if (owingRunIds.size > 0) {
    const runRows = await dbOrTx
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.id, [...owingRunIds]),
        ),
      );
    for (const row of runRows) owingRunStatusById.set(row.id, row.status);
  }

  for (const { pair, latest } of unfinalized) {
    // PEN-3255: the barrier had no terminal condition. Only a run writes a
    // `workspace_finalize` op, so once the run that owed one has reached a
    // terminal status no finalize can ever arrive — the comment on the caller
    // promising that "a subsequent finalize wake will re-evaluate readiness"
    // is false for that case, and the dependent stays gated forever rather
    // than transiently. Measured instance: PEN-2969's finalize failed at
    // 2026-09-06T02:27:34Z ("External runtime reservation no longer owns
    // execution for run 9c34deb7…") 96s AFTER that run itself ended `failed`,
    // and the single stuck edge then refused checkout and every
    // `status=in_progress` write on three dependents for 9 days.
    //
    // Release only on positive evidence that the owing run is over. An op with
    // no `heartbeat_run_id`, or one naming a run we cannot read, leaves the
    // gate closed: absence of a run row is not evidence the work is finished,
    // and a live/resumable run (`queued`, `running`, `scheduled_retry`) may
    // still deliver the finalize.
    //
    // "Over" is `TERMINAL_HEARTBEAT_RUN_STATUSES` — the set that decides a run
    // has released the issue execution lock, and the one this file already
    // uses for every other "has this run finished?" decision. It is
    // deliberately a 7-element superset including `interrupted`, `error` and
    // `adapter_failed`: those are dead runs that will never write another
    // operation, and they are precisely the run-death paths that record no
    // finalize row. Do not narrow this to a metrics list such as
    // `agent-scorecards.ts`'s `TERMINAL_RUN_STATUSES` — that one answers "did
    // the agent fail?" for a failure-rate denominator and excludes those three,
    // which would leave this barrier permanently shut on exactly the cases it
    // exists to release. `issue-execution-lock.ts` exists because this notion
    // had already drifted across three open-coded arrays; a fourth definition
    // site is the defect, not the fix. Fail toward releasing.
    const owingRunStatus = latest.heartbeatRunId ? owingRunStatusById.get(latest.heartbeatRunId) : undefined;
    if (owingRunStatus && TERMINAL_HEARTBEAT_RUN_STATUSES.has(owingRunStatus)) continue;
    pending.add(pair.blockerIssueId);
  }

  return pending;
}

/**
 * Returns whether a specific run's operations on a specific execution workspace
 * reached the workspace_finalize barrier.
 *
 * Runs with no operations on the workspace are considered finalized because
 * they never touched the workspace state that accept/review gates protect.
 */
export async function runWorkspaceIsFinalized(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  executionWorkspaceId: string,
  runId: string,
): Promise<boolean> {
  const rows = await dbOrTx
    .select({
      phase: workspaceOperations.phase,
      status: workspaceOperations.status,
      startedAt: workspaceOperations.startedAt,
    })
    .from(workspaceOperations)
    .where(
      and(
        eq(workspaceOperations.companyId, companyId),
        eq(workspaceOperations.executionWorkspaceId, executionWorkspaceId),
        eq(workspaceOperations.heartbeatRunId, runId),
      ),
    );

  let latest: { phase: string; status: string; startedAt: Date } | null = null;
  for (const row of rows) {
    if (!latest || row.startedAt > latest.startedAt) latest = row;
  }

  if (!latest) return true;
  return latest.phase === "workspace_finalize" && latest.status === "succeeded";
}

export async function listIssueDependencyReadinessMap(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  issueIds: string[],
) {
  const uniqueIssueIds = [...new Set(issueIds.filter(Boolean))];
  const readinessMap = new Map<string, IssueDependencyReadiness>();
  for (const issueId of uniqueIssueIds) {
    readinessMap.set(issueId, createIssueDependencyReadiness(issueId));
  }
  if (uniqueIssueIds.length === 0) return readinessMap;

  const blockerRows = await dbOrTx
    .select({
      issueId: issueRelations.relatedIssueId,
      blockerIssueId: issueRelations.issueId,
      blockerStatus: issues.status,
      blockerExecutionWorkspaceId: issues.executionWorkspaceId,
    })
    .from(issueRelations)
    .innerJoin(issues, eq(issueRelations.issueId, issues.id))
    .where(
      and(
        eq(issueRelations.companyId, companyId),
        eq(issueRelations.type, "blocks"),
        inArray(issueRelations.relatedIssueId, uniqueIssueIds),
      ),
    );

  // Collect issue/workspace pairs of "done" blockers — these are the only ones
  // subject to the workspace-finalize barrier. Blockers that aren't done already
  // mark the dependent as not-ready and don't need a finalize check.
  const doneBlockerWorkspacePairs: Array<{ blockerIssueId: string; executionWorkspaceId: string }> = [];
  for (const row of blockerRows) {
    if (row.blockerStatus === "done" && row.blockerExecutionWorkspaceId) {
      doneBlockerWorkspacePairs.push({
        blockerIssueId: row.blockerIssueId,
        executionWorkspaceId: row.blockerExecutionWorkspaceId,
      });
    }
  }
  const pendingFinalizeBlockerIssueIds = await listPendingFinalizeBlockerIssueIds(
    dbOrTx,
    companyId,
    doneBlockerWorkspacePairs,
  );

  for (const row of blockerRows) {
    const current = readinessMap.get(row.issueId) ?? createIssueDependencyReadiness(row.issueId);
    current.blockerIssueIds.push(row.blockerIssueId);
    // Only done blockers resolve dependents; cancelled blockers stay unresolved
    // until an operator removes or replaces the blocker relationship explicitly.
    if (row.blockerStatus !== "done") {
      current.unresolvedBlockerIssueIds.push(row.blockerIssueId);
      current.unresolvedBlockerCount += 1;
      current.allBlockersDone = false;
      current.isDependencyReady = false;
    } else if (
      row.blockerExecutionWorkspaceId &&
      pendingFinalizeBlockerIssueIds.has(row.blockerIssueId)
    ) {
      // Workspace-finalize barrier: the blocker's most recent run on its
      // execution workspace hasn't recorded a successful workspace_finalize.
      // Treat the dependent as not-ready until sync-back lands (or the run
      // finalizes); a subsequent finalize wake will re-evaluate readiness.
      // `allBlockersDone` is cleared too so that callers using it as a
      // proxy for "this dependent can proceed" still see the gate.
      current.unresolvedBlockerIssueIds.push(row.blockerIssueId);
      current.unresolvedBlockerCount += 1;
      current.pendingFinalizeBlockerIssueIds.push(row.blockerIssueId);
      current.allBlockersDone = false;
      current.isDependencyReady = false;
    }
    readinessMap.set(row.issueId, current);
  }

  return readinessMap;
}

async function listUnresolvedBlockerIssueIds(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  blockerIssueIds: string[],
) {
  const uniqueBlockerIssueIds = [...new Set(blockerIssueIds.filter(Boolean))];
  if (uniqueBlockerIssueIds.length === 0) return [];
  return dbOrTx
    .select({ id: issues.id })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        inArray(issues.id, uniqueBlockerIssueIds),
        // Cancelled blockers intentionally remain unresolved until the relation changes.
        ne(issues.status, "done"),
      ),
    )
    .then((rows) => rows.map((row) => row.id));
}
async function getProjectDefaultGoalId(
  db: ProjectGoalReader,
  companyId: string,
  projectId: string | null | undefined,
) {
  if (!projectId) return null;
  const row = await db
    .select({ goalId: goals.id })
    .from(projects)
    .innerJoin(goals, and(eq(goals.id, projects.goalId), eq(goals.companyId, projects.companyId)))
    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)))
    .then((rows) => rows[0] ?? null);
  return row?.goalId ?? null;
}

// The unchecked id, only for telling whether an issue was on its project's fallback.
async function getProjectStoredGoalId(db: ProjectGoalReader, companyId: string, projectId: string | null | undefined) {
  if (!projectId) return null;
  const [row] = await db
    .select({ goalId: projects.goalId })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)));
  return row?.goalId ?? null;
}

async function isCompanyGoal(db: ProjectGoalReader, companyId: string, goalId: string) {
  const [row] = await db
    .select({ id: goals.id })
    .from(goals)
    .where(and(eq(goals.id, goalId), eq(goals.companyId, companyId)));
  return Boolean(row);
}

// Internal callers copy a stored issue's goal onto follow-ups, so an unsuitable id that issues here
// already store is dropped rather than refused, or those copies would start failing.
async function assertIssueGoalId(
  db: ProjectGoalReader,
  companyId: string,
  goalId: string | null | undefined,
  currentGoalId?: string | null,
) {
  if (!goalId) return goalId;
  if (await isCompanyGoal(db, companyId, goalId)) return goalId;
  const [stored] = await db
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.goalId, goalId)))
    .limit(1);
  // Dropped: keep a suitable current goal (undefined), otherwise null resets to the fallback.
  if (stored) return currentGoalId && (await isCompanyGoal(db, companyId, currentGoalId)) ? undefined : null;
  throw unprocessable("Goal must belong to same company");
}

async function getWorkspaceInheritanceIssue(
  db: DbReader,
  companyId: string,
  issueId: string,
) {
  const issue = await db
    .select({
      id: issues.id,
      projectId: issues.projectId,
      projectWorkspaceId: issues.projectWorkspaceId,
      executionWorkspaceId: issues.executionWorkspaceId,
      executionWorkspaceSettings: issues.executionWorkspaceSettings,
    })
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
    .then((rows) => rows[0] ?? null);
  if (!issue) {
    throw notFound("Workspace inheritance issue not found");
  }
  return issue;
}

function touchedByUserCondition(companyId: string, userId: string) {
  return sql<boolean>`
    (
      ${issues.createdByUserId} = ${userId}
      OR ${issues.assigneeUserId} = ${userId}
      OR EXISTS (
        SELECT 1
        FROM ${issueReadStates}
        WHERE ${issueReadStates.issueId} = ${issues.id}
          AND ${issueReadStates.companyId} = ${companyId}
          AND ${issueReadStates.userId} = ${userId}
      )
      OR EXISTS (
        SELECT 1
        FROM ${issueComments}
        WHERE ${issueComments.issueId} = ${issues.id}
          AND ${issueComments.companyId} = ${companyId}
          AND ${issueComments.authorUserId} = ${userId}
      )
    )
  `;
}

function participatedByAgentCondition(companyId: string, agentId: string) {
  return sql<boolean>`
    (
      ${issues.createdByAgentId} = ${agentId}
      OR ${issues.assigneeAgentId} = ${agentId}
      OR EXISTS (
        SELECT 1
        FROM ${issueComments}
        WHERE ${issueComments.issueId} = ${issues.id}
          AND ${issueComments.companyId} = ${companyId}
          AND ${issueComments.authorAgentId} = ${agentId}
      )
      OR EXISTS (
        SELECT 1
        FROM ${activityLog}
        WHERE ${activityLog.companyId} = ${companyId}
          AND ${activityLog.entityType} = 'issue'
          AND ${activityLog.entityId} = ${issues.id}::text
          AND ${activityLog.agentId} = ${agentId}
      )
    )
  `;
}

function myLastCommentAtExpr(companyId: string, userId: string) {
  return sql<Date | null>`
    (
      SELECT MAX(${issueComments.createdAt})
      FROM ${issueComments}
      WHERE ${issueComments.issueId} = ${issues.id}
        AND ${issueComments.companyId} = ${companyId}
        AND ${issueComments.authorUserId} = ${userId}
    )
  `;
}

function myLastReadAtExpr(companyId: string, userId: string) {
  return sql<Date | null>`
    (
      SELECT MAX(${issueReadStates.lastReadAt})
      FROM ${issueReadStates}
      WHERE ${issueReadStates.issueId} = ${issues.id}
        AND ${issueReadStates.companyId} = ${companyId}
        AND ${issueReadStates.userId} = ${userId}
    )
  `;
}

function myLastTouchAtExpr(companyId: string, userId: string) {
  const myLastCommentAt = myLastCommentAtExpr(companyId, userId);
  const myLastReadAt = myLastReadAtExpr(companyId, userId);
  return sql<Date | null>`
    GREATEST(
      COALESCE(${myLastCommentAt}, to_timestamp(0)),
      COALESCE(${myLastReadAt}, to_timestamp(0)),
      COALESCE(CASE WHEN ${issues.createdByUserId} = ${userId} THEN ${issues.createdAt} ELSE NULL END, to_timestamp(0)),
      COALESCE(CASE WHEN ${issues.assigneeUserId} = ${userId} THEN ${issues.updatedAt} ELSE NULL END, to_timestamp(0))
    )
  `;
}

// NOTE: A previous helper `issueLastActivityAtExpr(companyId, userId)` lived
// here that computed a per-user, per-row "last activity" expression via
// correlated subqueries on issue_comments / issue_read_states. It was the
// right-hand side of `inboxVisibleForUserCondition`, which made that predicate
// non-sargable and caused the inbox query to take 1-2 minutes for accounts
// with a few thousand issues. It has been replaced by the materialized
// `issues.last_activity_at` column maintained by DB triggers (see migration
// 0072_issues_last_activity_at.sql).

const ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS = [
  "issue.read_marked",
  "issue.read_unmarked",
  "issue.inbox_archived",
  "issue.inbox_unarchived",
] as const;

// PEN-5213: `issueCanonicalLastActivityAtExpr(companyId)` lived here and
// computed `GREATEST(updated_at, MAX(issue_comments.created_at),
// MAX(activity_log.created_at WHERE action NOT IN ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS))`
// via two correlated subqueries, as the second sort key of the issues list.
// Because the whole expression had to be evaluated for every candidate row
// before the sort, `LIMIT` bought nothing and cost scaled with candidate-set
// size rather than page size.
//
// It is gone. The ordering is served from the materialized
// `issues.last_activity_at` column that migration 0076 added for the sibling
// predicate (`inboxVisibleForUserCondition`, below) and that 0270 completed by
// adding the missing `activity_log` maintenance arm. The column is now the one
// definition of "last activity on this issue" -- do not reintroduce an inline
// second one.
//
// `ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS` is still live: `lastActivityStatsForIssues`
// uses it for the per-page attribution read, which is bounded by the page's
// issue ids and is not an ORDER BY input. 0270's trigger honours the same four
// actions in SQL.

function unreadForUserCondition(companyId: string, userId: string) {
  const touchedCondition = touchedByUserCondition(companyId, userId);
  const myLastTouchAt = myLastTouchAtExpr(companyId, userId);
  return sql<boolean>`
    (
      ${touchedCondition}
      AND EXISTS (
        SELECT 1
        FROM ${issueComments}
        WHERE ${issueComments.issueId} = ${issues.id}
          AND ${issueComments.companyId} = ${companyId}
          AND (
            ${issueComments.authorUserId} IS NULL
            OR ${issueComments.authorUserId} <> ${userId}
          )
          AND ${issueComments.createdAt} > ${myLastTouchAt}
      )
    )
  `;
}

/**
 * Hide issues that the given user has archived from their inbox, unless new
 * activity has occurred on the issue since the archive timestamp.
 *
 * The right-hand side compares against the materialized
 * {@link issues.lastActivityAt} column rather than a per-row dynamic
 * expression involving correlated subqueries over `issue_comments`,
 * `issue_read_states`, and `activity_log`. That makes the predicate sargable
 * and lets Postgres perform a single hash semi-join against
 * `issue_inbox_archives` instead of replaying multiple correlated subqueries
 * per scanned issue.
 *
 * Semantic note: this uses a global "last activity on the issue" timestamp,
 * not a per-user "subjective" activity timestamp (which is what the previous
 * implementation computed). Concretely: if user U archives issue X at T1 and
 * then *user U themselves* posts a comment at T2 > T1, the issue will resurface
 * (under the old implementation it would not, because U's own comment was
 * counted as "their own touch" and excluded). This matches Slack/Linear inbox
 * semantics and is the desired behavior.
 */
function inboxVisibleForUserCondition(companyId: string, userId: string) {
  return sql<boolean>`
    NOT EXISTS (
      SELECT 1
      FROM ${issueInboxArchives}
      WHERE ${issueInboxArchives.issueId} = ${issues.id}
        AND ${issueInboxArchives.companyId} = ${companyId}
        AND ${issueInboxArchives.userId} = ${userId}
        AND ${issueInboxArchives.archivedAt} >= ${issues.lastActivityAt}
    )
  `;
}

const LEGACY_PLUGIN_OPERATION_ORIGIN_KINDS = [
  "plugin:paperclipai.content-machine:case",
  "plugin:paperclipai.content-machine:evaluation",
  "plugin:paperclipai.content-machine:source-sync",
] as const;

function nonPluginOperationIssueCondition() {
  return sql<boolean>`NOT (
    ${issues.originKind} LIKE 'plugin:%:operation'
    OR ${issues.originKind} LIKE 'plugin:%:operation:%'
    OR ${inArray(issues.originKind, LEGACY_PLUGIN_OPERATION_ORIGIN_KINDS)}
  )`;
}

function shouldIncludePluginOperationIssues(filters: IssueFilters | undefined) {
  return Boolean(
    filters?.includePluginOperations ||
    filters?.originKind ||
    filters?.originKindPrefix ||
    filters?.originId ||
    filters?.projectId,
  );
}

function shouldExcludeRoutineExecutionIssues(filters: IssueFilters | undefined) {
  return Boolean(
    !filters?.includeRoutineExecutions &&
    !filters?.originKind &&
    !filters?.originKindPrefix &&
    !filters?.originId,
  );
}

function nonRoutineExecutionIssueCondition() {
  return or(isNull(issues.originKind), ne(issues.originKind, "routine_execution"))!;
}

/** Named entities commonly emitted in saved issue bodies; unknown `&name;` sequences are left unchanged. */
const WELL_KNOWN_NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  copy: "\u00A9",
  gt: ">",
  lt: "<",
  nbsp: "\u00A0",
  quot: '"',
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
};

function decodeNumericHtmlEntity(digits: string, radix: 16 | 10): string | null {
  const n = Number.parseInt(digits, radix);
  if (Number.isNaN(n) || n < 0 || n > 0x10ffff) return null;
  try {
    return String.fromCodePoint(n);
  } catch {
    return null;
  }
}

/** Decodes HTML character references in a raw @mention capture so UI-encoded bodies match agent names. */
export function normalizeAgentMentionToken(raw: string): string {
  let s = raw.replace(/&#x([0-9a-fA-F]+);/gi, (full, hex: string) => decodeNumericHtmlEntity(hex, 16) ?? full);
  s = s.replace(/&#([0-9]+);/g, (full, dec: string) => decodeNumericHtmlEntity(dec, 10) ?? full);
  s = s.replace(/&([a-z][a-z0-9]*);/gi, (full, name: string) => {
    const decoded = WELL_KNOWN_NAMED_HTML_ENTITIES[name.toLowerCase()];
    return decoded !== undefined ? decoded : full;
  });
  return s.trim();
}

export function deriveIssueUserContext(
  issue: IssueUserContextInput,
  userId: string,
  stats:
    | {
      myLastCommentAt: Date | string | null;
      myLastReadAt: Date | string | null;
      lastExternalCommentAt: Date | string | null;
    }
    | null
    | undefined,
) {
  const normalizeDate = (value: Date | string | null | undefined) => {
    if (!value) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  };

  const myLastCommentAt = normalizeDate(stats?.myLastCommentAt);
  const myLastReadAt = normalizeDate(stats?.myLastReadAt);
  const createdTouchAt = issue.createdByUserId === userId ? normalizeDate(issue.createdAt) : null;
  const assignedTouchAt = issue.assigneeUserId === userId ? normalizeDate(issue.updatedAt) : null;
  const myLastTouchAt = [myLastCommentAt, myLastReadAt, createdTouchAt, assignedTouchAt]
    .filter((value): value is Date => value instanceof Date)
    .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  const lastExternalCommentAt = normalizeDate(stats?.lastExternalCommentAt);
  const isUnreadForMe = Boolean(
    myLastTouchAt &&
    lastExternalCommentAt &&
    lastExternalCommentAt.getTime() > myLastTouchAt.getTime(),
  );

  return {
    myLastTouchAt,
    lastExternalCommentAt,
    isUnreadForMe,
  };
}

function latestIssueActivityAt(...values: Array<Date | string | null | undefined>): Date | null {
  const normalized = values
    .map((value) => {
      if (!value) return null;
      if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    })
    .filter((value): value is Date => value instanceof Date)
    .sort((a, b) => b.getTime() - a.getTime());
  return normalized[0] ?? null;
}

type InboxArchiveAttributionRow = {
  issueId: string;
  archivedAt: Date;
  archivedByActorType: "user" | "agent";
  archivedByAgentId: string | null;
  archivedByRunId: string | null;
};

async function inboxArchiveRowsForIssues(
  dbOrTx: Db,
  companyId: string,
  userId: string,
  issueIds: string[],
): Promise<InboxArchiveAttributionRow[]> {
  if (issueIds.length === 0) return [];
  return dbOrTx
    .select({
      issueId: issueInboxArchives.issueId,
      archivedAt: issueInboxArchives.archivedAt,
      archivedByActorType: issueInboxArchives.archivedByActorType,
      archivedByAgentId: issueInboxArchives.archivedByAgentId,
      archivedByRunId: issueInboxArchives.archivedByRunId,
    })
    .from(issueInboxArchives)
    .where(and(
      eq(issueInboxArchives.companyId, companyId),
      eq(issueInboxArchives.userId, userId),
      inArray(issueInboxArchives.issueId, issueIds),
    ));
}

function activeInboxArchiveFields(
  archive: InboxArchiveAttributionRow | undefined,
  lastActivityAt: Date,
) {
  if (!archive || archive.archivedAt.getTime() < lastActivityAt.getTime()) return {};
  return {
    archivedAt: archive.archivedAt,
    archivedByActorType: archive.archivedByActorType,
    archivedByAgentId: archive.archivedByAgentId,
    archivedByRunId: archive.archivedByRunId,
  };
}

function issueListOrderBy(
  {
    hasSearch,
    priorityOrder,
    searchOrder,
    sortField,
    sortDir,
  }: {
    hasSearch: boolean;
    priorityOrder: SQL;
    searchOrder: SQL;
    sortField?: IssueFilters["sortField"];
    sortDir?: IssueFilters["sortDir"];
  },
) {
  // PEN-5213: the materialized column, not a recomputed GREATEST(...). See the
  // note above `ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS`.
  const lastActivityAt = issues.lastActivityAt;
  if (sortField === "id") {
    // Total order on an immutable unique column, so concurrent activity cannot move a
    // row between pages. Relevance ranking is deliberately dropped: a stable walk that
    // visits every row exactly once is the whole point of this mode.
    return [sortDir === "desc" ? desc(issues.id) : asc(issues.id)];
  }
  if (sortField === "pick") {
    return [asc(priorityOrder), asc(issues.createdAt), asc(issues.id)];
  }
  if (sortField === "updated") {
    const activityOrder = sortDir === "asc"
      ? asc(lastActivityAt)
      : desc(lastActivityAt);
    const updatedOrder = sortDir === "asc" ? asc(issues.updatedAt) : desc(issues.updatedAt);
    const idOrder = sortDir === "asc" ? asc(issues.id) : desc(issues.id);
    return hasSearch
      ? [asc(searchOrder), activityOrder, updatedOrder, idOrder]
      : [activityOrder, updatedOrder, idOrder];
  }

  // PEN-5213: `priorityOrder` leads here, and `issues_company_last_activity_idx`
  // is `(company_id, last_activity_at DESC)` -- it does not carry the priority
  // CASE, so it cannot serve THIS ordering and the planner still sorts the
  // candidate set. The win on this branch is the removal of the two per-row
  // correlated subqueries, not an index scan. `sortField === "updated"` above
  // is the only no-search ordering the index can serve; see shapes E1/E2 in
  // `packages/db/src/issues-list-production-scale-plan-shape.bench.ts`.
  return [
    hasSearch ? asc(searchOrder) : asc(priorityOrder),
    asc(priorityOrder),
    desc(lastActivityAt),
    desc(issues.updatedAt),
    desc(issues.id),
  ];
}

async function labelMapForIssues(dbOrTx: any, issueIds: string[]): Promise<Map<string, IssueLabelRow[]>> {
  const map = new Map<string, IssueLabelRow[]>();
  if (issueIds.length === 0) return map;
  for (const issueIdChunk of chunkList(issueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const rows = await dbOrTx
      .select({
        issueId: issueLabels.issueId,
        label: labels,
      })
      .from(issueLabels)
      .innerJoin(labels, eq(issueLabels.labelId, labels.id))
      .where(inArray(issueLabels.issueId, issueIdChunk))
      .orderBy(asc(labels.name), asc(labels.id));

    for (const row of rows) {
      const existing = map.get(row.issueId);
      if (existing) existing.push(row.label);
      else map.set(row.issueId, [row.label]);
    }
  }
  return map;
}

/**
 * PEN-5876: append the revision rows for a write that touched the guarded
 * scalar text field set (`title` + `description`), and repoint the issue at the
 * newest one. Returns the new pointer, or `null` when nothing was recorded.
 *
 * ⛔ Shared because the field set has TWO writers, not one. `update:` is the
 * obvious one; the `pr_review` dedupe branch in `create:` also rewrites both
 * fields on an EXISTING row. A history that covers only one of them is worse
 * than no history at all: the pointer stays where it was, so a later PATCH
 * carrying the pre-rewrite `baseRevisionId` still MATCHES and the compare-and-set
 * reports success over text it has just destroyed — a guard that reads as
 * protection and is not one. (Ally review of #3509.)
 *
 * The caller must already hold the row's `FOR UPDATE` lock: revision numbering
 * is read-then-write, so without it two concurrent writers can mint the same
 * `revisionNumber`.
 */
async function recordIssueFieldRevisions(
  tx: any,
  before: typeof issues.$inferSelect,
  after: typeof issues.$inferSelect,
  attribution: {
    actorAgentId?: string | null;
    actorUserId?: string | null;
    actorRunId?: string | null;
    changeSummary?: string | null;
  },
): Promise<{ latestFieldRevisionId: string; latestFieldRevisionNumber: number } | null> {
  const revisionRows: Array<typeof issueFieldRevisions.$inferInsert> = [];
  let nextRevisionNumber = before.latestFieldRevisionNumber ?? 0;
  // Lazily seed a baseline from the PRE-write state the first time a row's
  // field set is written. Without it, the one revision anybody actually wants
  // back — the text that was just overwritten — is the one the history lacks.
  if (nextRevisionNumber === 0) {
    nextRevisionNumber += 1;
    revisionRows.push({
      companyId: before.companyId,
      issueId: before.id,
      revisionNumber: nextRevisionNumber,
      title: before.title,
      description: before.description,
      changeSummary: "baseline recorded before the first guarded field write",
      createdByAgentId: null,
      createdByUserId: null,
      createdByRunId: null,
    });
  }
  nextRevisionNumber += 1;
  revisionRows.push({
    companyId: after.companyId,
    issueId: after.id,
    revisionNumber: nextRevisionNumber,
    title: after.title,
    description: after.description,
    changeSummary: attribution.changeSummary ?? null,
    createdByAgentId: attribution.actorAgentId ?? null,
    createdByUserId: attribution.actorUserId ?? null,
    // The column the second measured instance turned on: a write that landed
    // and announced itself on no row at all. Attribution survived there only
    // by residue and luck; this is the record.
    createdByRunId: attribution.actorRunId ?? null,
  });

  const inserted = await tx.insert(issueFieldRevisions).values(revisionRows).returning();
  const latest = inserted[inserted.length - 1];
  if (!latest) return null;
  const [repointed] = await tx
    .update(issues)
    .set({
      latestFieldRevisionId: latest.id,
      latestFieldRevisionNumber: latest.revisionNumber,
    })
    .where(eq(issues.id, after.id))
    .returning();
  if (!repointed) return null;
  return {
    latestFieldRevisionId: repointed.latestFieldRevisionId as string,
    latestFieldRevisionNumber: repointed.latestFieldRevisionNumber as number,
  };
}

async function withIssueLabels<T extends IssueRow>(
  dbOrTx: any,
  rows: T[],
): Promise<(T & IssueLabelAttachments)[]> {
  if (rows.length === 0) return [];
  const issueIds = rows.map((row) => row.id);
  const [labelsByIssueId, watchdogByIssueId] = await Promise.all([
    labelMapForIssues(dbOrTx, issueIds),
    watchdogMapForIssues(dbOrTx, rows),
  ]);
  return rows.map((row) => {
    const issueLabels = labelsByIssueId.get(row.id) ?? [];
    return {
      ...row,
      labels: issueLabels,
      labelIds: issueLabels.map((label) => label.id),
      watchdog: watchdogByIssueId.get(row.id) ?? null,
    };
  });
}

/**
 * Shapes that record a DURABLE fact ("a PR/commit was attached to this issue"),
 * as opposed to a fact about the current comment window.
 */
// `deploy:landed` joins these because a merge cannot be undone by a later
// push: once true it stays true, so carrying it forward is honest.
// `review:ally-clean` deliberately does NOT — the head can move, and a review
// that was clean at an older head says nothing about what would ship now.
// That is the whole defect BLO-19118 / BLO-21489 are about, and caching the
// shape would reintroduce it inside the gate meant to catch it.
const DURABLE_LANDING_SHAPES = ["pr-link", "landing-artifact", "deploy:landed"] as const;

/**
 * The live GitHub truth probe. Built once: it is stateless, and `loadConfig`
 * is read per call inside the deps so a config reload is picked up.
 */
const githubTruthProbe: TruthProbe = buildGithubTruthProbe({
  fetchHeadSha: (ref) => githubFetchPrHeadSha(ref),
  listReviewerSurfaces: (ref) => githubListReviewerSurfacesAtPr(ref),
  getPullRequestGate: (ref) => githubGetPullRequestGate(ref),
  fetchPrAuthorLogin: (ref) => githubFetchPrAuthorLogin(ref),
  fetchCommitAuthorEmail: (ref) => githubFetchCommitAuthorEmail(ref),
  get reviewerBotLogin() {
    return loadConfig().prReviewerBotLogin;
  },
});

/**
 * Carry forward durable landing evidence when re-evaluating an already-in_review
 * issue.
 *
 * The evaluator only scans the 10 most recent agent comments, so once ten
 * comments accumulate after the one bearing the PR link, a fresh evaluation
 * reports `allDetected: []`. On the in_review TRANSITION that is the honest
 * answer and it is what gets stored. But `done-gate.ts` reads the STORED
 * verdict's `allDetected` as the standing record that a PR was ever attached
 * (`hasPrLinkEvidence`), so letting a re-evaluation overwrite it would make an
 * issue that legitimately shipped a PR fail its later `done` transition with
 * `no_execution_run_and_no_pr_evidence` purely because the comment thread grew.
 * Before BLO-19047 the re-evaluation was a no-op, so the transition-time verdict
 * was durable by accident; this keeps it durable on purpose.
 *
 * Only `allDetected` is merged — `verdict`, `missing` and `requiredFound` stay
 * exactly as freshly computed, which is the whole point of re-evaluating.
 *
 * Note (BLO-19081): the done gate's third evidence path — a run-attributed
 * durable artifact, see `fetchDurableArtifactEvidence` below — deliberately does
 * NOT rely on this carry-forward. It queries the artifact rows live at close
 * time, so it has no comment-window to age out of and nothing to preserve. If
 * you add a fourth shape, prefer that pattern over widening
 * `DURABLE_LANDING_SHAPES`: a live row is a stronger record than a cached
 * verdict field, which is only needed for shapes scraped from comment text.
 */
function preserveDurableLandingEvidence<T extends { allDetected?: unknown }>(
  fresh: T,
  stored: unknown,
): T {
  const storedDetected = (stored as { allDetected?: unknown } | null)?.allDetected;
  if (!Array.isArray(storedDetected)) return fresh;
  const freshDetected = Array.isArray(fresh.allDetected) ? fresh.allDetected : [];
  const carried = DURABLE_LANDING_SHAPES.filter(
    (shape) => storedDetected.includes(shape) && !freshDetected.includes(shape),
  );
  if (carried.length === 0) return fresh;
  return { ...fresh, allDetected: [...freshDetected, ...carried] };
}

/**
 * Work-product types that count as a durable, inspectable deliverable for the
 * done gate. Deliberately narrow: `pull_request` / `branch` / `commit` are
 * already covered by the pr-link path, and `preview_url` / `runtime_service`
 * describe ephemeral infrastructure rather than a reviewable artifact.
 */
const DURABLE_ARTIFACT_WORK_PRODUCT_TYPES = ["artifact", "document"] as const;
const UUID_SQL_SOURCE =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}";
const UUID_SQL_PATTERN = `^${UUID_SQL_SOURCE}$`;
const ATTACHMENT_CONTENT_URL_SQL_PATTERN = `^/api/attachments/${UUID_SQL_SOURCE}/content(\\?download=1)?$`;

function hasTrustedOrPromotedSourceTrust(sourceTrustColumn: any): SQL {
  return or(
    isNull(sourceTrustColumn as any),
    sql`${sourceTrustColumn}->>'disposition' = 'promoted'`,
  )!;
}

function hasInspectableWorkProductUrlLocator(): SQL {
  return or(
    // External artifact URLs are accepted as reviewer-openable locators. The
    // server deliberately does not resolve them here because that would create
    // SSRF surface; internal attachment URLs resolve against same-issue rows.
    sql`${issueWorkProducts.url} ~* '^https?://[^[:space:]]+$'`,
    sql`case
      when ${issueWorkProducts.url} ~* ${ATTACHMENT_CONTENT_URL_SQL_PATTERN}
      then exists (
        select 1
        from issue_attachments durable_url_attachment
        where durable_url_attachment.company_id = ${issueWorkProducts.companyId}
          and durable_url_attachment.issue_id = ${issueWorkProducts.issueId}
          and (
            ${issueWorkProducts.url} = '/api/attachments/' || durable_url_attachment.id::text || '/content'
            or ${issueWorkProducts.url} = '/api/attachments/' || durable_url_attachment.id::text || '/content?download=1'
          )
      )
      else false
    end`,
  )!;
}

function hasInspectableWorkProductLocator(issueId: string): SQL {
  return or(
    hasInspectableWorkProductUrlLocator(),
    and(
      sql`jsonb_typeof(${issueWorkProducts.metadata}->'resourceRef') = 'object'`,
      sql`${issueWorkProducts.metadata}->'resourceRef'->>'kind' = 'workspace_file'`,
      sql`${issueWorkProducts.metadata}->'resourceRef'->>'issueId' = ${issueId}`,
      sql`${issueWorkProducts.metadata}->'resourceRef'->>'workspaceKind' in ('execution_workspace', 'project_workspace')`,
      sql`${issueWorkProducts.metadata}->'resourceRef'->>'relativePath' ~ '[^[:space:]]'`,
      sql`${issueWorkProducts.metadata}->'resourceRef'->>'displayPath' ~ '[^[:space:]]'`,
      sql`case
        when ${issueWorkProducts.metadata}->'resourceRef'->>'workspaceId' ~* ${UUID_SQL_PATTERN}
        then (
          (
            ${issueWorkProducts.metadata}->'resourceRef'->>'workspaceKind' = 'execution_workspace'
            and exists (
              select 1
              from execution_workspaces durable_execution_workspace
              where durable_execution_workspace.id = (${issueWorkProducts.metadata}->'resourceRef'->>'workspaceId')::uuid
                and durable_execution_workspace.company_id = ${issueWorkProducts.companyId}
                and durable_execution_workspace.source_issue_id = ${issueWorkProducts.issueId}
            )
          )
          or (
            ${issueWorkProducts.metadata}->'resourceRef'->>'workspaceKind' = 'project_workspace'
            and exists (
              select 1
              from project_workspaces durable_project_workspace
              where durable_project_workspace.id = (${issueWorkProducts.metadata}->'resourceRef'->>'workspaceId')::uuid
                and durable_project_workspace.company_id = ${issueWorkProducts.companyId}
            )
          )
        )
        else false
      end`,
    )!,
    sql`case
      when ${issueWorkProducts.metadata}->>'attachmentId' ~* ${UUID_SQL_PATTERN}
      then exists (
        select 1
        from issue_attachments durable_attachment
        where durable_attachment.id = (${issueWorkProducts.metadata}->>'attachmentId')::uuid
          and durable_attachment.company_id = ${issueWorkProducts.companyId}
          and durable_attachment.issue_id = ${issueWorkProducts.issueId}
          and ${issueWorkProducts.metadata}->>'contentPath' = '/api/attachments/' || durable_attachment.id::text || '/content'
          and ${issueWorkProducts.metadata}->>'openPath' = '/api/attachments/' || durable_attachment.id::text || '/content'
          and ${issueWorkProducts.metadata}->>'downloadPath' = '/api/attachments/' || durable_attachment.id::text || '/content?download=1'
      )
      else false
    end`,
    sql`case
      when ${issueWorkProducts.metadata}->>'documentId' ~* ${UUID_SQL_PATTERN}
      then exists (
        select 1
        from issue_documents durable_issue_document
        inner join documents durable_document
          on durable_document.id = durable_issue_document.document_id
        inner join document_revisions durable_revision
          on durable_revision.id = durable_document.latest_revision_id
        where durable_document.id = (${issueWorkProducts.metadata}->>'documentId')::uuid
          and durable_issue_document.company_id = ${issueWorkProducts.companyId}
          and durable_issue_document.issue_id = ${issueWorkProducts.issueId}
          and durable_issue_document.key not in (${DONE_GATE_NON_QUALIFYING_DOCUMENT_KEY_SQL_LIST})
          and (durable_document.source_trust is null or durable_document.source_trust->>'disposition' = 'promoted')
          and durable_revision.created_by_run_id is not null
          and durable_revision.body ~ '[^[:space:]]'
      )
      else false
    end`,
    sql`exists (
      select 1
      from issue_documents durable_issue_document
      inner join documents durable_document
        on durable_document.id = durable_issue_document.document_id
      inner join document_revisions durable_revision
        on durable_revision.id = durable_document.latest_revision_id
      where durable_issue_document.company_id = ${issueWorkProducts.companyId}
        and durable_issue_document.issue_id = ${issueWorkProducts.issueId}
        and durable_issue_document.key = ${issueWorkProducts.metadata}->>'documentKey'
        and durable_issue_document.key not in (${DONE_GATE_NON_QUALIFYING_DOCUMENT_KEY_SQL_LIST})
        and (durable_document.source_trust is null or durable_document.source_trust->>'disposition' = 'promoted')
        and durable_revision.created_by_run_id is not null
        and durable_revision.body ~ '[^[:space:]]'
    )`,
  )!;
}

/**
 * Document keys that must NOT satisfy the done gate.
 *
 * `plan` is authored at the START of the work, so accepting it would let every
 * issue that was ever planned self-certify completion — the plan is a statement
 * of intent, not a deliverable. The system keys are scaffolding the platform
 * writes on the agent's behalf (`continuation-summary` is emitted automatically
 * when a run hands off), so neither is evidence the agent produced anything.
 */
const DONE_GATE_NON_QUALIFYING_DOCUMENT_KEYS: readonly string[] = [
  ...SYSTEM_ISSUE_DOCUMENT_KEYS,
  "plan",
];
const DONE_GATE_NON_QUALIFYING_DOCUMENT_KEY_SQL_LIST = sql.join(
  DONE_GATE_NON_QUALIFYING_DOCUMENT_KEYS.map((key) => sql`${key}`),
  sql`, `,
);

/**
 * Does this issue carry a durable artifact that a real run produced? (BLO-19081)
 *
 * See the docblock in `done-gate.ts` for why this exists and why it is not a
 * hole in the gate. Two qualifying shapes, both requiring run attribution:
 *
 *  - an issue document (excluding plan/system keys) whose latest revision has a
 *    non-empty body, is stamped `createdByRunId`, and is trusted or promoted;
 *  - an active, trusted-or-promoted, inspectable `artifact`/`document` work
 *    product stamped `createdByRunId`.
 *
 * `createdByRunId` is validated against the authenticated actor's run context in
 * the route layer, so an agent cannot attribute evidence to another run.
 *
 * Call this LAZILY — only when the cheaper gate checks have already decided to
 * block — so the common update path pays no extra query.
 */
async function fetchDurableArtifactEvidence(dbOrTx: any, issueId: string, companyId: string): Promise<boolean> {
  const [documentRows, workProductRows] = await Promise.all([
    dbOrTx
      .select({ key: issueDocuments.key })
      .from(issueDocuments)
      .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
      .innerJoin(documentRevisions, eq(documentRevisions.id, documents.latestRevisionId))
      .where(
        and(
          eq(issueDocuments.companyId, companyId),
          eq(issueDocuments.issueId, issueId),
          notInArray(issueDocuments.key, [...DONE_GATE_NON_QUALIFYING_DOCUMENT_KEYS]),
          hasTrustedOrPromotedSourceTrust(documents.sourceTrust),
          isNotNull(documentRevisions.createdByRunId),
          // Must contain at least one non-whitespace character. A body of
          // spaces, tabs or newlines is as empty as `''` and would otherwise
          // be the cheapest way to satisfy the gate with no deliverable.
          // NOT `length(trim(...)) > 0` — Postgres `trim`/`btrim` strips only
          // SPACES by default, so "\n\t" survives it and passes. Deliberately
          // not a minimum length beyond blank either: an arbitrary threshold
          // invites padding, and the substantive check is a reviewer opening
          // the artifact.
          sql`${documentRevisions.body} ~ '[^[:space:]]'`,
        ),
      )
      .limit(1)
      .for("update", { of: [issueDocuments, documents] }),
    dbOrTx
      .select({ id: issueWorkProducts.id })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, companyId),
          eq(issueWorkProducts.issueId, issueId),
          inArray(issueWorkProducts.type, [...DURABLE_ARTIFACT_WORK_PRODUCT_TYPES]),
          eq(issueWorkProducts.status, "active"),
          hasTrustedOrPromotedSourceTrust(issueWorkProducts.sourceTrust),
          isNotNull(issueWorkProducts.createdByRunId),
          hasInspectableWorkProductLocator(issueId),
        ),
      )
      .limit(1)
      .for("update"),
  ]);
  return documentRows.length > 0 || workProductRows.length > 0;
}

/**
 * Evidence-gate fetcher (BLO-4824 / BLO-4461). Loads the data the pure
 * evaluator needs: issue labels, the 10 most-recent comments, any recent
 * operator overrides, and any work_products. Caller supplies the description
 * (already on the existing row in the PATCH handler, no need to re-select).
 *
 * `effectiveLabelNames` overrides the labels read from the DB. A PATCH may
 * carry `labelIds` alongside the status change, and `syncIssueLabels` only runs
 * later inside the update transaction — so the stored rows are the PRE-patch
 * labels and evaluating against them applies the wrong policy. (BLO-19047)
 */
async function fetchEvidenceForIssue(
  dbOrTx: any,
  issueId: string,
  description: string | null,
  previousDescription: string | null = description,
  now: Date = new Date(),
  effectiveLabelNames: Array<{ name: string }> | null = null,
  identifier: string | null = null,
): Promise<EvidenceFetchResult> {
  const [recentComments, operatorOverrideComments, workProductRows, labelsByIssueId, descriptionHistory] = await Promise.all([
    dbOrTx
      .select({
        body: issueComments.body,
        authorAgentId: issueComments.authorAgentId,
        authorUserId: issueComments.authorUserId,
        createdAt: issueComments.createdAt,
      })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId))
      .orderBy(desc(issueComments.createdAt))
      .limit(10),
    dbOrTx
      .select({
        body: issueComments.body,
        authorAgentId: issueComments.authorAgentId,
        authorUserId: issueComments.authorUserId,
        createdAt: issueComments.createdAt,
      })
      .from(issueComments)
      .where(and(
        eq(issueComments.issueId, issueId),
        isNotNull(issueComments.authorUserId),
        isNull(issueComments.authorAgentId),
        like(issueComments.body, "evidence-gate: override %"),
        gte(issueComments.createdAt, new Date(now.getTime() - 60 * 60 * 1000)),
        lte(issueComments.createdAt, now),
      ))
      .orderBy(desc(issueComments.createdAt)),
    dbOrTx
      .select({
        type: issueWorkProducts.type,
        metadata: issueWorkProducts.metadata,
        status: issueWorkProducts.status,
        // Required by the truth probe, which trusts a `merged` claim only from
        // a webhook-stamped row. `dbOrTx` is `any` and the result is cast, so
        // the compiler cannot catch a drop here — losing this column silently
        // downgrades every PR to a confirm-with-GitHub round trip.
        sourceTrust: issueWorkProducts.sourceTrust,
      })
      .from(issueWorkProducts)
      .where(eq(issueWorkProducts.issueId, issueId)),
    labelMapForIssues(dbOrTx, [issueId]),
    dbOrTx
      .select({ description: sql<string | null>`${activityLog.details}->'_previous'->>'description'` })
      .from(activityLog)
      .where(and(
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, issueId),
        eq(activityLog.action, "issue.updated"),
        sql`${activityLog.details}->'_previous' ? 'description'`,
      ))
      .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
      .limit(EVIDENCE_DESCRIPTION_HISTORY_LIMIT),
  ]);

  const issueLabels = labelsByIssueId.get(issueId) ?? [];
  const hadPriorDoneWhenBullets = [
    previousDescription,
    ...descriptionHistory.map((row: { description: string | null }) => row.description),
  ].some((priorDescription) => countDoneWhenBullets(priorDescription ?? "") > 0);
  return {
    description,
    // Passed in by the caller, which already holds the issue row: the truth
    // probe needs it to tell a PR that owns this issue from one that merely
    // mentions it (PEN-6321). `null` disables that filter rather than
    // excluding everything.
    identifier,
    doneWhenBulletsRemoved:
      countDoneWhenBullets(description ?? "") === 0 && hadPriorDoneWhenBullets,
    labels: effectiveLabelNames ?? issueLabels.map((l: { name: string }) => ({ name: l.name })),
    comments: recentComments as EvidenceFetchResult["comments"],
    operatorOverrideComments: operatorOverrideComments as EvidenceFetchResult["operatorOverrideComments"],
    workProducts: workProductRows as EvidenceFetchResult["workProducts"],
  };
}

async function watchdogMapForIssues(dbOrTx: any, rows: IssueRow[]): Promise<Map<string, IssueWatchdogSummary>> {
  const map = new Map<string, IssueWatchdogSummary>();
  if (rows.length === 0) return map;
  const byCompany = new Map<string, string[]>();
  for (const row of rows) {
    const ids = byCompany.get(row.companyId) ?? [];
    ids.push(row.id);
    byCompany.set(row.companyId, ids);
  }
  for (const [companyId, issueIds] of byCompany.entries()) {
    for (const issueIdChunk of chunkList([...new Set(issueIds)], ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
      const watchdogRows = await dbOrTx
        .select()
        .from(issueWatchdogs)
        .where(and(
          eq(issueWatchdogs.companyId, companyId),
          inArray(issueWatchdogs.issueId, issueIdChunk),
          eq(issueWatchdogs.status, "active"),
        ));
      for (const row of watchdogRows) {
        map.set(row.issueId, summarizeIssueWatchdog(row));
      }
    }
  }
  return map;
}

// BLO-25410: NOT a lock predicate, and deliberately narrower than the terminal
// complement used by the `activeRun` hydration in `activeRunMapForIssues`. A run
// listed here marks its issue "covered" — actively being worked, so the
// blocker-attention signal is suppressed. `scheduled_retry` is excluded on
// purpose: a run parked on the retry ladder holds the lock but is not making
// progress, and treating it as coverage would hide exactly the stalled blocker
// this computation exists to surface.
//
// Enumeration is therefore the correct form here, because the two predicates
// must fail in OPPOSITE directions. The lock predicate fails toward "held" (an
// unknown status defers, and being wrong costs one deferral instead of two runs
// in one worktree). This one fails toward "not covered" (an unknown status
// raises attention, and being wrong costs a spurious nudge instead of silently
// swallowing a stuck issue). Converting it to `notInArray(TERMINAL)` would flip
// that safety direction and make every future non-terminal status suppress
// attention by default.
const BLOCKER_ATTENTION_ACTIVE_RUN_STATUSES = ["queued", "running"];
const BLOCKER_ATTENTION_ACTIVE_WAKE_STATUSES = ["queued", "deferred_issue_execution"];
const BLOCKER_ATTENTION_PENDING_INTERACTION_STATUSES = ["pending"];
const BLOCKER_ATTENTION_PENDING_APPROVAL_STATUSES = ["pending", "revision_requested"];
const BLOCKER_ATTENTION_OPEN_RECOVERY_ORIGIN_KIND = "harness_liveness_escalation";
const BLOCKER_ATTENTION_CHILD_TERMINAL_STATUSES = ["done", "cancelled"];
const PRODUCTIVITY_REVIEW_ORIGIN_KIND = "issue_productivity_review";
// Excluded from the "all children terminal?" check that gates parent wakes:
// these originKinds are system-generated by the harness itself (productivity
// reviews, liveness escalations, stranded-issue recoveries, stale active-run
// evaluations). Counting them as work-children causes false-positive parent
// wakes — see PCL-2418.
const SYSTEM_HARNESS_CHILD_ORIGIN_KINDS: string[] = [
  PRODUCTIVITY_REVIEW_ORIGIN_KIND,
  BLOCKER_ATTENTION_OPEN_RECOVERY_ORIGIN_KIND,
  "stranded_issue_recovery",
  "stale_active_run_evaluation",
];
const PRODUCTIVITY_REVIEW_TERMINAL_STATUSES = ["done", "cancelled"];
const PRODUCTIVITY_REVIEW_ACTIVITY_ACTIONS = [
  "issue.productivity_review_created",
  "issue.productivity_review_source_mutation",
  "issue.productivity_review_updated",
];

function lowTrustBoundaryIssueCondition(
  companyId: string,
  boundary: (LowTrustBoundary & { companyId: string }) | null | undefined,
) {
  if (!boundary || boundary.companyId !== companyId) return null;
  const clauses: SQL[] = [];
  const issueIds = [...new Set(boundary.issueIds ?? [])];
  const projectIds = [...new Set(boundary.projectIds ?? [])];
  if (issueIds.length > 0) clauses.push(inArray(issues.id, issueIds));
  if (projectIds.length > 0) clauses.push(inArray(issues.projectId, projectIds));
  if (boundary.rootIssueId) {
    clauses.push(sql<boolean>`
      ${issues.id} IN (
        WITH RECURSIVE descendants(id) AS (
          SELECT ${issues.id}
          FROM ${issues}
          WHERE ${issues.companyId} = ${companyId}
            AND ${issues.id} = ${boundary.rootIssueId}
          UNION
          SELECT ${issues.id}
          FROM ${issues}
          JOIN descendants ON ${issues.parentId} = descendants.id
          WHERE ${issues.companyId} = ${companyId}
        )
        SELECT id FROM descendants
      )
    `);
  }
  if (clauses.length === 0) return sql<boolean>`false`;
  return or(...clauses);
}

const BLOCKER_ATTENTION_OPEN_RECOVERY_TERMINAL_STATUSES = ["done", "cancelled"];
const BLOCKER_ATTENTION_MAX_DEPTH = 8;
const BLOCKER_ATTENTION_MAX_NODES = 2000;
const BLOCKER_ATTENTION_INVOKABLE_AGENT_STATUSES = new Set(["active", "idle", "running", "error"]);
/**
 * PEN-5105: after how long does a human-assigned blocker stop counting as attended?
 *
 * The arm below used to cover any human-assigned, non-cancelled blocker unconditionally and
 * for ever. PEN-5021 named that the "quiet direction": a false `stalled` costs one
 * adjudication and announces itself, while a false `covered` silently removes a row from
 * every attention surface. Measured on the complete live population (todo + in_progress +
 * blocked + in_review, n=394) at 2026-11-03T12:1xZ, 44 rows rested on this arm.
 *
 * 72h is chosen for INSENSITIVITY, not precision. The idle distribution is sharply bimodal
 * — 8 rows at or under 10.4h, then a 106-hour gap, then 36 rows at or over 116.6h — so every
 * threshold in (10.4h, 116.6h] selects the identical 36 rows. 24h, 48h and 72h are the same
 * answer on this data; 72h simply sits mid-gap, so ordinary drift cannot move the outcome.
 * Re-measure before re-tuning: the figures are a snapshot and live on PEN-5105, deliberately
 * not inlined here beyond the reasoning they support.
 */
const HUMAN_ASSIGNED_BLOCKER_STALE_HOURS = 72;

type IssueBlockerAttentionNode = {
  id: string;
  companyId: string;
  parentId: string | null;
  identifier: string | null;
  title: string;
  status: string;
  executionRunId?: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  parkedUntil?: Date | string | null;
  monitorNextCheckAt?: Date | null;
  monitorAttemptCount?: number | null;
  executionPolicy?: unknown;
  lastActivityAt?: Date | string | null;
};
type IssueBlockerAttentionInputNode =
  Pick<
    IssueBlockerAttentionNode,
    "id" | "companyId" | "parentId" | "identifier" | "title" | "status" | "assigneeAgentId" | "assigneeUserId"
  >
  & { executionRunId?: string | null; parkedUntil?: Date | string | null; lastActivityAt?: Date | string | null };

type IssueBlockerAttentionEdge = {
  issueId: string;
  blockerIssueId: string;
};
type IssueBlockerAttentionQueryRow = IssueBlockerAttentionNode & {
  issueId: string | null;
  blockerIssueId: string;
};
type IssueBlockerAttentionActivePathRow = {
  issueId: string | null;
};
type IssueBlockerAttentionAgentRow = {
  id: string;
  companyId: string;
  status: string;
};

function activeRunMapKey(companyId: string, runId: string) {
  return `${companyId}:${runId}`;
}

/**
 * PEN-3275: the one place a selected `heartbeat_runs` row becomes an `activeRun`.
 *
 * Two things this function exists to guarantee, neither of which is visible at a
 * call site that spreads the row:
 *
 *  1. **The response shape is an ALLOWLIST.** Every returned field is named
 *     below; nothing reaches a response by being present on the row. This is
 *     deliberately not the `...rest`-after-destructuring form, which is a
 *     denylist: under that shape any column added to the select later lands in
 *     the API response automatically, and because `activeRunMapForIssues` takes
 *     `dbOrTx: any` its `rows` are `any`, so nothing — not the parameter type
 *     here, not `tsc` — would flag it. The threat model is that the run payload
 *     must not reach a response, and an allowlist holds it for the NEXT column
 *     too, not just for `contextSnapshot`.
 *
 *     `contextSnapshot` is the live instance of that threat: it is selected only
 *     so the containment class can be derived from it, and it carries the run's
 *     wake payload and task data — a far wider surface than the single derived
 *     enum any caller needs.
 *  2. **`writeContainment` is always present**, explicitly `null` when the run is
 *     unconstrained. See the field's comment on `IssueActiveRunRow`.
 *
 * The class is READ from `readRecoveryRunWriteClass`, never re-derived here. That
 * function reads the same guard tuple `routes/approvals.ts` and `routes/issues.ts`
 * enforce against, which is what makes this field honest: a row reported as
 * `status_only` is exactly a row those guards will refuse. Deriving it from a
 * single key — `recoveryIntent`, or a generated mirror column over it — would be a
 * second, weaker derivation that goes quiet precisely where the guards still bite,
 * and a second derivation of a dispatch-affecting predicate is what cost the proxy
 * repo a production incident (PR#1876).
 */
export function toIssueActiveRunRow(
  row: Omit<IssueActiveRunRow, "writeContainment"> & {
    companyId: string;
    contextSnapshot: Record<string, unknown> | null;
  },
): IssueActiveRunRow {
  return {
    id: row.id,
    status: row.status,
    agentId: row.agentId,
    invocationSource: row.invocationSource,
    triggerDetail: row.triggerDetail,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
    lastOutputAt: row.lastOutputAt,
    lastUsefulActionAt: row.lastUsefulActionAt,
    writeContainment: readRecoveryRunWriteClass(row.contextSnapshot),
  };
}

async function activeRunMapForIssues(
  dbOrTx: any,
  issueRows: Array<Pick<IssueRow, "companyId" | "executionRunId">>,
): Promise<Map<string, IssueActiveRunRow>> {
  const map = new Map<string, IssueActiveRunRow>();
  const runIds = issueRows
    .map((row) => row.executionRunId)
    .filter((id): id is string => id != null);
  if (runIds.length === 0) return map;
  const companyIds = [...new Set(issueRows.map((row) => row.companyId))];

  for (const runIdChunk of chunkList([...new Set(runIds)], ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const rows = await dbOrTx
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        status: heartbeatRuns.status,
        agentId: heartbeatRuns.agentId,
        invocationSource: heartbeatRuns.invocationSource,
        triggerDetail: heartbeatRuns.triggerDetail,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        createdAt: heartbeatRuns.createdAt,
        lastOutputAt: heartbeatRuns.lastOutputAt,
        lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
        // PEN-3275: selected ONLY to derive `writeContainment`, and dropped by
        // `toIssueActiveRunRow` before the row is returned — it must not reach a
        // response. Deliberately NOT read from a generated mirror column: the
        // class is a 4-key guard tuple, so a single-key mirror would be a second,
        // weaker derivation (see `toIssueActiveRunRow`). The detoast cost the
        // mirror columns exist to avoid is bounded here by LIVE-RUN count rather
        // than list size — the `notInArray(status, TERMINAL)` filter below means
        // only non-terminal runs are projected, which is bounded by concurrency
        // (dozens), not by the up-to-1000-row list that names them.
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(
        and(
          inArray(heartbeatRuns.id, runIdChunk),
          inArray(heartbeatRuns.companyId, companyIds),
          // BLO-19749 / BLO-25410: `activeRun` must report exactly what
          // `checkout()` would 409 on, which is the complement of terminal — so
          // express it AS the terminal complement, not as an enumeration of the
          // holding statuses.
          //
          // `inArray(status, [...ISSUE_EXECUTION_LOCK_HOLDING_RUN_STATUSES])`
          // looks equivalent and is not. That constant is built by filtering
          // `HEARTBEAT_RUN_STATUSES`, so it can only ever list statuses inside
          // the canonical union, while `heartbeat_runs.status` is a plain `text`
          // column with no enum or check constraint — `issue-execution-lock.ts`
          // records that `error` and `adapter_failed` already occur in it
          // without being in the union. A future out-of-union status that is
          // *non-terminal* would be absent from the enumeration while
          // `runStatusHoldsIssueExecutionLock` (`!TERMINAL.has(status)`) still
          // counted it as holding, reopening the exact defect BLO-19749 closed:
          // `GET /issues/{id}` reporting `activeRun: null` on an issue whose
          // `POST /checkout` simultaneously 409s naming that run.
          //
          // The two forms agree on every status in the union, so this is a no-op
          // today and a guard against the next status added to the column.
          notInArray(heartbeatRuns.status, TERMINAL_HEARTBEAT_RUN_STATUS_VALUES),
        ),
      );

    for (const row of rows) {
      map.set(activeRunMapKey(row.companyId, row.id), toIssueActiveRunRow(row));
    }
  }
  return map;
}

/**
 * BLO-28843: batch equivalent of `getCurrentScheduledRetryForIssue`, for the
 * list projection.
 *
 * Selection and tie-break MUST stay identical to the single-issue read, because
 * the contract is that a list row's `scheduledRetryAt` equals what
 * `getIssue` returns for the same issue in the same minute: earliest
 * `scheduledRetryAt`, then `createdAt`, then `id`. The `agents` inner join is
 * carried over for the same reason — it is a row filter there, so dropping it
 * here could make the list report a retry the single read does not.
 *
 * Reads the `context_issue_id` generated stored column (migration 0079) rather
 * than re-extracting `context_snapshot ->> 'issueId'`, so this stays off the
 * per-row JSONB detoast path on a query that runs over a whole page of issues.
 */
async function scheduledRetryProjectionMapForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
): Promise<Map<string, IssueScheduledRetryProjection>> {
  const map = new Map<string, IssueScheduledRetryProjection>();
  const parkedByIssue = new Map<string, IssueParkedScheduledRetry[]>();
  const uniqueIssueIds = [...new Set(issueIds)];
  if (uniqueIssueIds.length === 0) return map;

  for (const issueIdChunk of chunkList(uniqueIssueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const rows = await dbOrTx
      .select({
        issueId: heartbeatRuns.contextIssueId,
        scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
        scheduledRetryAttempt: heartbeatRuns.scheduledRetryAttempt,
        scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
        scheduledRetryRunId: heartbeatRuns.id,
        scheduledRetryAgentId: heartbeatRuns.agentId,
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.status, "scheduled_retry"),
          inArray(heartbeatRuns.contextIssueId, issueIdChunk),
        ),
      )
      .orderBy(asc(heartbeatRuns.scheduledRetryAt), asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id));

    // Rows arrive in the single-read tie-break order, so first-seen per issue is
    // the same row `getCurrentScheduledRetryForIssue` would have returned. Later
    // rows only join the parked set.
    for (const row of rows as Array<
      { issueId: string | null; scheduledRetryRunId: string; scheduledRetryAgentId: string }
        & Omit<IssueScheduledRetryProjection, "scheduledRetryRunId" | "scheduledRetryAgentId" | "scheduledRetryParkedRuns">
    >) {
      if (!row.issueId) continue;
      const parked: IssueParkedScheduledRetry = {
        runId: row.scheduledRetryRunId,
        agentId: row.scheduledRetryAgentId,
        scheduledRetryAt: row.scheduledRetryAt ?? null,
        scheduledRetryReason: row.scheduledRetryReason ?? null,
      };
      const seen = parkedByIssue.get(row.issueId);
      if (seen) {
        seen.push(parked);
        continue;
      }
      const parkedRuns = [parked];
      parkedByIssue.set(row.issueId, parkedRuns);
      map.set(row.issueId, {
        scheduledRetryAt: row.scheduledRetryAt ?? null,
        scheduledRetryReason: row.scheduledRetryReason ?? null,
        scheduledRetryAttempt: row.scheduledRetryAttempt ?? null,
        scheduledRetryRunId: row.scheduledRetryRunId ?? null,
        scheduledRetryAgentId: row.scheduledRetryAgentId ?? null,
        scheduledRetryParkedRuns: parkedRuns,
      });
    }
  }
  return map;
}

async function liveDescendantCountMapForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
): Promise<Map<string, number>> {
  const uniqueIssueIds = [...new Set(issueIds)];
  const map = new Map<string, number>();
  if (uniqueIssueIds.length === 0) return map;

  for (const issueIdChunk of chunkList(uniqueIssueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const targetRows = issueIdChunk.map((issueId) => sql`(${issueId}::uuid)`);
    const rows = await dbOrTx.execute(sql<{
      issueId: string;
      liveDescendantCount: number;
    }>`
      WITH RECURSIVE
        target_issues(issue_id) AS (
          VALUES ${sql.join(targetRows, sql`, `)}
        ),
        live_issues(live_issue_id, parent_id) AS (
          SELECT DISTINCT live_issue.id, live_issue.parent_id
          FROM issues live_issue
          JOIN heartbeat_runs live_run ON live_run.id = live_issue.execution_run_id
          WHERE live_issue.company_id = ${companyId}
            AND live_issue.hidden_at IS NULL
            AND live_issue.harness_kind IS NULL
            AND live_run.company_id = ${companyId}
            AND live_run.status IN ('queued', 'running')
          UNION
          SELECT DISTINCT live_issue.id, live_issue.parent_id
          FROM heartbeat_runs live_run
          JOIN issues live_issue ON live_issue.id::text = (live_run.context_snapshot ->> 'issueId')
          WHERE live_issue.company_id = ${companyId}
            AND live_issue.hidden_at IS NULL
            AND live_issue.harness_kind IS NULL
            AND live_run.company_id = ${companyId}
            AND live_run.status IN ('queued', 'running')
        ),
        live_ancestors(live_issue_id, ancestor_id, next_parent_id, visited_issue_ids) AS (
          SELECT live_issues.live_issue_id, parent.id, parent.parent_id, ARRAY[live_issues.live_issue_id, parent.id]
          FROM live_issues
          JOIN issues parent ON parent.id = live_issues.parent_id
          WHERE parent.company_id = ${companyId}
            AND parent.hidden_at IS NULL
            AND parent.harness_kind IS NULL
          UNION ALL
          SELECT
            live_ancestors.live_issue_id,
            parent.id,
            parent.parent_id,
            live_ancestors.visited_issue_ids || parent.id
          FROM live_ancestors
          JOIN issues parent ON parent.id = live_ancestors.next_parent_id
          WHERE parent.company_id = ${companyId}
            AND parent.hidden_at IS NULL
            AND parent.harness_kind IS NULL
            AND NOT parent.id = ANY(live_ancestors.visited_issue_ids)
        )
      SELECT
        live_ancestors.ancestor_id::text AS "issueId",
        count(DISTINCT live_ancestors.live_issue_id)::int AS "liveDescendantCount"
      FROM live_ancestors
      JOIN target_issues ON target_issues.issue_id = live_ancestors.ancestor_id
      WHERE live_ancestors.ancestor_id <> live_ancestors.live_issue_id
      GROUP BY live_ancestors.ancestor_id
    `);

    const resultRows = Array.isArray(rows) ? rows : Array.from(rows as Iterable<unknown>);
    for (const row of resultRows) {
      if (typeof row !== "object" || row === null) continue;
      const issueId = (row as { issueId?: unknown }).issueId;
      const liveDescendantCount = (row as { liveDescendantCount?: unknown }).liveDescendantCount;
      if (typeof issueId !== "string") continue;
      const count = typeof liveDescendantCount === "number"
        ? liveDescendantCount
        : Number(liveDescendantCount);
      if (Number.isFinite(count)) map.set(issueId, count);
    }
  }

  return map;
}

function createIssueBlockerAttention(input: Partial<IssueBlockerAttention> = {}): IssueBlockerAttention {
  return {
    state: input.state ?? "none",
    reason: input.reason ?? null,
    unresolvedBlockerCount: input.unresolvedBlockerCount ?? 0,
    coveredBlockerCount: input.coveredBlockerCount ?? 0,
    stalledBlockerCount: input.stalledBlockerCount ?? 0,
    attentionBlockerCount: input.attentionBlockerCount ?? 0,
    sampleBlockerIdentifier: input.sampleBlockerIdentifier ?? null,
    sampleStalledBlockerIdentifier: input.sampleStalledBlockerIdentifier ?? null,
    // PEN-5105: always present, never omitted. This codebase has repeatedly paid for
    // optional observational fields whose absence reads as a legitimate zero on an older
    // deployment (`descriptionTruncated`, `scheduledRetryAt`, `writeContainment`), which
    // is always the fail-open direction. Emit 0/null explicitly instead.
    humanAssignedCoveredBlockerCount: input.humanAssignedCoveredBlockerCount ?? 0,
    oldestHumanAssignedCoveredIdleHours: input.oldestHumanAssignedCoveredIdleHours ?? null,
  };
}

function blockerSampleIdentifier(node: IssueBlockerAttentionNode | null | undefined) {
  return node?.identifier ?? node?.id ?? null;
}

function appendBlockerAttentionEdges(
  edgesByIssueId: Map<string, IssueBlockerAttentionEdge[]>,
  rows: IssueBlockerAttentionEdge[],
) {
  for (const row of rows) {
    const existing = edgesByIssueId.get(row.issueId) ?? [];
    if (!existing.some((edge) => edge.blockerIssueId === row.blockerIssueId)) {
      existing.push(row);
      edgesByIssueId.set(row.issueId, existing);
    }
  }
}

type IssueRelationSummaryRow = {
  relatedId: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  parkedUntil: Date | null;
};

function summarizeIssueRelationRow(row: IssueRelationSummaryRow): IssueRelationIssueSummary {
  return {
    id: row.relatedId,
    identifier: row.identifier,
    title: row.title,
    status: row.status as IssueRelationIssueSummary["status"],
    priority: row.priority as IssueRelationIssueSummary["priority"],
    assigneeAgentId: row.assigneeAgentId,
    assigneeUserId: row.assigneeUserId,
    // PEN-5782: always emitted by this summarizer, `null` when unparked. Every query
    // feeding it selects the column, so the key is never absent here — which is what
    // lets a caller treat absence as "this surface did not ask" rather than "not parked".
    parkedUntil: row.parkedUntil ?? null,
  };
}

export function collectTerminalBlockers<T extends { status: string }>(
  rootId: string,
  nodesById: ReadonlyMap<string, T>,
  edgesByIssueId: ReadonlyMap<string, readonly string[]>,
): T[] {
  // `seen` is shared, never copied: a copy re-walks a shared blocker once per path (BLO-66844).
  const seen = new Set<string>();
  const walk = (issueId: string): T[] => {
    if (seen.has(issueId)) return [];
    const node = nodesById.get(issueId);
    if (!node || node.status === "done") return [];
    seen.add(issueId);
    const downstreamIds = edgesByIssueId.get(issueId) ?? [];
    if (downstreamIds.length === 0) return [node];
    return downstreamIds.flatMap(walk);
  };
  return walk(rootId);
}

async function terminalExplicitBlockersByRoot(
  companyId: string,
  roots: IssueRelationIssueSummary[],
  dbOrTx: DbReader,
): Promise<Map<string, IssueRelationIssueSummary[]>> {
  const rootIds = [...new Set(roots.map((root) => root.id))];
  const terminalByRoot = new Map<string, IssueRelationIssueSummary[]>();
  if (rootIds.length === 0) return terminalByRoot;

  const nodesById = new Map<string, IssueRelationIssueSummary>();
  const edgesByIssueId = new Map<string, string[]>();
  for (const root of roots) nodesById.set(root.id, root);

  let frontier = rootIds;
  for (let depth = 0; frontier.length > 0 && depth < BLOCKER_ATTENTION_MAX_DEPTH; depth += 1) {
    const nextFrontier = new Set<string>();
    for (const chunk of chunkList([...new Set(frontier)], ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
      const rows = await dbOrTx
        .select({
          currentIssueId: issueRelations.relatedIssueId,
          relatedId: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          priority: issues.priority,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          parkedUntil: issues.parkedUntil,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.issueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            eq(issueRelations.type, "blocks"),
            inArray(issueRelations.relatedIssueId, chunk),
            eq(issues.companyId, companyId),
            ne(issues.status, "done"),
          ),
        );

      for (const row of rows) {
        const existingEdges = edgesByIssueId.get(row.currentIssueId) ?? [];
        if (!existingEdges.includes(row.relatedId)) {
          existingEdges.push(row.relatedId);
          edgesByIssueId.set(row.currentIssueId, existingEdges);
        }
        if (!nodesById.has(row.relatedId)) {
          nodesById.set(row.relatedId, summarizeIssueRelationRow(row));
          nextFrontier.add(row.relatedId);
        }
      }
    }

    if (nodesById.size > BLOCKER_ATTENTION_MAX_NODES) break;
    frontier = [...nextFrontier];
  }

  for (const rootId of rootIds) {
    const deduped = new Map<string, IssueRelationIssueSummary>();
    for (const blocker of collectTerminalBlockers(rootId, nodesById, edgesByIssueId)) {
      if (blocker.id !== rootId) deduped.set(blocker.id, blocker);
    }
    if (deduped.size > 0) {
      terminalByRoot.set(rootId, [...deduped.values()].sort((a, b) => a.title.localeCompare(b.title)));
    }
  }

  return terminalByRoot;
}

function readProductivityReviewTrigger(value: unknown): IssueProductivityReviewTrigger | null {
  if (typeof value !== "string") return null;
  return ISSUE_PRODUCTIVITY_REVIEW_TRIGGERS.includes(value as IssueProductivityReviewTrigger)
    ? (value as IssueProductivityReviewTrigger)
    : null;
}

function readProductivityReviewStreak(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

async function listIssueProductivityReviewMap(
  dbOrTx: any,
  companyId: string,
  sourceIssueIds: string[],
): Promise<Map<string, IssueProductivityReview>> {
  const map = new Map<string, IssueProductivityReview>();
  if (sourceIssueIds.length === 0) return map;

  const reviewRows: Array<{
    sourceIssueId: string | null;
    reviewIssueId: string;
    reviewIdentifier: string | null;
    status: string;
    priority: string;
    createdAt: Date;
    updatedAt: Date;
  }> = [];
  for (const chunk of chunkList([...new Set(sourceIssueIds)], ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const rows = await dbOrTx
      .select({
        sourceIssueId: issues.originId,
        reviewIssueId: issues.id,
        reviewIdentifier: issues.identifier,
        status: issues.status,
        priority: issues.priority,
        createdAt: issues.createdAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, PRODUCTIVITY_REVIEW_ORIGIN_KIND),
          inArray(issues.originId, chunk),
          visibleIssueCondition(),
          notInArray(issues.status, PRODUCTIVITY_REVIEW_TERMINAL_STATUSES),
        ),
      )
      .orderBy(desc(issues.createdAt), desc(issues.id));
    reviewRows.push(...rows);
  }

  if (reviewRows.length === 0) return map;

  const reviewIssueIds = reviewRows.map((row) => row.reviewIssueId);
  const triggerByReviewIssueId = new Map<
    string,
    { trigger: IssueProductivityReviewTrigger | null; noCommentStreak: number | null }
  >();
  for (const chunk of chunkList(reviewIssueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const detailRows = await dbOrTx
      .select({
        entityId: activityLog.entityId,
        details: activityLog.details,
        createdAt: activityLog.createdAt,
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          inArray(activityLog.entityId, chunk),
          inArray(activityLog.action, PRODUCTIVITY_REVIEW_ACTIVITY_ACTIONS),
        ),
      )
      .orderBy(desc(activityLog.createdAt));
    for (const row of detailRows as Array<{
      entityId: string;
      details: Record<string, unknown> | null;
      createdAt: Date;
    }>) {
      if (triggerByReviewIssueId.has(row.entityId)) continue;
      triggerByReviewIssueId.set(row.entityId, {
        trigger: readProductivityReviewTrigger(row.details?.trigger),
        noCommentStreak: readProductivityReviewStreak(row.details?.noCommentStreak),
      });
    }
  }

  for (const row of reviewRows) {
    if (!row.sourceIssueId) continue;
    if (map.has(row.sourceIssueId)) continue;
    const detail = triggerByReviewIssueId.get(row.reviewIssueId);
    map.set(row.sourceIssueId, {
      reviewIssueId: row.reviewIssueId,
      reviewIdentifier: row.reviewIdentifier,
      status: row.status as IssueProductivityReview["status"],
      priority: row.priority as IssueProductivityReview["priority"],
      trigger: detail?.trigger ?? null,
      noCommentStreak: detail?.noCommentStreak ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  return map;
}

/**
 * Is this blocker's assignee an agent that can actually be invoked?
 *
 * `BLOCKER_ATTENTION_INVOKABLE_AGENT_STATUSES` exists so that a blocker owned by a
 * `paused`/`terminated`/foreign-company agent is not read as attended: nothing will come
 * back to it. Extracted from the leaf arm below so the park term and the leaf arm share one
 * statement of "invokable" rather than two that can drift.
 */
function hasInvokableBlockerAssignee(
  assigneeAgentId: string | null | undefined,
  agentsById: Map<string, IssueBlockerAttentionAgentRow>,
  companyId: string,
): boolean {
  if (!assigneeAgentId) return false;
  const assignee = agentsById.get(assigneeAgentId);
  if (!assignee || assignee.companyId !== companyId) return false;
  return BLOCKER_ATTENTION_INVOKABLE_AGENT_STATUSES.has(assignee.status);
}

/**
 * Does a deliberate park on this blocker amount to an ATTENDED wait?
 *
 * PEN-5021. The `in_review` arm's `hasWaitingPath` read a blocker's run, its human assignee
 * and its monitor, but never its park — so a blocker that had been deliberately stood down,
 * with a release wake already owed to it, was classified `stalled` exactly like one nobody
 * had touched. Measured twice in one sweep (PEN-4969 via PEN-4874, PEN-4931 via PEN-4656)
 * and five times across three sweeps, always `in_review`, always with the same missing term.
 * Each false `stalled` mints a `severity: "high"` attention item asking a human to pick an
 * owner for work that is already owned.
 *
 * The conjuncts are exactly the ones that make the park produce a wake that lands, because
 * "attended" here means "something will come back to it", not "someone wrote a date on it":
 *
 *  - `isDeliberateParkActive` — the deadline is in the future. This is NOT restated here;
 *    `services/issue-park-expiry.ts` is the documented single owner of the live-park
 *    reading and names the three sites that once hand-copied it and drifted (BLO-27912,
 *    BLO-22660). This is the fourth caller, not a fourth copy. A lapsed or unparseable
 *    deadline reads as not-parked, so suppression expires on its own.
 *  - `isIssueParkExpiryWakeStatus` — the sweep wakes `backlog`/`todo`/`in_progress`/
 *    `in_review` only. It was redundant while the only call site sat inside the `in_review`
 *    arm, and was kept anyway so the predicate stated the whole condition under which a park
 *    owes a wake rather than half of it. At the terminal call site added by PEN-6800 it is
 *    LOAD-BEARING: it is the conjunct that keeps `blocked` — deliberately absent from
 *    `ISSUE_PARK_EXPIRY_WAKE_STATUSES` (PEN-5291) — reading hard attention there. Stating
 *    the whole condition is what let that second call site be added without re-deriving it.
 *  - an agent to wake, and no human assignee — `issueParkOwesReleaseWake` requires both,
 *    because `enqueueWakeup` takes an agent id and a park on a human-assigned row is a note
 *    to a person rather than a schedulable wake. Human-assigned blockers already reach
 *    `covered` by their own arm above.
 *  - **and that agent must be invokable.** `issueParkOwesReleaseWake` does not check this,
 *    because it decides whether to ENQUEUE a wake; this decides whether the wake will be
 *    SERVED. A park whose assignee is paused, terminated or in another company is owed a
 *    wake that no runnable agent can take, so it is not attendance.
 *
 * TWO call sites (PEN-6800), and the second is placed where the hazard that scoped the first
 * cannot arise.
 *
 * PEN-5021 shipped this term inside the `in_review` arm only, on the honest ground that all
 * five instances measured then were `in_review`. Eight have since arrived and NONE of them
 * is `in_review`. A blocker that is parked, agent-assigned, invokable and genuinely owed a
 * release wake, but on `todo` or `in_progress`, matched no arm in `classifyPath`, fell to
 * the terminal `unattended()` and minted the same false `severity: "high"` operator item
 * this predicate exists to prevent — the identical defect arriving on a different status.
 * Scope-to-the-evidence was not wrong; it has to be revisited when the evidence arrives, and
 * nothing wakes the author when it does.
 *
 * ⛔ The remedy is NOT a hoist, and PEN-5021's warning still stands verbatim against one: a
 * status-agnostic placement short-circuits ahead of the `backlog` arm, the downstream
 * recursion and the leaf invokability check, which could turn `needs_attention` into
 * `covered` and, worse, stop the walk before a hard-attention item deeper in the chain was
 * ever reached. That quiet direction remains the more expensive of the two.
 *
 * The second call site is the TERMINAL `unattended()` in `classifyPath`, which retires that
 * hazard BY CONSTRUCTION rather than by argument. The `if (downstream.length > 0)` block
 * returns on every one of its three branches (`hardAttention`, `stalledEntry`, all-covered),
 * so the terminal return is reachable ONLY when `downstream.length === 0`: the walk is
 * already exhausted and there is nothing left to mask. It also sits BELOW the leaf
 * invokability arm, so a park owned by a paused, terminated or foreign-company agent is
 * refused twice.
 *
 * It cannot mask a stale human-assigned `stalled` verdict either, and that is structural
 * rather than lucky: `humanAssignedStale` is set only when `assigneeUserId` is present, this
 * predicate returns false on exactly that, and the PEN-5105 arm above only reaches `stale`
 * when no park is live. The two can never both hold.
 *
 * ⛔ `backlog` is deliberately NOT covered by this change. It IS in
 * `ISSUE_PARK_EXPIRY_WAKE_STATUSES`, so the term would be semantically right there — but the
 * `backlog && assigneeAgentId` arm returns AHEAD of the recursion, so consulting the term at
 * THAT arm buys the masking hazard back on the one status where it is still open. A
 * `backlog` blocker therefore reaches the terminal site only when it has no agent assignee,
 * where the invokability conjunct refuses it anyway. Widening to that arm needs its own
 * evidence and its own row.
 */
function hasLiveDeliberateParkWakePath(
  node: Pick<IssueBlockerAttentionNode, "status" | "assigneeAgentId" | "assigneeUserId" | "parkedUntil">,
  nowMs: number,
  agentsById: Map<string, IssueBlockerAttentionAgentRow>,
  companyId: string,
): boolean {
  if (!isIssueParkExpiryWakeStatus(node.status)) return false;
  if (node.assigneeUserId) return false;
  if (!hasInvokableBlockerAssignee(node.assigneeAgentId, agentsById, companyId)) return false;
  return isDeliberateParkActive(node.parkedUntil, nowMs);
}

/**
 * PEN-5105. Idle hours of a blocker against `issues.last_activity_at`.
 *
 * This GATES the staleness conjunct on the `assigneeUserId` arm, and also feeds the
 * `oldestHumanAssignedCoveredIdleHours` observation. See
 * `IssueBlockerAttention.oldestHumanAssignedCoveredIdleHours` for why this column is the
 * right clock despite being the wrong one for `heartbeat.ts`: migration 0076 maintains it
 * as a union over row writes and comments, so a FRESH value proves nothing about human
 * attendance, while a STALE one proves nothing touched the row at all. Un-covering only
 * ever acts on the stale side, so the only error direction is under-reporting staleness,
 * which leaves the blocker `covered` -- toward today's behaviour, never toward the flood.
 *
 * Returns `null` for a missing or unparseable timestamp, and clamps negatives to 0 so a
 * clock-skewed row reads "just touched" rather than negative-idle. Both are the
 * conservative reading: `null` and 0 are the values least likely to argue for un-covering.
 */
function blockerIdleHours(
  node: Pick<IssueBlockerAttentionNode, "lastActivityAt">,
  nowMs: number,
): number | null {
  const raw = node.lastActivityAt;
  if (!raw) return null;
  const ms = raw instanceof Date ? raw.getTime() : new Date(raw).getTime();
  if (Number.isNaN(ms)) return null;
  return Math.max(0, (nowMs - ms) / 3_600_000);
}

function hasValidBlockerMonitor(node: Pick<IssueBlockerAttentionNode, "monitorNextCheckAt" | "monitorAttemptCount" | "executionPolicy">): boolean {
  const nextCheckAt = node.monitorNextCheckAt;
  if (!nextCheckAt) return false;
  const nextCheckAtMs = nextCheckAt instanceof Date ? nextCheckAt.getTime() : new Date(nextCheckAt).getTime();
  if (Number.isNaN(nextCheckAtMs) || nextCheckAtMs <= Date.now()) return false;

  const policy = node.executionPolicy as Record<string, unknown> | null | undefined;
  const policyMonitor = policy?.monitor as Record<string, unknown> | null | undefined;

  const timeoutAtRaw = policyMonitor?.timeoutAt;
  if (timeoutAtRaw != null) {
    const timeoutAtMs = new Date(timeoutAtRaw as string | Date).getTime();
    if (!Number.isNaN(timeoutAtMs) && timeoutAtMs <= Date.now()) return false;
  }

  const maxAttempts = typeof policyMonitor?.maxAttempts === "number" && policyMonitor.maxAttempts > 0
    ? policyMonitor.maxAttempts
    : null;
  if (maxAttempts !== null) {
    const attemptCount = node.monitorAttemptCount ?? 0;
    if (attemptCount >= maxAttempts) return false;
  }

  return true;
}

async function listIssueBlockerAttentionMap(
  dbOrTx: any,
  companyId: string,
  issueRows: IssueBlockerAttentionInputNode[],
): Promise<Map<string, IssueBlockerAttention>> {
  const companyIssueRows = issueRows.filter((row) => row.companyId === companyId);
  const dependencyReadinessMap = await listIssueDependencyReadinessMap(
    dbOrTx,
    companyId,
    companyIssueRows.map((row) => row.id),
  );
  const roots = companyIssueRows.filter((row) =>
    !BLOCKER_ATTENTION_CHILD_TERMINAL_STATUSES.includes(row.status) &&
    (row.status === "blocked" || (dependencyReadinessMap.get(row.id)?.unresolvedBlockerCount ?? 0) > 0),
  );
  const rootIds = new Set(roots.map((root) => root.id));
  const attentionMap = new Map<string, IssueBlockerAttention>();
  for (const row of issueRows) {
    if (!rootIds.has(row.id)) {
      attentionMap.set(row.id, createIssueBlockerAttention());
    }
  }
  if (roots.length === 0) return attentionMap;

  const nodesById = new Map<string, IssueBlockerAttentionNode>();
  const edgesByIssueId = new Map<string, IssueBlockerAttentionEdge[]>();
  for (const root of roots) nodesById.set(root.id, { ...root });

  // Query the union of each breadth-first layer once, but retain independent
  // visited sets and truncation state for every root. This keeps the batched
  // query shape without letting one oversized graph invalidate unrelated
  // roots in the same list page.
  const nodeIdsByRoot = new Map(roots.map((root) => [root.id, new Set([root.id])]));
  const queriedNodeIds = new Set<string>();
  const truncatedRootIds = new Set<string>();
  let frontierByRoot = new Map(roots.map((root) => [root.id, new Set([root.id])]));
  for (let depth = 0; frontierByRoot.size > 0 && depth < BLOCKER_ATTENTION_MAX_DEPTH; depth += 1) {
    const frontier = [...new Set([...frontierByRoot.values()].flatMap((nodeIds) => [...nodeIds]))].filter(
      (nodeId) => !queriedNodeIds.has(nodeId),
    );

    for (const chunk of chunkList(frontier, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
      const explicitBlockerRowsPromise: Promise<IssueBlockerAttentionQueryRow[]> = dbOrTx
        .select({
          issueId: issueRelations.relatedIssueId,
          blockerIssueId: issues.id,
          id: issues.id,
          companyId: issues.companyId,
          parentId: issues.parentId,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          executionRunId: issues.executionRunId,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          parkedUntil: issues.parkedUntil,
          monitorNextCheckAt: issues.monitorNextCheckAt,
          monitorAttemptCount: issues.monitorAttemptCount,
          executionPolicy: issues.executionPolicy,
          lastActivityAt: issues.lastActivityAt,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.issueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            eq(issueRelations.type, "blocks"),
            inArray(issueRelations.relatedIssueId, chunk),
            eq(issues.companyId, companyId),
            ne(issues.status, "done"),
          ),
        );
      const childRowsPromise: Promise<IssueBlockerAttentionQueryRow[]> = dbOrTx
        .select({
          issueId: issues.parentId,
          blockerIssueId: issues.id,
          id: issues.id,
          companyId: issues.companyId,
          parentId: issues.parentId,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          executionRunId: issues.executionRunId,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          parkedUntil: issues.parkedUntil,
          monitorNextCheckAt: issues.monitorNextCheckAt,
          monitorAttemptCount: issues.monitorAttemptCount,
          executionPolicy: issues.executionPolicy,
          lastActivityAt: issues.lastActivityAt,
        })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            inArray(issues.parentId, chunk),
            notInArray(issues.status, BLOCKER_ATTENTION_CHILD_TERMINAL_STATUSES),
          ),
        );
      const [explicitBlockerRows, childRows] = await Promise.all([
        explicitBlockerRowsPromise,
        childRowsPromise,
      ]);
      for (const nodeId of chunk) queriedNodeIds.add(nodeId);

      appendBlockerAttentionEdges(edgesByIssueId, [
        ...explicitBlockerRows
          .filter((row): row is IssueBlockerAttentionQueryRow & { issueId: string } => row.issueId !== null)
          .map((row) => ({ issueId: row.issueId, blockerIssueId: row.blockerIssueId })),
        ...childRows
          .filter((row): row is IssueBlockerAttentionQueryRow & { issueId: string } => row.issueId !== null)
          .map((row) => ({ issueId: row.issueId, blockerIssueId: row.blockerIssueId })),
      ]);

      for (const row of [...explicitBlockerRows, ...childRows]) {
        if (!row.issueId || nodesById.has(row.blockerIssueId)) continue;
        nodesById.set(row.blockerIssueId, {
          id: row.blockerIssueId,
          companyId: row.companyId,
          parentId: row.parentId,
          identifier: row.identifier,
          title: row.title,
          status: row.status,
          executionRunId: row.executionRunId,
          assigneeAgentId: row.assigneeAgentId,
          assigneeUserId: row.assigneeUserId,
          parkedUntil: row.parkedUntil,
          monitorNextCheckAt: row.monitorNextCheckAt,
          monitorAttemptCount: row.monitorAttemptCount,
          executionPolicy: row.executionPolicy,
          lastActivityAt: row.lastActivityAt,
        });
      }
    }

    const nextFrontierByRoot = new Map<string, Set<string>>();
    for (const [rootId, rootFrontier] of frontierByRoot) {
      const rootNodeIds = nodeIdsByRoot.get(rootId)!;
      const nextRootFrontier = new Set<string>();
      let rootTruncated = false;
      for (const nodeId of rootFrontier) {
        for (const edge of edgesByIssueId.get(nodeId) ?? []) {
          if (rootNodeIds.has(edge.blockerIssueId)) continue;
          rootNodeIds.add(edge.blockerIssueId);
          if (rootNodeIds.size > BLOCKER_ATTENTION_MAX_NODES) {
            truncatedRootIds.add(rootId);
            rootTruncated = true;
            break;
          }
          nextRootFrontier.add(edge.blockerIssueId);
        }
        if (rootTruncated) break;
      }
      if (!rootTruncated && nextRootFrontier.size > 0) {
        nextFrontierByRoot.set(rootId, nextRootFrontier);
      }
    }
    frontierByRoot = nextFrontierByRoot;
  }
  // Depth-limit boundary (documented design tradeoff, not a classification bug).
  // The loop above queries hop-distances 0..MAX_DEPTH-1 fully but only *discovers*
  // the MAX_DEPTH layer — it never loads those nodes' edges. Any root still
  // holding distance-MAX_DEPTH nodes in its frontier is conservatively marked
  // truncated -> needs_attention, even when such a node is a terminating leaf
  // that would otherwise classify as covered. This is safe-direction (surfaces to
  // a human rather than hiding) and deterministic; it cannot cause the batched
  // whole-page false-positive the per-root tracking fixed. If MAX_DEPTH is meant
  // to be an inclusive hop bound (chains exactly MAX_DEPTH deep must classify
  // fully), query the discovered final layer instead — and apply the same change
  // to the single-root twin `terminalExplicitBlockersByRoot`, which shares this
  // discover-but-don't-query last layer.
  for (const rootId of frontierByRoot.keys()) truncatedRootIds.add(rootId);

  const nodeIds = [...nodesById.keys()];
  // One clock for the whole evaluation: a park that lapses mid-traversal must not classify
  // one root differently from another in the same page.
  const blockerAttentionNowMs = Date.now();
  const activeIssueIds = new Set<string>();
  const agentIds = new Set<string>();
  const issueIdByExecutionRunId = new Map<string, string>();
  for (const node of nodesById.values()) {
    if (node.assigneeAgentId) agentIds.add(node.assigneeAgentId);
    if (node.executionRunId) issueIdByExecutionRunId.set(node.executionRunId, node.id);
  }

  for (const chunk of chunkList([...issueIdByExecutionRunId.keys()], ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const runRows: Array<{ id: string }> = await dbOrTx
      .select({
        id: heartbeatRuns.id,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, BLOCKER_ATTENTION_ACTIVE_RUN_STATUSES),
          inArray(heartbeatRuns.id, chunk),
        ),
      );

    for (const row of runRows) {
      const issueId = issueIdByExecutionRunId.get(row.id);
      if (issueId) activeIssueIds.add(issueId);
    }
  }

  for (const chunk of chunkList(nodeIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const wakeRowsPromise: Promise<IssueBlockerAttentionActivePathRow[]> = dbOrTx
      .select({
        issueId: sql<string | null>`${agentWakeupRequests.payload} ->> 'issueId'`,
      })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          inArray(agentWakeupRequests.status, BLOCKER_ATTENTION_ACTIVE_WAKE_STATUSES),
          sql`${agentWakeupRequests.runId} is null`,
          inArray(sql<string>`${agentWakeupRequests.payload} ->> 'issueId'`, chunk),
        ),
      );
    const wakeRows = await wakeRowsPromise;
    for (const row of wakeRows) {
      if (row.issueId) activeIssueIds.add(row.issueId);
    }
  }

  const explicitWaitCandidateIds = [...nodesById.values()]
    .filter((node) => node.status !== "done")
    .map((node) => node.id);
  const explicitWaitingIssueIds = new Set<string>();
  if (explicitWaitCandidateIds.length > 0) {
    for (const chunk of chunkList(explicitWaitCandidateIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
      const interactionRows: Array<{ issueId: string }> = await dbOrTx
        .select({ issueId: issueThreadInteractions.issueId })
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, companyId),
            inArray(issueThreadInteractions.status, BLOCKER_ATTENTION_PENDING_INTERACTION_STATUSES),
            inArray(issueThreadInteractions.issueId, chunk),
          ),
        );
      for (const row of interactionRows) explicitWaitingIssueIds.add(row.issueId);

      const approvalRows: Array<{ issueId: string }> = await dbOrTx
        .select({ issueId: issueApprovals.issueId })
        .from(issueApprovals)
        .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
        .where(
          and(
            eq(issueApprovals.companyId, companyId),
            inArray(approvals.status, BLOCKER_ATTENTION_PENDING_APPROVAL_STATUSES),
            inArray(issueApprovals.issueId, chunk),
          ),
        );
      for (const row of approvalRows) explicitWaitingIssueIds.add(row.issueId);
    }

    // Recovery rows are intentionally company-wide: a liveness escalation for
    // the same leaf blocker represents an active waiting path even when that
    // blocker is reached through another blocked graph.
    const recoveryRows: Array<{ id: string; originId: string | null }> = await dbOrTx
      .select({ id: issues.id, originId: issues.originId })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, BLOCKER_ATTENTION_OPEN_RECOVERY_ORIGIN_KIND),
          visibleIssueCondition(),
          notInArray(issues.status, BLOCKER_ATTENTION_OPEN_RECOVERY_TERMINAL_STATUSES),
        ),
      );
    for (const row of recoveryRows) {
      const parsed = parseIssueGraphLivenessIncidentKey(row.originId);
      if (!parsed || parsed.companyId !== companyId) continue;
      explicitWaitingIssueIds.add(row.id);
      explicitWaitingIssueIds.add(parsed.issueId);
      explicitWaitingIssueIds.add(parsed.leafIssueId);
    }

    const recoveryActionRows: Array<{ sourceIssueId: string }> = await dbOrTx
      .select({ sourceIssueId: issueRecoveryActions.sourceIssueId })
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          // BLO-30528: `escalated` is wake-exhausted, so it is no waiting path; counting it
          // as `covered` hid dependents in an undrainable queue. Same set as BLO-21523.
          inArray(issueRecoveryActions.status, [...BLOCKED_AUTO_RESUME_SUPPRESSING_RECOVERY_ACTION_STATUSES]),
          inArray(issueRecoveryActions.sourceIssueId, explicitWaitCandidateIds),
        ),
      );
    for (const row of recoveryActionRows) explicitWaitingIssueIds.add(row.sourceIssueId);
  }

  const agentRows: IssueBlockerAttentionAgentRow[] = agentIds.size > 0
    ? await dbOrTx
        .select({
          id: agents.id,
          companyId: agents.companyId,
          status: agents.status,
        })
        .from(agents)
        .where(and(eq(agents.companyId, companyId), inArray(agents.id, [...agentIds])))
    : [];
  const agentsById = new Map(agentRows.map((agent) => [agent.id, agent]));

  type PathClassification = {
    covered: boolean;
    stalled: boolean;
    sampleBlockerIdentifier: string | null;
    sampleStalledBlockerIdentifier: string | null;
    /**
     * PEN-5105, OBSERVATION ONLY -- this flag gates no verdict. Does this path's `covered`
     * verdict DEPEND on the human-assigned arm below -- here, or anywhere in the covered
     * subtree the recursion walked to reach it?
     *
     * Propagated rather than read off the top-level blocker, because PEN-5021's sweep
     * established the covering verdict can originate a level deeper and be carried up by
     * the recursion; attributing it from the root's own `blockedBy` misattributes it. This
     * mirrors how `sampleStalledBlockerIdentifier` already propagates.
     *
     * Optional because only two sites ever set it: the arm itself, and the recursion's
     * all-covered branch. Every other return is a different arm and is legitimately absent.
     */
    humanAssignedCovered?: boolean;
    /**
     * PEN-5105, observation. The STALEST idle span (hours) among the human-assigned
     * covered nodes on this path -- `max`, not `min` or mean, because the path's covered
     * verdict collapses as soon as ANY node in it stops covering. The stalest node is
     * therefore the one that decides the lowest threshold at which this path would flip.
     */
    humanAssignedIdleHours?: number | null;
  };
  const classifyPath = (
    nodeId: string,
    seen: Set<string>,
    results: Map<string, PathClassification>,
    rootNodeIds: Set<string>,
    rootTraversalTruncated: boolean,
  ): PathClassification => {
    const sample = blockerSampleIdentifier(nodesById.get(nodeId));
    if (rootTraversalTruncated || !rootNodeIds.has(nodeId) || seen.has(nodeId)) {
      return { covered: false, stalled: false, sampleBlockerIdentifier: sample, sampleStalledBlockerIdentifier: null };
    }
    // Once per row per root, not once per dependency path (BLO-66844). A memoized hard verdict may
    // carry another path's two samples. Neither reaches the output: the blocker sample comes from
    // the first hard edge, before which every memoized row is path-independent, and the stalled
    // sample is the first stalled leaf in depth-first order, which skipping a revisit keeps.
    let result = results.get(nodeId);
    if (!result) {
      result = classifyRow(nodeId, seen, results, rootNodeIds, rootTraversalTruncated);
      results.set(nodeId, result);
    }
    return result;
  };
  const classifyRow = (
    nodeId: string,
    seen: Set<string>,
    results: Map<string, PathClassification>,
    rootNodeIds: Set<string>,
    rootTraversalTruncated: boolean,
  ): PathClassification => {
    const node = nodesById.get(nodeId);
    if (!node || node.companyId !== companyId) {
      return { covered: false, stalled: false, sampleBlockerIdentifier: nodeId, sampleStalledBlockerIdentifier: null };
    }
    const nodeSample = blockerSampleIdentifier(node);
    /**
     * PEN-5105. Set when this node is a human-assigned blocker that has gone stale, so the
     * arms BELOW still get their chance to cover it. It changes exactly one thing: a
     * terminal non-covered verdict becomes `stalled` instead of hard attention, because a
     * stale human-assigned blocker IS what `stalled` denotes -- a wait a human must end.
     */
    let humanAssignedStale = false;
    /** A terminal "nothing here covers it" verdict. Identical to the historical
     * `{covered:false, stalled:false}` unless this node is a stale human-assigned blocker. */
    const unattended = (): PathClassification => (humanAssignedStale
      ? { covered: false, stalled: true, sampleBlockerIdentifier: nodeSample, sampleStalledBlockerIdentifier: nodeSample }
      : { covered: false, stalled: false, sampleBlockerIdentifier: nodeSample, sampleStalledBlockerIdentifier: null });
    if (node.status === "done") {
      return { covered: true, stalled: false, sampleBlockerIdentifier: nodeSample, sampleStalledBlockerIdentifier: null };
    }
    if (explicitWaitingIssueIds.has(node.id)) {
      return { covered: true, stalled: false, sampleBlockerIdentifier: nodeSample, sampleStalledBlockerIdentifier: null };
    }
    if (node.assigneeUserId && node.status !== "cancelled") {
      // PEN-5105: THE arm. A human assignee on a non-cancelled status covers -- ahead of the
      // `in_review` arm, the downstream recursion and the leaf invokability check -- but no
      // longer unconditionally and no longer for ever. PEN-5021 and PEN-5105 carry the sweeps
      // that attributed the false-`covered` population to this arm; the figures live there,
      // deliberately not inlined, because a snapshot in source goes stale silently.
      //
      // Two terms, and the second is the one that keeps this from being a false-positive
      // machine:
      //
      //  - IDLE, from `lastActivityAt`. An UPPER bound on attendance: that column advances on
      //    any write by anyone, so a row reading idle is idle at least that long and usually
      //    longer. The error direction is therefore safe -- this under-reports staleness and
      //    cannot invent it.
      //  - NOT DELIBERATELY PARKED. `isDeliberateParkActive` is reused rather than restated;
      //    `services/issue-park-expiry.ts` is the documented single owner of the live-park
      //    reading (BLO-27912, BLO-22660) and this is a further caller, not a further copy.
      //    ⚠ Deliberately NOT `hasLiveDeliberateParkWakePath`: that predicate additionally
      //    requires an invokable AGENT assignee and returns false when `assigneeUserId` is
      //    set, on the stated grounds that "human-assigned blockers already reach `covered`
      //    by their own arm above" -- the very premise this change retires. A park on a
      //    human-assigned row is a note to a person rather than a schedulable wake, and for
      //    THIS arm that note is the attendance. Measured: 11 of the 36 otherwise-stale rows
      //    are covered by two blockers parked to 2027-01-20; un-covering those would be a
      //    false `stalled` of exactly the loud kind PEN-5021 shipped protections against.
      //
      // ⚠ STALENESS DOES NOT RETURN HERE -- it falls through, and that is load-bearing.
      // This arm sits AHEAD of the `in_review` monitor check, the `activeIssueIds` check and
      // the downstream recursion. While it always returned `covered` its position could not
      // matter; the moment it can decline, an early `stalled` return would skip all three.
      // A human-assigned row waiting on an agent's PR is the normal shape here: nobody
      // writes the human row while the agent works, so it goes stale while being attended,
      // and an early return would mint a false `stalled` against live work. Falling through
      // is also what keeps the documented "could still be covered by one of those arms /
      // true delta `<=`" claim true rather than false.
      //
      // When nothing further down covers it either, the terminal arms return `stalled`
      // rather than the `{covered:false, stalled:false}` fall-through -- see `unattended`.
      // That shape is itself load-bearing: the recursion tests `hardAttention` BEFORE
      // `stalledEntry`, so a non-stalled terminal here would mask a genuinely stalled
      // sibling out of the operator feed, a net regression instead of a fix.
      //
      // `idleHours === null` reads as NOT stale. That guard is defensive only and has no
      // test: migration 0076 sets `issues.last_activity_at` NOT NULL, so the null arm is
      // unreachable through the database and `blockerIdleHours` can only return null for an
      // unparseable value. It is kept because the node type admits null, and because the
      // fail-safe direction for an unreadable span is "not proven stale", never "stale".
      const idleHours = blockerIdleHours(node, blockerAttentionNowMs);
      const stale = idleHours !== null
        && idleHours >= HUMAN_ASSIGNED_BLOCKER_STALE_HOURS
        && !isDeliberateParkActive(node.parkedUntil, blockerAttentionNowMs);
      if (!stale) {
        return {
          covered: true,
          stalled: false,
          sampleBlockerIdentifier: nodeSample,
          sampleStalledBlockerIdentifier: null,
          humanAssignedCovered: true,
          humanAssignedIdleHours: idleHours,
        };
      }
      humanAssignedStale = true;
    }
    if (node.status === "in_review") {
      // PEN-5021: a live deliberate park is a waiting path. See `hasLiveDeliberateParkWakePath`.
      // PEN-5105: `Boolean(node.assigneeUserId)` is now reachable-as-true ONLY for a blocker
      // that fell through the arm above because it went stale -- and a stale human assignee
      // is precisely not a waiting path. The gate keeps the original term visible rather
      // than silently deleting it. The other three terms still cover a stale human row: an
      // active run, a valid monitor, or a live agent park.
      const hasWaitingPath = activeIssueIds.has(node.id)
        || (Boolean(node.assigneeUserId) && !humanAssignedStale)
        || hasValidBlockerMonitor(node)
        || hasLiveDeliberateParkWakePath(node, blockerAttentionNowMs, agentsById, companyId);
      if (hasWaitingPath) {
        return { covered: true, stalled: false, sampleBlockerIdentifier: nodeSample, sampleStalledBlockerIdentifier: null };
      }
      return { covered: false, stalled: true, sampleBlockerIdentifier: nodeSample, sampleStalledBlockerIdentifier: nodeSample };
    }
    if (activeIssueIds.has(node.id)) {
      return { covered: true, stalled: false, sampleBlockerIdentifier: nodeSample, sampleStalledBlockerIdentifier: null };
    }
    if (node.status === "cancelled") {
      return { covered: false, stalled: false, sampleBlockerIdentifier: nodeSample, sampleStalledBlockerIdentifier: null };
    }
    if (node.status === "backlog" && node.assigneeAgentId) {
      return unattended();
    }

    const downstream = (edgesByIssueId.get(node.id) ?? []).filter((edge) => nodesById.get(edge.blockerIssueId)?.status !== "done");
    if (downstream.length > 0) {
      // `seen` is the current path, shared and unwound rather than copied.
      seen.add(nodeId);
      const classified = downstream.map((edge) =>
        classifyPath(edge.blockerIssueId, seen, results, rootNodeIds, rootTraversalTruncated),
      );
      seen.delete(nodeId);
      const stalledChild = classified.find((result) => result.stalled || result.sampleStalledBlockerIdentifier);
      const sampleStalled = stalledChild?.sampleStalledBlockerIdentifier ?? null;
      const hardAttention = classified.find((result) => !result.covered && !result.stalled);
      if (hardAttention) {
        return {
          covered: false,
          stalled: false,
          sampleBlockerIdentifier: hardAttention.sampleBlockerIdentifier,
          sampleStalledBlockerIdentifier: sampleStalled,
        };
      }
      const stalledEntry = classified.find((result) => result.stalled);
      if (stalledEntry) {
        return {
          covered: false,
          stalled: true,
          sampleBlockerIdentifier: stalledEntry.sampleBlockerIdentifier,
          sampleStalledBlockerIdentifier: sampleStalled,
        };
      }
      // PEN-5105: carry the attribution up. This branch is reached only when EVERY child
      // is covered, so the parent's covered verdict depends on each of them -- if any child
      // stops covering, the `hardAttention` branch above claims this node instead. `some`
      // and `max` are therefore both the right reducers: one stale descendant is enough to
      // flip this path, and the stalest one sets the threshold at which that happens.
      const humanAssignedIdleCandidates = classified
        .map((result) => result.humanAssignedIdleHours)
        .filter((hours): hours is number => typeof hours === "number");
      return {
        covered: true,
        stalled: false,
        sampleBlockerIdentifier: classified[0]?.sampleBlockerIdentifier ?? nodeSample,
        sampleStalledBlockerIdentifier: null,
        humanAssignedCovered: classified.some((result) => result.humanAssignedCovered),
        humanAssignedIdleHours: humanAssignedIdleCandidates.length > 0
          ? Math.max(...humanAssignedIdleCandidates)
          : null,
      };
    }

    if (node.assigneeAgentId && !hasInvokableBlockerAssignee(node.assigneeAgentId, agentsById, companyId)) {
      return unattended();
    }

    // PEN-6800: the SECOND call site of the park term, and the walk is EXHAUSTED when it
    // runs. The `if (downstream.length > 0)` block above returns on every one of its three
    // branches, so this point is reachable only when `downstream.length === 0` -- there is
    // no deeper item left for a `covered` verdict to mask. That is what makes this
    // placement safe where a hoist is not; see `hasLiveDeliberateParkWakePath`, which
    // carries the full argument and the warning against hoisting.
    //
    // Order against the invokability arm directly above is deliberate rather than
    // incidental: a park owned by a paused, terminated or foreign-company agent is refused
    // twice over, once by that arm and once by this predicate's own third conjunct. Either
    // alone would do; neither is relied on alone.
    if (hasLiveDeliberateParkWakePath(node, blockerAttentionNowMs, agentsById, companyId)) {
      return { covered: true, stalled: false, sampleBlockerIdentifier: nodeSample, sampleStalledBlockerIdentifier: null };
    }

    return unattended();
  };

  for (const root of roots) {
    const rootNodeIds = nodeIdsByRoot.get(root.id) ?? new Set([root.id]);
    const rootTraversalTruncated = truncatedRootIds.has(root.id);
    const dependencyReadiness = dependencyReadinessMap.get(root.id);
    const unresolvedBlockerIssueIds = new Set(
      dependencyReadiness?.unresolvedBlockerIssueIds ?? [],
    );
    const pendingFinalizeBlockerCount = new Set(
      dependencyReadiness?.pendingFinalizeBlockerIssueIds ?? [],
    ).size;
    const topLevelEdges = (edgesByIssueId.get(root.id) ?? []).filter((edge) => {
      if (unresolvedBlockerIssueIds.has(edge.blockerIssueId)) return true;
      const blockerNode = nodesById.get(edge.blockerIssueId);
      return (
        blockerNode?.parentId === root.id &&
        !BLOCKER_ATTENTION_CHILD_TERMINAL_STATUSES.includes(blockerNode.status)
      );
    });
    if (topLevelEdges.length === 0) {
      if (pendingFinalizeBlockerCount > 0) {
        attentionMap.set(root.id, createIssueBlockerAttention({
          state: "covered",
          reason: "active_dependency",
          unresolvedBlockerCount: pendingFinalizeBlockerCount,
          coveredBlockerCount: pendingFinalizeBlockerCount,
        }));
        continue;
      }
      attentionMap.set(root.id, createIssueBlockerAttention({
        state: "needs_attention",
        reason: "attention_required",
      }));
      continue;
    }

    const seen = new Set([root.id]);
    const results = new Map<string, PathClassification>();
    const classified = topLevelEdges.map((edge) => ({
      edge,
      result: classifyPath(edge.blockerIssueId, seen, results, rootNodeIds, rootTraversalTruncated),
    }));
    const classifiedCoveredBlockerCount = classified.filter((entry) => entry.result.covered).length;
    const coveredBlockerCount = classifiedCoveredBlockerCount + pendingFinalizeBlockerCount;
    const stalledBlockerCount = classified.filter((entry) => entry.result.stalled).length;
    const attentionBlockerCount = classified.length - classifiedCoveredBlockerCount - stalledBlockerCount;
    const hardAttentionEntry = classified.find((entry) => !entry.result.covered && !entry.result.stalled);
    const stalledEntry = classified.find((entry) => entry.result.stalled);
    const sampleEntry = hardAttentionEntry ?? stalledEntry ?? classified[0] ?? null;
    const sampleNode = sampleEntry ? nodesById.get(sampleEntry.edge.blockerIssueId) : null;
    const sampleStalledFromChain = classified
      .map((entry) => entry.result.sampleStalledBlockerIdentifier)
      .find((value) => value);

    // PEN-5105, OBSERVATION ONLY -- nothing below this point reads these into `state`,
    // `reason` or any existing count.
    //
    // Counted per TOP-LEVEL EDGE, not per node: the question this sizes is "how many of
    // this row's blockers would stop reading `covered` at a HIGHER threshold than the one
    // now in force", and an edge whose chain holds three such nodes still flips exactly once.
    // Only edges that actually reached `covered` are counted -- a `needs_attention` or
    // `stalled` edge has nothing to un-cover.
    const humanAssignedCoveredEntries = classified.filter(
      (entry) => entry.result.covered && entry.result.humanAssignedCovered,
    );
    const humanAssignedIdleHours = humanAssignedCoveredEntries
      .map((entry) => entry.result.humanAssignedIdleHours)
      .filter((hours): hours is number => typeof hours === "number");

    let state: IssueBlockerAttention["state"];
    let reason: IssueBlockerAttention["reason"];
    if (attentionBlockerCount > 0) {
      state = "needs_attention";
      reason = "attention_required";
    } else if (stalledBlockerCount > 0) {
      state = "stalled";
      reason = "stalled_review";
    } else {
      state = "covered";
      reason = pendingFinalizeBlockerCount === 0 &&
        topLevelEdges.every((edge) => nodesById.get(edge.blockerIssueId)?.parentId === root.id)
        ? "active_child"
        : "active_dependency";
    }

    attentionMap.set(root.id, createIssueBlockerAttention({
      state,
      reason,
      unresolvedBlockerCount: topLevelEdges.length + pendingFinalizeBlockerCount,
      coveredBlockerCount,
      stalledBlockerCount,
      attentionBlockerCount,
      sampleBlockerIdentifier: sampleEntry?.result.sampleBlockerIdentifier ?? blockerSampleIdentifier(sampleNode),
      sampleStalledBlockerIdentifier:
        stalledEntry?.result.sampleStalledBlockerIdentifier ?? sampleStalledFromChain ?? null,
      humanAssignedCoveredBlockerCount: humanAssignedCoveredEntries.length,
      oldestHumanAssignedCoveredIdleHours: humanAssignedIdleHours.length > 0
        ? Math.max(...humanAssignedIdleHours)
        : null,
    }));
  }

  return attentionMap;
}

const ISSUE_LIST_EXECUTION_STATE_KEYS = [
  "status",
  "currentStageId",
  "currentStageIndex",
  "currentStageType",
  "currentParticipant",
  "returnAssignee",
  "lastDecisionOutcome",
] as const satisfies readonly (keyof IssueExecutionState)[];

const issueListSelect = {
  id: issues.id,
  companyId: issues.companyId,
  projectId: issues.projectId,
  projectWorkspaceId: issues.projectWorkspaceId,
  goalId: issues.goalId,
  milestoneId: issues.milestoneId,
  targetDate: issues.targetDate,
  parentId: issues.parentId,
  title: issues.title,
  // Slice the description prefix server-side to bound payload size. Using
  // `substring(text, 1, n)` (not `convert_to(...)+substring`) is what makes
  // this fast on TOAST'd rows: PG can fetch only the first ~n*encoding-max
  // bytes via heap_tuple_untoast_attr_slice and decompress just enough pglz
  // chunks to satisfy them. The earlier convert_to-based approach forced a
  // full detoast on every list row (eBPF profile showed pglz_decompress at
  // ~14% of pg CPU under list load with 66% of issues > 2KB description).
  // PEN-4450: slice one past the cap. `projectIssueListDescription` trims the probe
  // back to `ISSUE_LIST_DESCRIPTION_MAX_CHARS` and reports whether it was there, so the
  // wire value is unchanged in length and the extra code point never reaches a caller.
  // EVERY consumer of this projection must apply that mapper — selecting the probe
  // without it emits 1201 code points.
  description: sql<string | null>`substring(${issues.description}, 1, ${ISSUE_LIST_DESCRIPTION_PROBE_CHARS})`,
  status: issues.status,
  workMode: issues.workMode,
  harnessKind: issues.harnessKind,
  priority: issues.priority,
  estimate: issues.estimate,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  checkoutRunId: issues.checkoutRunId,
  checkoutRestoreStatus: issues.checkoutRestoreStatus,
  executionRunId: issues.executionRunId,
  executionAgentNameKey: issues.executionAgentNameKey,
  executionLockedAt: issues.executionLockedAt,
  createdByAgentId: issues.createdByAgentId,
  createdByUserId: issues.createdByUserId,
  responsibleUserId: issues.responsibleUserId,
  issueNumber: issues.issueNumber,
  identifier: issues.identifier,
  legacyIdentifier: issues.legacyIdentifier,
  originKind: issues.originKind,
  originId: issues.originId,
  originRunId: issues.originRunId,
  originFingerprint: issues.originFingerprint,
  requestDepth: issues.requestDepth,
  billingCode: issues.billingCode,
  assigneeAdapterOverrides: issues.assigneeAdapterOverrides,
  // BLO-44407: these were literal `null` — present, type-correct, and unconditionally wrong — so
  // every list-surface wake-path predicate read "no review stage, no pinned participant" on every
  // row in the estate, scoring rows with a live reviewer as strands. Never project a forged null.
  //
  // `executionPolicy` is deliberately ABSENT from list rows (not null): it is unbounded, and
  // `PATCH /issues/:id` replaces it whole, so a trimmed copy would be a lost-update trap for
  // anyone who reads it here and writes it back (BLO-40082). Read the single-issue surface.
  // PEN-5295 carved out the one key a list consumer could not do without as a flat scalar,
  // `productivityReviewDisabled` below; that is the pattern for any future need here.
  //
  // `executionState` is server-owned, so it CAN be trimmed: only the keys below are copied, and
  // only when present. The multi-KB `reviewRequest`, `completedStageIds`, `lastDecisionId` and
  // `monitor` (mirrored by the monitor_* columns) are ABSENT, never null. ~150 B/row populated.
  executionState: sql<Pick<IssueExecutionState, (typeof ISSUE_LIST_EXECUTION_STATE_KEYS)[number]> | null>`CASE
    WHEN ${issues.executionState} IS NULL THEN NULL
    ELSE coalesce((
      SELECT jsonb_object_agg(key, value) FROM jsonb_each(${issues.executionState})
      WHERE key IN (${sql.join(ISSUE_LIST_EXECUTION_STATE_KEYS.map((key) => sql`${key}`), sql`, `)})
    ), '{}'::jsonb)
  END`,
  // PEN-5295: the ONE key of `execution_policy` a list consumer actually needs, projected
  // as a flat boolean rather than by relaxing the deliberate omission above.
  //
  // Why a scalar and not the object: the attendance predicate every stall sweep runs is
  // `activeRun | monitorNextCheckAt | scheduledRetryAt | parkedUntil`, and a row stood down
  // on a human gate carries none of them — so a ratified hold scored identically to an
  // abandoned one (221/221 rows, 2026-11-02). The object cannot come back: it is unbounded,
  // and PATCH replaces it whole, so a trimmed copy is a lost-update trap (BLO-40082).
  //
  // ALWAYS PRESENT, explicitly `false` when unset. `coalesce` is load-bearing, not tidiness:
  // `->` on a NULL policy (or a missing key) yields SQL NULL, and a NULL here would ship the
  // very absent-vs-false ambiguity this projection exists to remove. Both `OR` arms are
  // NULL-safe by the same route — `false OR NULL` is NULL and coalesces to false, while
  // `true OR NULL` is already true.
  //
  // Mirrors `isProductivityReviewOptedOut` exactly, including which homes count and how
  // strictly: `= 'true'::jsonb` is the SQL spelling of that predicate's `=== true`, so a
  // stored `"true"` string reads false on BOTH surfaces instead of disagreeing across them.
  // Change the two together or the list surface starts lying about the review it describes.
  //
  // Cost: two `->` lookups on a column this row already carries — no join, no new scan, and
  // strictly less work than the `jsonb_each` + `jsonb_object_agg` the sibling `executionState`
  // projection above already pays on every row. It is NOT the PEN-4450 detoast hazard, which
  // was `description` (66% of rows > 2KB, ~14% of pg CPU in pglz_decompress); `execution_policy`
  // is small and stays inline on a tuple whose description has been toasted out ahead of it.
  productivityReviewDisabled: sql<boolean>`coalesce(
    (${issues.executionPolicy} -> 'productivityReviewDisabled') = 'true'::jsonb
      or (${issues.executionPolicy} -> 'monitor' -> 'productivityReviewDisabled') = 'true'::jsonb,
    false
  )`,
  monitorNextCheckAt: issues.monitorNextCheckAt,
  monitorWakeRequestedAt: issues.monitorWakeRequestedAt,
  monitorLastTriggeredAt: issues.monitorLastTriggeredAt,
  // PEN-5481: the one key of `executionState.monitor` a list consumer cannot do without,
  // projected as a flat scalar rather than by relaxing the deliberate omission above —
  // the PEN-5295 `productivityReviewDisabled` pattern.
  //
  // The monitor_* columns next to this one do NOT mirror the lifecycle state, and the
  // comment above saying `monitor` is "mirrored by the monitor_* columns" is true only of
  // its scheduling fields. `buildIssueMonitorClear` nulls `monitorNextCheckAt` and
  // leaves `monitorLastTriggeredAt` standing, and so does a fire — so `triggered` and
  // `cleared` are BYTE-IDENTICAL on this surface (`nextCheckAt` null, `lastTriggeredAt`
  // set), while their attendance verdicts are opposite:
  //   - `triggered` — a sweep owns the row, BUT ONLY IF the row also satisfies that
  //     sweep's own outer-query preconditions; see below. Attended, conditionally.
  //   - `cleared`   — the sweep already fired and is gone. Nothing attends the row unless
  //     another path does. Dark.
  // Every list-based attendance sweep scores those the same today, which is the defect.
  //
  // ⚠ `triggered` IS NOT A SUFFICIENT CONDITION FOR ATTENDED, and the earlier revision of
  // this comment said it was. ONLY ONE of the two nets clears a fired monitor, and the two
  // do not carry the same filters — the previous revision of this block credited both with
  // the same ones:
  //   - `tickExpiredIssueMonitors` (heartbeat.ts:18426) CLEARS. Its outer `where` carries
  //     `companies.status = 'active'`, `inArray(issues.status, ["in_progress",
  //     "in_review"])`, `assigneeUserId is null` and `assigneeAgentId is not null`
  //     (:18432-18436); the monitor-state test sits on the inner condition.
  //   - the dispatch-lapse watchdog (`tickDueIssueMonitors`, :18064) RE-ARMS to `scheduled`
  //     rather than clearing, and its outer `where` carries only `companies.status =
  //     'active'`, the same status filter, and the queued-run conjuncts, over an INNER JOIN
  //     on `issues.executionRunId` (:18068-18077). It does NOT carry the assignee filters.
  //     It is also structurally narrower where it counts: no `executionRunId`, no join, no
  //     row — so it cannot be the net that owns a fire which left `executionRunId` null.
  // The predicate published below is `tickExpiredIssueMonitors`'s, i.e. the STRICTER of the
  // two, so the misattribution leaned fail-closed. Keep it that way: nobody should derive a
  // looser attendance predicate from the watchdog, which clears nothing.
  //
  // So a monitor that fires and then has its row moved to `todo`/`blocked`/`backlog`,
  // reassigned to a user, or unassigned stays `triggered` FOREVER — the clearing net does
  // not admit it, and nothing else will ever clear it. Measured live by
  // @DevOps 2026-11-04 on PEN-5465 (fired 06:35:06Z, row then `todo`), third instance on that
  // seat after PEN-1943 and PEN-5143. Benign there only because `todo` is covered by
  // `paperclipInboxLite`; it is not benign for a consumer reading this field.
  //   ⇒ the attendance read is `monitorStatus === "triggered" && status in
  //     (in_progress, in_review) && assigneeAgentId != null`, never the first conjunct alone.
  //
  // Nor is the clear instant BOUNDED by min(`timeoutAt`, `monitorLastTriggeredAt` + grace),
  // which is what this comment used to claim. That is the floor, not a ceiling: BLO-35155's
  // live-consumer guard suppresses the stall arm for as long as a queued/running run exists
  // for the issue, up to the ISSUE_MONITOR_LIVE_CONSUMER_MAX_AGE_MS ceiling (24h). A row
  // sitting `triggered` past the grace is therefore a normal state, not evidence of a strand.
  //
  // `timeoutAt` is deliberately NOT projected alongside it. Since PEN-5481 a `triggered`
  // monitor ON AN ELIGIBLE ROW — the three-conjunct predicate above, never `triggered`
  // alone — is attended whether or not it carries one, and `monitorLastTriggeredAt` above
  // already bounds the stall arm — `timeoutAt` can only pull that bound EARLIER, i.e. make
  // the row more attended, never less. A consumer asking "is this attended" is sound
  // without it. Projecting it would also re-offer the read-side version of the double duty
  // that caused PEN-5481 on the write side: `timeoutAt` is a budget bound, not a liveness
  // one, and a detector that keys attendance off it would be re-deriving the same mistake.
  //
  // NULL when the row has no `executionState`, no `monitor` inside it, or a non-object
  // `monitor` — `->` yields SQL NULL through all three, and `->>` on a JSON null yields
  // NULL too, so absent and never-armed both read null, which is the honest answer. Cost is
  // two `->`/`->>` lookups on a column this row already carries, strictly less than the
  // `jsonb_each` + `jsonb_object_agg` the `executionState` projection above already pays.
  //
  // PEN-5935: this is ONE OF TWO ARMS and they must stay in step.
  // `issueMonitorStatusFromExecutionState` is the other, for the single-issue reads, which
  // run a bare `select()` and so cannot use this SQL. While only this arm existed, the GET
  // surface answered "no monitor was ever armed" for every monitored row in the company —
  // measured on PEN-5900 (`triggered`) and PEN-5920 (`scheduled`), key absent on both.
  // Change the semantics here and change it there, in the same commit;
  // `issue-list-monitor-status.test.ts` drives both off one set of stored rows and fails if
  // either is dropped or if they disagree.
  monitorStatus: sql<IssueExecutionMonitorStateStatus | null>`${issues.executionState} -> 'monitor' ->> 'status'`,
  monitorAttemptCount: issues.monitorAttemptCount,
  monitorNotes: issues.monitorNotes,
  monitorScheduledBy: issues.monitorScheduledBy,
  // BLO-27912: the deliberate-park disposition, projected alongside the monitor columns it
  // is modelled on. Listed explicitly because a park has to stay VISIBLE — suppressing the
  // liveness invariants silently is the failure this disposition exists to avoid, so the
  // list surface must be able to show that a row is parked, by whom, why, and until when.
  parkedUntil: issues.parkedUntil,
  parkedReason: issues.parkedReason,
  parkedByAgentId: issues.parkedByAgentId,
  parkedAt: issues.parkedAt,
  // PEN-4420: the release edge's fire-once marker, projected for the same reason the four
  // above are -- the stranded-park audit runs over list rows.
  parkedWakeFiredAt: issues.parkedWakeFiredAt,
  executionWorkspaceId: issues.executionWorkspaceId,
  executionWorkspacePreference: issues.executionWorkspacePreference,
  executionWorkspaceSettings: sql<null>`null`,
  sourceTrust: issues.sourceTrust,
  startedAt: issues.startedAt,
  completedAt: issues.completedAt,
  cancelledAt: issues.cancelledAt,
  hiddenAt: issues.hiddenAt,
  createdAt: issues.createdAt,
  updatedAt: issues.updatedAt,
  lastActivityAt: issues.lastActivityAt,
  // Evidence-gate verdict (BLO-4824). Returned but typically not rendered
  // in the list view — useful for sorting/filtering issues that have a
  // recorded verdict.
  lastEvidenceVerdict: issues.lastEvidenceVerdict,
  lastEvidenceVerdictEvaluatedAt: issues.lastEvidenceVerdictEvaluatedAt,
  // BLO-30303: internal scan watermark, carried here only because this
  // projection is maintained as the full column set (the type flows into
  // withIssueLabels/withActiveRuns, which require a complete row). No consumer
  // reads it; same disposition as lastEvidenceVerdictEvaluatedAt above.
  productivityScannedAt: issues.productivityScannedAt,
};

/**
 * Attaches the derived liveness projections every list row carries: `activeRun`, the flat
 * `scheduledRetry*` scalars (BLO-28843), and `parkedDisposition` (PEN-6129).
 *
 * `retryMap` is deliberately a **required** parameter. The defect this closes
 * was a projection that silently omitted a key, so the failure mode has to be a
 * compile error at any new call site, not a row that quietly ships without the
 * field.
 *
 * The input type names every SQL-computed projection the rows must already
 * carry, for the same reason: a caller that assembled its rows from anything but
 * `issueListSelect` fails here rather than shipping a row missing a key. That is
 * what caught `monitorStatus` (PEN-5481) — add new projections to both this
 * signature and `IssueListSelectRow`, never to only one.
 *
 * `parkedDisposition` is computed here in TypeScript rather than in `issueListSelect`,
 * unlike `monitorStatus`: the flat `parked_*` columns the list already selects are its
 * only inputs, and deriving both arms from one function (`issueParkedDispositionFromRow`)
 * makes the list and the single-issue read agree by construction — including on how
 * `until` is serialized, which a `jsonb_build_object` arm would have had to re-derive and
 * could have got wrong by a format rather than by a value.
 */
function withActiveRuns(
  issueRows: (IssueWithLabels & IssueProductivityReviewProjection & IssueMonitorStatusProjection)[],
  runMap: Map<string, IssueActiveRunRow>,
  retryMap: Map<string, IssueScheduledRetryProjection>,
): IssueWithLabelsAndRun[] {
  return issueRows.map((row) => ({
    ...row,
    activeRun: row.executionRunId ? (runMap.get(activeRunMapKey(row.companyId, row.executionRunId)) ?? null) : null,
    ...(retryMap.get(row.id) ?? EMPTY_SCHEDULED_RETRY_PROJECTION),
    parkedDisposition: issueParkedDispositionFromRow(row),
  }));
}

async function userCommentStatsForIssues(
  dbOrTx: any,
  companyId: string,
  userId: string,
  issueIds: string[],
): Promise<IssueUserCommentStats[]> {
  const stats: IssueUserCommentStats[] = [];
  for (const issueIdChunk of chunkList(issueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const rows = await dbOrTx
      .select({
        issueId: issueComments.issueId,
        myLastCommentAt: sql<Date | null>`
          MAX(CASE WHEN ${issueComments.authorUserId} = ${userId} THEN ${issueComments.createdAt} END)
        `,
        lastExternalCommentAt: sql<Date | null>`
          MAX(
            CASE
              WHEN ${issueComments.authorUserId} IS NULL OR ${issueComments.authorUserId} <> ${userId}
              THEN ${issueComments.createdAt}
            END
          )
        `,
      })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, companyId),
          inArray(issueComments.issueId, issueIdChunk),
        ),
      )
      .groupBy(issueComments.issueId);
    stats.push(...rows);
  }
  return stats;
}

async function userReadStatsForIssues(
  dbOrTx: any,
  companyId: string,
  userId: string,
  issueIds: string[],
): Promise<IssueReadStat[]> {
  const stats: IssueReadStat[] = [];
  for (const issueIdChunk of chunkList(issueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const rows = await dbOrTx
      .select({
        issueId: issueReadStates.issueId,
        myLastReadAt: issueReadStates.lastReadAt,
      })
      .from(issueReadStates)
      .where(
        and(
          eq(issueReadStates.companyId, companyId),
          eq(issueReadStates.userId, userId),
          inArray(issueReadStates.issueId, issueIdChunk),
        ),
      );
    stats.push(...rows);
  }
  return stats;
}

async function lastActivityStatsForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
): Promise<IssueLastActivityStat[]> {
  const byIssueId = new Map<string, IssueLastActivityStat>();
  for (const issueIdChunk of chunkList(issueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const [commentRows, logRows] = await Promise.all([
      dbOrTx
        .select({
          issueId: issueComments.issueId,
          latestCommentAt: sql<Date | null>`MAX(${issueComments.createdAt})`,
        })
        .from(issueComments)
        .where(
          and(
            eq(issueComments.companyId, companyId),
            inArray(issueComments.issueId, issueIdChunk),
          ),
        )
        .groupBy(issueComments.issueId),
      dbOrTx
        .select({
          issueId: activityLog.entityId,
          latestLogAt: sql<Date | null>`MAX(${activityLog.createdAt})`,
        })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, companyId),
            eq(activityLog.entityType, "issue"),
            inArray(activityLog.entityId, issueIdChunk),
            sql`${activityLog.action} NOT IN (${sql.join(
              ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS.map((action) => sql`${action}`),
              sql`, `,
            )})`,
          ),
        )
        .groupBy(activityLog.entityId),
    ]);

    for (const row of commentRows) {
      byIssueId.set(row.issueId, {
        issueId: row.issueId,
        latestCommentAt: row.latestCommentAt,
        latestLogAt: null,
      });
    }
    for (const row of logRows) {
      const existing = byIssueId.get(row.issueId);
      if (existing) existing.latestLogAt = row.latestLogAt;
      else {
        byIssueId.set(row.issueId, {
          issueId: row.issueId,
          latestCommentAt: null,
          latestLogAt: row.latestLogAt,
        });
      }
    }
  }
  return [...byIssueId.values()];
}

async function blockedByMapForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
): Promise<Map<string, IssueRelationIssueSummary[]>> {
  const map = new Map<string, IssueRelationIssueSummary[]>();
  const uniqueIssueIds = [...new Set(issueIds)];
  if (uniqueIssueIds.length === 0) return map;

  for (const issueId of uniqueIssueIds) {
    map.set(issueId, []);
  }

  for (const issueIdChunk of chunkList(uniqueIssueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const rows = await dbOrTx
      .select({
        currentIssueId: issueRelations.relatedIssueId,
        relatedId: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        priority: issues.priority,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        parkedUntil: issues.parkedUntil,
      })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.type, "blocks"),
          inArray(issueRelations.relatedIssueId, issueIdChunk),
        ),
      );

    for (const row of rows) {
      const blockedBy = map.get(row.currentIssueId);
      if (!blockedBy) continue;
      blockedBy.push({
        id: row.relatedId,
        identifier: row.identifier,
        title: row.title,
        status: row.status as IssueRelationIssueSummary["status"],
        priority: row.priority as IssueRelationIssueSummary["priority"],
        assigneeAgentId: row.assigneeAgentId,
        assigneeUserId: row.assigneeUserId,
        // PEN-5782: keep this literal in step with `summarizeIssueRelationRow`. The list
        // route is the surface sweeps read, so a blocker that is parked has to say so
        // here too, or the two surfaces disagree about the same edge.
        parkedUntil: row.parkedUntil ?? null,
      });
    }
  }

  for (const blockedBy of map.values()) {
    blockedBy.sort((a, b) => a.title.localeCompare(b.title));
  }

  return map;
}

export const EXECUTIVE_AGENT_ROLES_FOR_HOLDS = new Set(["ceo", "cto"]);

const EXECUTIVE_HOLD_MARKER_REGEX =
  /do\s+not\s+retry\s+before\s+(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?(?:\s+(?:UTC|GMT))?)/i;

export function parseExecutiveHoldMarkerTimestamp(raw: string): Date | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = /Z$|[+-]\d{2}:?\d{2}$/.test(trimmed) ? new Date(trimmed) : null;
  if (direct && !Number.isNaN(direct.getTime())) return direct;
  const looseMatch = trimmed.match(
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*(?:UTC|GMT)?$/i,
  );
  if (looseMatch) {
    const time = looseMatch[2].length === 5 ? `${looseMatch[2]}:00` : looseMatch[2];
    const date = new Date(`${looseMatch[1]}T${time}Z`);
    if (!Number.isNaN(date.getTime())) return date;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const date = new Date(`${trimmed}T00:00:00Z`);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return null;
}

export function extractExecutiveHoldMarker(body: string | null | undefined): Date | null {
  if (!body) return null;
  const match = body.match(EXECUTIVE_HOLD_MARKER_REGEX);
  if (!match) return null;
  return parseExecutiveHoldMarkerTimestamp(match[1]);
}

export function findActiveExecutiveHold(
  comments: Array<{
    id: string;
    body: string | null;
    createdAt: Date;
    authorRole: string | null;
  }>,
  now: Date = new Date(),
): { until: Date; commentId: string } | null {
  const sorted = [...comments].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  for (const comment of sorted) {
    if (!comment.authorRole || !EXECUTIVE_AGENT_ROLES_FOR_HOLDS.has(comment.authorRole)) continue;
    const until = extractExecutiveHoldMarker(comment.body);
    if (!until) continue;
    return until.getTime() > now.getTime()
      ? { until, commentId: comment.id }
      : null;
  }
  return null;
}

export async function listBlockedIssueAutoResumeSuppressions(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  issueIds: string[],
  options: { triggerPath?: BlockedIssueAutoResumeTriggerPath } = {},
): Promise<Map<string, BlockedIssueAutoResumeSuppression>> {
  const uniqueIssueIds = [...new Set(issueIds.filter(Boolean))];
  const suppressions = new Map<string, BlockedIssueAutoResumeSuppression>();
  if (uniqueIssueIds.length === 0) return suppressions;

  const addSuppression = (issueId: string, reason: BlockedIssueAutoResumeSuppressionReason) => {
    if (suppressions.has(issueId)) return false;
    suppressions.set(issueId, { issueId, reason });
    return true;
  };

  const pendingInteractionRows = await dbOrTx
    .select({ issueId: issueThreadInteractions.issueId })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, companyId),
        inArray(issueThreadInteractions.issueId, uniqueIssueIds),
        inArray(issueThreadInteractions.status, BLOCKER_ATTENTION_PENDING_INTERACTION_STATUSES),
      ),
    );
  for (const row of pendingInteractionRows) addSuppression(row.issueId, "pending_interaction");

  const pendingApprovalRows = await dbOrTx
    .select({ issueId: issueApprovals.issueId })
    .from(issueApprovals)
    .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
    .where(
      and(
        eq(issueApprovals.companyId, companyId),
        inArray(issueApprovals.issueId, uniqueIssueIds),
        inArray(approvals.status, BLOCKER_ATTENTION_PENDING_APPROVAL_STATUSES),
      ),
    );
  for (const row of pendingApprovalRows) addSuppression(row.issueId, "pending_approval");

  const awaitingUserInputByIssueId = await findBlockedPromotionsAwaitingUserInput(
    dbOrTx,
    companyId,
    uniqueIssueIds,
  );
  for (const [issueId, awaitingUserInput] of awaitingUserInputByIssueId) {
    if (!addSuppression(issueId, "latest_agent_comment_awaiting_user")) continue;
    if (options.triggerPath) {
      recordBlockedPromotionAwaitingUserSkip({
        issueId,
        ...awaitingUserInput,
        triggerPath: options.triggerPath,
      });
    }
  }

  const commentRows = await dbOrTx
    .select({
      id: issueComments.id,
      issueId: issueComments.issueId,
      body: issueComments.body,
      createdAt: issueComments.createdAt,
      authorRole: agents.role,
    })
    .from(issueComments)
    .leftJoin(agents, eq(agents.id, issueComments.authorAgentId))
    .where(and(eq(issueComments.companyId, companyId), inArray(issueComments.issueId, uniqueIssueIds)))
    .orderBy(desc(issueComments.createdAt));

  const commentsByIssueId = new Map<string, typeof commentRows>();
  for (const row of commentRows) {
    const list = commentsByIssueId.get(row.issueId) ?? [];
    list.push(row);
    commentsByIssueId.set(row.issueId, list);
  }

  const now = new Date();
  for (const issueId of uniqueIssueIds) {
    const hold = findActiveExecutiveHold(commentsByIssueId.get(issueId) ?? [], now);
    if (hold && addSuppression(issueId, "executive_hold")) {
      logger.debug(
        { issueId, until: hold.until.toISOString(), holdCommentId: hold.commentId },
        `blocked_issue_auto_resume: suppressed for issue=${issueId} until=${hold.until.toISOString()} hold_comment=${hold.commentId}`,
      );
    }
  }

  // The latest blocked/cleared activity is the durable preflight state, like
  // successful-run handoff activity. Older failures remain audit history. A
  // still-blocked state is also rechecked against the two documented operator
  // remediations, so a direct project/workspace repair cannot be held hostage
  // by an earlier event while the retry is being scheduled.
  const workspacePreflightRows = await dbOrTx
    .select({ issueId: activityLog.entityId, action: activityLog.action })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.entityType, "issue"),
        inArray(activityLog.action, WORKSPACE_PREFLIGHT_STATE_ACTIVITY_ACTIONS),
        inArray(activityLog.entityId, uniqueIssueIds),
      ),
    )
    .orderBy(desc(activityLog.createdAt), desc(activityLog.id));
  const latestWorkspacePreflightStateByIssueId = new Map<string, string>();
  for (const row of workspacePreflightRows) {
    if (!latestWorkspacePreflightStateByIssueId.has(row.issueId)) {
      latestWorkspacePreflightStateByIssueId.set(row.issueId, row.action);
    }
  }
  const workspacePreflightIssueIds = [...latestWorkspacePreflightStateByIssueId]
    .filter(([, action]) => action === WORKSPACE_PREFLIGHT_BLOCKED_ACTIVITY_ACTION)
    .map(([issueId]) => issueId);
  if (workspacePreflightIssueIds.length > 0) {
    const workspaceStateRows = await dbOrTx
      .select({
        id: issues.id,
        projectId: issues.projectId,
        projectWorkspaceId: issues.projectWorkspaceId,
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, workspacePreflightIssueIds)));
    const reusableExecutionWorkspaceIds = [...new Set(
      workspaceStateRows.flatMap((row) =>
        hasReusableExecutionWorkspaceBinding({
          executionWorkspaceId: row.executionWorkspaceId,
          executionWorkspacePreference: row.executionWorkspacePreference,
        }) && row.executionWorkspaceId
          ? [row.executionWorkspaceId]
          : []),
    )];
    const liveReusableExecutionWorkspaceIds = new Set<string>();
    if (reusableExecutionWorkspaceIds.length > 0) {
      const workspaceRows = await dbOrTx
        .select({ id: executionWorkspaces.id, status: executionWorkspaces.status })
        .from(executionWorkspaces)
        .where(and(
          eq(executionWorkspaces.companyId, companyId),
          inArray(executionWorkspaces.id, reusableExecutionWorkspaceIds),
        ));
      for (const workspace of workspaceRows) {
        if (workspace.status !== "archived") {
          liveReusableExecutionWorkspaceIds.add(workspace.id);
        }
      }
    }
    for (const row of workspaceStateRows) {
      const hasLiveReusableExecutionWorkspace =
        row.executionWorkspaceId !== null &&
        hasReusableExecutionWorkspaceBinding({
          executionWorkspaceId: row.executionWorkspaceId,
          executionWorkspacePreference: row.executionWorkspacePreference,
        }) &&
        liveReusableExecutionWorkspaceIds.has(row.executionWorkspaceId);
      const stillUnresolved =
        !row.projectId &&
        !row.projectWorkspaceId &&
        !hasLiveReusableExecutionWorkspace;
      if (stillUnresolved) addSuppression(row.id, "workspace_preflight_blocked");
    }
  }

  const recoveryRows = await dbOrTx
    .select({ issueId: issueRecoveryActions.sourceIssueId })
    .from(issueRecoveryActions)
    .where(
      and(
        eq(issueRecoveryActions.companyId, companyId),
        inArray(issueRecoveryActions.sourceIssueId, uniqueIssueIds),
        // NOT `ACTIVE_RECOVERY_ACTION_STATUSES` — `escalated` is deliberately excluded.
        // An escalated action is definitionally wake-exhausted, so suppressing here would
        // pin the issue `blocked` with nothing able to re-enter it. See the constant's doc
        // comment (BLO-21523).
        inArray(
          issueRecoveryActions.status,
          [...BLOCKED_AUTO_RESUME_SUPPRESSING_RECOVERY_ACTION_STATUSES],
        ),
      ),
    );
  for (const row of recoveryRows) {
    if (row.issueId) addSuppression(row.issueId, "active_recovery_action");
  }

  const monitorRows = await dbOrTx
    .select({
      id: issues.id,
      // Read the FULL column, never a `substring(...)` preview. `listBlockedInboxIssues`
      // projects the first ISSUE_LIST_DESCRIPTION_MAX_CHARS and that is exactly what made
      // the blocked-inbox oracle disagree with its own list in BLO-31839 — a park declared
      // past the cutoff parsed as `null`. Here that would silently drain it (BLO-30445).
      // BLO-58502: the candidate projection is still the full column when it can match.
      description: externalWaitDescriptionCandidate,
      // BLO-27553: the liveness clause is load-bearing, and its absence made this
      // suppression PERMANENT. `gateSignals` is written into `executionState.monitor`
      // when a monitor is armed and is NEVER erased when that monitor is cleared or
      // expires — `clearReason` is set alongside it and the array stays. So the bare
      // `jsonb_array_length(...) > 0` test answered "did this row ever have a monitor",
      // not "is a monitor gating it now", and returned true forever for every row that
      // had ever armed one. Measured 2026-09-26: 19 of 23 estate-wide strands carried
      // `gateSignals` on a monitor already `cleared` (`trigger_stalled` /
      // `timeout_exceeded`), while 0 of 14 sampled rows the reconciler DID drain carried
      // a cleared monitor. The reconciler that exists to drain these rows was skipping
      // exactly them, and agent instructions mandate declaring `gateSignals` (BLO-29716),
      // so following the monitor guidance is what made a row undrainable.
      //
      // Liveness is `hasValidBlockerMonitor`, applied in the loop below: a future
      // `nextCheckAt`, an unexpired policy `timeoutAt`, and attempts under `maxAttempts`.
      // Delegated rather than restated in SQL: a SQL copy of only the `nextCheckAt` half
      // would keep suppressing a monitor past its `timeoutAt` whose `nextCheckAt` is later,
      // and a `::timestamptz` cast of a malformed `timeoutAt` would fail this whole query
      // where the JS reader skips it. A NULL or OVERDUE `nextCheckAt` is a wake that will
      // not happen. This is a no-op for `stranded_blocked_reconciler`, whose candidate
      // predicate already excludes every future `nextCheckAt`; it narrows the other three
      // trigger paths, which do not.
      monitorNextCheckAt: issues.monitorNextCheckAt,
      monitorAttemptCount: issues.monitorAttemptCount,
      executionPolicy: issues.executionPolicy,
      hasGateSignals: sql<boolean>`
        COALESCE(
          CASE
            WHEN jsonb_typeof(${issues.executionState} -> 'monitor' -> 'gateSignals') = 'array'
              THEN jsonb_array_length(${issues.executionState} -> 'monitor' -> 'gateSignals')
            ELSE 0
          END,
          0
        ) > 0
      `,
      isConvergenceStalled: sql<boolean>`
        COALESCE(${issues.executionState} -> 'monitor' ->> 'clearReason', '') = 'convergence_stalled'
        OR COALESCE(
          CASE
            WHEN (${issues.executionState} -> 'monitor' ->> 'convergenceStallCount') ~ '^-?[0-9]+$'
              THEN (${issues.executionState} -> 'monitor' ->> 'convergenceStallCount')::int
            ELSE 0
          END,
          0
        ) > 0
        OR (${issues.executionState} -> 'monitor' ->> 'convergenceStalledAssigneeAgentId') IS NOT NULL
      `,
    })
    .from(issues)
    .where(and(eq(issues.companyId, companyId), inArray(issues.id, uniqueIssueIds)));
  for (const row of monitorRows) {
    if (row.hasGateSignals && hasValidBlockerMonitor(row)) {
      addSuppression(row.id, "monitor_gate");
    } else if (row.isConvergenceStalled) {
      addSuppression(row.id, "convergence_stalled");
    } else if (externalWaitFromDescription(row.description) !== null) {
      // BLO-30445: the liveness classifier and the stranded-blocked reconciler held opposite
      // views of the same row. `isDeadEndBlocked` declines to raise `blocked_without_blockers`
      // against a declared external wait, but the reconciler had no matching exemption, so it
      // flipped the park to `todo` within one 15m tick — and the reconciler wins, because it
      // mutates `status`. Measured live on the BLO-30391 fixture pair: the declared row drained
      // in the same transaction as the undeclared control, so the documented escape hatch in
      // `doc/execution-semantics.md#declaring-an-external-wait` bought it nothing.
      addSuppression(row.id, "external_wait");
    }
  }

  return suppressions;
}

/**
 * BLO-21523 phase 2: eager status recompute. Clearing a `blocked` issue's
 * last unresolved blocker (blocker closed `done`, or the `blockedByIssueIds`
 * edge removed directly) does not by itself move `status` off `blocked` —
 * every write path up to this point only recomputed readiness to decide
 * whether to send a wake, never to flip the row. Without this, a dependent is
 * indistinguishable from a genuine block to any status-filtered scheduler or
 * queue view until the next `stranded-blocked-issue-reconciler` sweep (or
 * forever, for an unassigned issue no wake ever targets).
 *
 * Call this right after any write that can leave one or more `blocked`
 * issues newly dependency-ready. Reuses the reconciler's own
 * readiness/suppression predicate (`listIssueDependencyReadinessMap` +
 * `listBlockedIssueAutoResumeSuppressions`) so the eager path and the sweep
 * can never drift apart. `blocked` -> `todo` matches BLO-21523's accepted
 * safe default.
 *
 * Runs the readiness/suppression read and the flip in ONE transaction with the
 * candidate rows and their current blockers locked `FOR UPDATE`, mirroring
 * `stranded-blocked-issue-reconciler.ts`'s `lockCandidatesAndCurrentBlockers`.
 * A write-time `status = 'blocked'` re-check alone is NOT sufficient here:
 * adding a blocker edge does not change `status`, so an issue re-blocked
 * between an unlocked read and the write is still `blocked` at write time, the
 * guard stays true, and the flip lands `todo` on a genuinely blocked row. That
 * state is self-permanent, because the phase-1 sweep only moves
 * `blocked` -> `todo` and would never repair it.
 */
export async function recomputeBlockedIssuesStatusIfReady(
  dbOrTx: Db,
  companyId: string,
  issueIds: string[],
  options: { triggerPath?: BlockedIssueAutoResumeTriggerPath } = {},
): Promise<string[]> {
  const uniqueIssueIds = [...new Set(issueIds.filter(Boolean))];
  if (uniqueIssueIds.length === 0) return [];

  const flippedIds = await dbOrTx.transaction(async (tx) => {
    // Lock the candidates, then their blocker rows. Relation writers lock the
    // dependent before mutating its `blockedBy` edges, so once the candidates
    // are locked the blocker set is stable; re-read it afterwards to catch a
    // relation that committed immediately before the lock, and lock any newly
    // visible blocker before the readiness check below.
    await lockIssuesForUpdate(tx, uniqueIssueIds);
    const initialBlockerIds = await listCurrentBlockerIssueIdsFor(tx, companyId, uniqueIssueIds);
    const lockedIds = new Set([...uniqueIssueIds, ...initialBlockerIds]);
    await lockIssuesForUpdate(tx, initialBlockerIds);
    const currentBlockerIds = await listCurrentBlockerIssueIdsFor(tx, companyId, uniqueIssueIds);
    await lockIssuesForUpdate(tx, currentBlockerIds.filter((id) => !lockedIds.has(id)));

    const [readinessMap, suppressions] = await Promise.all([
      listIssueDependencyReadinessMap(tx, companyId, uniqueIssueIds),
      listBlockedIssueAutoResumeSuppressions(tx, companyId, uniqueIssueIds, options),
    ]);

    const eligibleIds = uniqueIssueIds.filter((issueId) => {
      const readiness = readinessMap.get(issueId);
      return readiness?.isDependencyReady === true && !suppressions.has(issueId);
    });
    if (eligibleIds.length === 0) return [];

    const flipped = await tx
      .update(issues)
      .set({ status: "todo", updatedAt: new Date() })
      .where(
        and(
          inArray(issues.id, eligibleIds),
          eq(issues.companyId, companyId),
          eq(issues.status, "blocked"),
        ),
      )
      .returning({ id: issues.id, identifier: issues.identifier });
    return flipped;
  });

  if (flippedIds.length > 0) {
    // The sweep logs its flips; without this an eager flip leaves no trace on
    // the issue or in the logs, making it impossible to attribute which
    // mechanism drained a given row (BLO-21523's before/after verification).
    logger.info(
      {
        companyId,
        triggerPath: options.triggerPath ?? "eager_status_recompute",
        reconciled: flippedIds.length,
        sample: flippedIds.slice(0, 10).map((row) => row.identifier ?? row.id),
      },
      "eager status recompute flipped blocked issues with zero unresolved blockers to todo (BLO-21523)",
    );
  }
  return flippedIds.map((row) => row.id);
}

/** `SELECT ... FOR UPDATE` over `issueIds`, ordered by id to avoid deadlocks. */
async function lockIssuesForUpdate(dbOrTx: Pick<Db, "execute">, issueIds: string[]): Promise<void> {
  const uniqueIssueIds = [...new Set(issueIds.filter(Boolean))].sort();
  if (uniqueIssueIds.length === 0) return;
  await dbOrTx.execute(sql`
    SELECT ${issues.id}
    FROM ${issues}
    WHERE ${inArray(issues.id, uniqueIssueIds)}
    ORDER BY ${issues.id}
    FOR UPDATE
  `);
}

/** Distinct blocker issue ids currently blocking any of `dependentIssueIds`. */
async function listCurrentBlockerIssueIdsFor(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  dependentIssueIds: string[],
): Promise<string[]> {
  if (dependentIssueIds.length === 0) return [];
  const rows = await dbOrTx
    .select({ blockerIssueId: issueRelations.issueId })
    .from(issueRelations)
    .where(
      and(
        eq(issueRelations.companyId, companyId),
        eq(issueRelations.type, "blocks"),
        inArray(issueRelations.relatedIssueId, dependentIssueIds),
      ),
    );
  return [...new Set(rows.map((row) => row.blockerIssueId))];
}

/**
 * All `blocked`-status dependents of `blockerIssueId`, regardless of
 * assignee. Companion to `listWakeableBlockedDependents`, which drops
 * unassigned candidates because it exists to decide wake targets — an eager
 * status recompute has no such restriction, since an unassigned `blocked`
 * issue with zero unresolved blockers is exactly as stranded as an assigned
 * one and nothing else will ever flip it.
 */
export async function listBlockedDependentIssueIds(
  dbOrTx: Db,
  companyId: string,
  blockerIssueId: string,
): Promise<string[]> {
  const rows = await dbOrTx
    .select({ id: issues.id })
    .from(issueRelations)
    .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
    .where(
      and(
        eq(issueRelations.companyId, companyId),
        eq(issueRelations.type, "blocks"),
        eq(issueRelations.issueId, blockerIssueId),
        eq(issues.status, "blocked"),
      ),
    );
  return rows.map((row) => row.id);
}

const BLOCKED_INBOX_TERMINAL_STATUSES = ["done", "cancelled"] as const;
// BLO-25410: NOT a lock predicate. Same reasoning as
// BLOCKER_ATTENTION_ACTIVE_RUN_STATUSES — a run here suppresses the blocked-inbox
// entry as "someone is on it", so `scheduled_retry` is excluded on purpose and
// enumeration is the safe form: an unknown status leaves the entry visible
// rather than silently hiding it. Do not convert to the terminal complement.
const BLOCKED_INBOX_ACTIVE_RUN_STATUSES = ["queued", "running"] as const;
const BLOCKED_INBOX_ACTIVE_WAKE_STATUSES = SUCCESSFUL_RUN_HANDOFF_LIVE_WAKE_STATUSES;
const BLOCKED_INBOX_PENDING_INTERACTION_STATUSES = ["pending"] as const;
const BLOCKED_INBOX_PENDING_APPROVAL_STATUSES = ["pending", "revision_requested"] as const;
const BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS = [
  RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation,
  RECOVERY_ORIGIN_KINDS.issueProductivityReview,
  RECOVERY_ORIGIN_KINDS.strandedIssueRecovery,
] as const;
const BLOCKED_INBOX_SUCCESSFUL_RUN_HANDOFF_ACTIONS = [
  "issue.successful_run_handoff_required",
  "issue.successful_run_handoff_resolved",
  "issue.successful_run_handoff_escalated",
] as const;

type BlockedInboxIssueRow = IssueRow & { labels?: IssueLabelRow[]; labelIds?: string[] };
type BlockedInboxInteractionRow = {
  id: string;
  issueId: string;
  kind: string;
  createdAt: Date;
};
type BlockedInboxApprovalRow = {
  approvalId: string;
  issueId: string;
  status: string;
  requestedByAgentId: string | null;
  requestedByUserId: string | null;
  createdAt: Date;
};

function issueRef(row: Pick<IssueRow, "id" | "identifier" | "title" | "status" | "priority" | "assigneeAgentId" | "assigneeUserId"> | null | undefined): IssueBlockedInboxIssueRef | null {
  if (!row) return null;
  return {
    id: row.id,
    identifier: row.identifier,
    title: row.title,
    status: row.status as IssueBlockedInboxIssueRef["status"],
    priority: row.priority as IssueBlockedInboxIssueRef["priority"],
    assigneeAgentId: row.assigneeAgentId,
    assigneeUserId: row.assigneeUserId,
  };
}

/**
 * PEN-3596: the issues-list search arms — one indexable id set per branch,
 * `UNION ALL`'d and aggregated to `MIN(rank)`, joined once.
 *
 * ── WHY A RANKED DERIVED TABLE AND NOT A PREDICATE ────────────────────────
 *
 * This replaces `issueSearchMatchCondition()`, which returned
 * `issues.id IN (<the same four arms, UNION'd>)` for the WHERE and left the
 * relevance ranking to a `CASE` in the ORDER BY that RE-DERIVED the same four
 * facts per candidate row. Three of those re-derivations are free (the
 * columns are already on the fetched row); the fourth was a correlated
 * `EXISTS` over `issue_comments`, and in production it was the single most
 * expensive thing the query did.
 *
 * Measured on the only production `EXPLAIN (ANALYZE, BUFFERS)` this question
 * has ever had (2026-11-06T11:34:23Z, Penstock, term `timeout`, 3,980ms total,
 * fully warm — PEN-3596 comment `c4b03742`):
 *
 *   SubPlan 2 -> Index Scan using issue_comments_company_issue_created_at_idx
 *     (actual time=2.054..2.054 rows=0.90 loops=1184)
 *     Rows Removed by Filter: 9   Buffers: shared hit=44998
 *
 *   2.054ms x 1,184 loops  = ~2,432ms  = ~61% of execution
 *   44,998 of 79,501 buffers          = 56.6% of ALL buffer traffic
 *
 * The loop count identifies the node beyond doubt: the `Nested Loop` emitted
 * 1,239 rows, the title arm matched 55, and 1,239 − 55 = 1,184 — exactly the
 * rows that fall past `WHEN titleStartsWith`/`WHEN titleContains` and reach
 * the comment arm of the `CASE`.
 *
 * ⛔ THIS IS THE SAME DEFECT CLASS PEN-5213 REMOVED FROM THE OTHER SORT KEY,
 * and it must be read that way rather than as an index gap. The cost was
 * CANDIDATE-bound, not page-bound: every row the WHERE admitted paid a
 * comment probe before `LIMIT` could discard it, so `limit=15` and
 * `limit=1000` cost the same. On a company with ~7.5x Penstock's candidate
 * set that one node alone projects past the 30s role `statement_timeout` —
 * which is what this row was filed for.
 *
 * ── WHY NOT THE TWO REMEDIES ALREADY ON THE RECORD ────────────────────────
 *
 * ⛔ NOT de-correlation (`id IN (SELECT ...)` in the sort key). That is
 * refuted lead 3 in `packages/db/src/issues-list-search-cost-shape.test.ts`
 * and the refutation stands on its own terms — but it would also make the
 * comment trigram scan run TWICE, once for the WHERE and once for the rank.
 * This shape runs it once and shares the result, so it is not that proposal.
 *
 * ⛔ NOT "the seed says the planner already flattens it". It does, at seed
 * size: that suite asserts `hashed SubPlan` with <=2 comment-scan loops, and
 * the in-line note this replaces priced the probe at ~0.01ms x 490 loops.
 * Production ran the same construct at 2.054ms x 1,184 loops with no hash —
 * a ~200x miss per loop. ⭐ A seed can measure a SHAPE; it cannot measure the
 * planner's CHOICE at production statistics, and this is the second time on
 * this row that a seeded number has been read as a production one (the first
 * was 0268's −11ms on a single-company corpus). Do not re-price this node
 * from a seed.
 *
 * ── THE SHAPE ─────────────────────────────────────────────────────────────
 *
 * Each arm is still a standalone indexable predicate served by its own
 * company-scoped trigram index — the three `issues` arms by migration 0268,
 * the comment arm by `issue_comments_company_body_search_idx` (0269). What is
 * new is that each arm also emits the rank it would have been assigned by the
 * `CASE`, and `MIN(rank)` over the group reproduces "first matching WHEN"
 * exactly, because the `CASE` branches are ordered by increasing rank. The
 * `GROUP BY` does the de-duplication the `UNION` used to do, so the candidate
 * set is byte-identical; `UNION ALL` is used because the aggregate dedupes.
 *
 * Ranks are the ORIGINAL ones and the ordering is unchanged:
 *   0 title starts-with · 1 title contains · 2 identifier starts-with
 *   3 identifier contains · 4 comment body contains · 5 description contains
 * The old `ELSE 6` arm is gone because it was unreachable: the join admits
 * only rows that matched at least one arm.
 *
 * ⚠️ The derived table is joined, NOT lateral, so it cannot reference the
 * outer `issues` at all. Accidental correlation is now a parse error rather
 * than a silent per-row re-scan — which is the failure this change removes.
 *
 * ⚠️ Exported, and extracted from `list()` rather than written inline, so the
 * shape itself is assertable: `issues-service.test.ts` renders this fragment
 * and fails if the arms collapse back to an `OR`, or if a correlated `EXISTS`
 * reappears. The cost-shape suite in `packages/db` proves the *Postgres*
 * behaviour against a hand-written copy, which by construction cannot notice
 * a revert here — this is the guard that can.
 *
 * ⚠️ Do not reintroduce an un-scoped trigram index on `issue_comments.body`;
 * 0269 dropped it deliberately (see its header).
 *
 * ⚠️ STATEMENT-TEXT NOTE for anyone classifying `paperclip-pg-0` timeouts:
 * the class-A (search) signature CHANGED with `0ec61da0` (#3539). It was 10
 * `ILIKE ... ESCAPE` occurrences plus a correlated `EXISTS`; it is now 6
 * `ILIKE ... ESCAPE` and no `EXISTS`. A classifier keyed on the old counts
 * reads post-deploy class-A statements as unclassifiable, which fails in the
 * "nothing to see" direction.
 *
 * ⛔ Keying on "the four searched columns" is NOT the fix — it absorbs the
 * company-search aggregate (`services/company-search.ts`, one `db.execute`),
 * which matches `issues.title`, `issues.identifier`, `issues.description` and
 * `issue_comments.body`, company-scoped, with the same `deleted_at IS NULL`,
 * and which is a DIFFERENT timeout population (PEN-5019 counts it in class D).
 * That key fails in the opposite direction and reaches the same wrong
 * conclusion — "class A did not collapse, so the fix did not work".
 *
 * ✅ Key on the CONJUNCTION of those four columns EACH carrying an explicit
 * `ILIKE ... ESCAPE '\'`. It is invariant across both class-A shapes (all 10
 * pre-change occurrences, all 6 of these), and company-search's aggregate
 * arms carry none — its `ESCAPE`s are all in `countArtifacts()`, which are
 * separate statements. Count COLUMNS, not occurrences:
 * `services/company-artifacts.ts` has three statements carrying 3-4
 * `ILIKE ... ESCAPE` each over `issues.title` / `issues.identifier`. Do not
 * weaken it to a disjunction either — the blocked-inbox list and count
 * statements are a lone `issue_comments.body ILIKE ... ESCAPE '\'`.
 *
 * ℹ️ `issues.description ILIKE ... ESCAPE '\'` is, measured 2026-11-09, the
 * only one of the four fragments unique to this statement among PRODUCTION
 * statements, so it works as a single-line marker where a multi-line
 * conjunction is awkward to grep over a log. (Tree-wide it also appears in
 * `__tests__/issue-list-analyze-probe-postgres.test.ts` and
 * `__tests__/issue-list-timeout-explain-postgres.test.ts`, which build their
 * own probe statements from test-only constants.) It is sufficient, not
 * necessary: it dies the moment the description arm moves.
 */
export const ISSUE_SEARCH_ARMS_ALIAS = "issue_search_arms";

/**
 * Alias of the deferred-join page subquery in `list()` (PEN-3596).
 *
 * Distinct from {@link ISSUE_SEARCH_ARMS_ALIAS}: the arms table answers "which
 * issues match the search term, and at what rank", and this one answers "which
 * `limit` of those, in which order, is this page". On a search they nest --
 * the arms join lives INSIDE this subquery -- so both aliases appear in one
 * statement and neither may be renamed to the other.
 */
export const ISSUE_LIST_PAGE_ALIAS = "issue_list_page";

export function issueSearchArmsSubquery(
  companyId: string,
  startsWithPattern: string,
  containsPattern: string,
): SQL {
  const alias = sql.identifier(ISSUE_SEARCH_ARMS_ALIAS);
  return sql`(
    SELECT arm.issue_id AS issue_id, MIN(arm.search_rank) AS search_rank
    FROM (
      SELECT ${issues.id} AS issue_id,
             CASE WHEN ${issues.title} ILIKE ${startsWithPattern} ESCAPE '\\' THEN 0 ELSE 1 END AS search_rank
      FROM ${issues}
      WHERE ${issues.companyId} = ${companyId}
        AND ${issues.title} ILIKE ${containsPattern} ESCAPE '\\'
      UNION ALL
      SELECT ${issues.id},
             CASE WHEN ${issues.identifier} ILIKE ${startsWithPattern} ESCAPE '\\' THEN 2 ELSE 3 END
      FROM ${issues}
      WHERE ${issues.companyId} = ${companyId}
        AND ${issues.identifier} ILIKE ${containsPattern} ESCAPE '\\'
      UNION ALL
      SELECT ${issueComments.issueId}, 4
      FROM ${issueComments}
      WHERE ${issueComments.companyId} = ${companyId}
        AND ${issueComments.deletedAt} IS NULL
        AND ${issueComments.body} ILIKE ${containsPattern} ESCAPE '\\'
      UNION ALL
      SELECT ${issues.id}, 5
      FROM ${issues}
      WHERE ${issues.companyId} = ${companyId}
        AND ${issues.description} ILIKE ${containsPattern} ESCAPE '\\'
    ) arm
    GROUP BY arm.issue_id
  ) ${alias}`;
}

/** A column of the joined {@link issueSearchArmsSubquery} derived table, fully qualified. */
function searchArmsColumn(column: "issue_id" | "search_rank"): SQL {
  return sql`${sql.identifier(ISSUE_SEARCH_ARMS_ALIAS)}.${sql.identifier(column)}`;
}

/** The join predicate binding {@link issueSearchArmsSubquery} to the outer `issues` row. */
export function issueSearchArmsJoinOn(): SQL {
  return sql`${searchArmsColumn("issue_id")} = ${issues.id}`;
}

/** The relevance sort key, read straight off the joined arms rather than recomputed per row. */
export function issueSearchRankExpr(): SQL<number> {
  return sql<number>`${searchArmsColumn("search_rank")}`;
}

function hasPlanDocumentCondition(companyId: string, hasPlanDocument: boolean): SQL {
  const existsPlanDocument = sql<boolean>`
    EXISTS (
      SELECT 1
      FROM ${issueDocuments}
      WHERE ${issueDocuments.companyId} = ${companyId}
        AND ${issueDocuments.issueId} = ${issues.id}
        AND ${issueDocuments.key} = 'plan'
    )
  `;
  return hasPlanDocument ? existsPlanDocument : sql<boolean>`NOT ${existsPlanDocument}`;
}

function isoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function attentionBase(input: {
  state: IssueBlockedInboxAttention["state"];
  reason: IssueBlockedInboxAttention["reason"];
  severity: IssueBlockedInboxAttention["severity"];
  stoppedSinceAt: Date | string | null | undefined;
  owner: IssueBlockedInboxAttention["owner"];
  action: IssueBlockedInboxAttention["action"];
  sourceIssue: IssueBlockedInboxIssueRef | null;
  leafIssue?: IssueBlockedInboxIssueRef | null;
  recoveryIssue?: IssueBlockedInboxIssueRef | null;
  approvalId?: string | null;
  interactionId?: string | null;
  overdueInteractionId?: string | null;
  sampleIssueIdentifier?: string | null;
  externalDetailsRedacted?: boolean;
}): IssueBlockedInboxAttention {
  return {
    kind: "blocked",
    state: input.state,
    reason: input.reason,
    severity: input.severity,
    stoppedSinceAt: isoDate(input.stoppedSinceAt),
    owner: input.owner,
    action: input.action,
    sourceIssue: input.sourceIssue,
    leafIssue: input.leafIssue ?? null,
    recoveryIssue: input.recoveryIssue ?? null,
    approvalId: input.approvalId ?? null,
    interactionId: input.interactionId ?? null,
    // PEN-4193: defaulted here but normally stamped by `setAttention`, which
    // knows the row id and so cannot forget. Callers may pass it explicitly.
    overdueInteractionId: input.overdueInteractionId ?? null,
    sampleIssueIdentifier:
      input.sampleIssueIdentifier
      ?? input.leafIssue?.identifier
      ?? input.recoveryIssue?.identifier
      ?? input.sourceIssue?.identifier
      ?? null,
    redaction: {
      externalDetailsRedacted: input.externalDetailsRedacted ?? false,
      secretFieldsOmitted: true,
    },
  };
}

function readSuccessfulRunHandoffFromActivity(row: {
  action: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
}): SuccessfulRunHandoffState | null {
  const details = row.details ?? {};
  const state =
    row.action === "issue.successful_run_handoff_required"
      ? "required"
      : row.action === "issue.successful_run_handoff_resolved"
        ? "resolved"
        : row.action === "issue.successful_run_handoff_escalated"
          ? "escalated"
          : null;
  if (!state) return null;

  const detectedProgressSummary =
    readStringFromRecord(details, "detectedProgressSummary")
    ?? readStringFromRecord(details, "detected_progress_summary")
    ?? null;

  return {
    state,
    required: state === "required",
    hasLiveContinuation: false,
    sourceRunId:
      readStringFromRecord(details, "sourceRunId")
      ?? readStringFromRecord(details, "source_run_id")
      ?? readStringFromRecord(details, "resumeFromRunId")
      ?? row.runId
      ?? null,
    correctiveRunId:
      readStringFromRecord(details, "correctiveRunId")
      ?? readStringFromRecord(details, "corrective_run_id")
      ?? (state !== "required" ? row.runId : null),
    assigneeAgentId:
      readStringFromRecord(details, "assigneeAgentId")
      ?? readStringFromRecord(details, "agentId")
      ?? row.agentId
      ?? null,
    detectedProgressSummary: detectedProgressSummary ? redactSensitiveText(detectedProgressSummary) : null,
    createdAt: row.createdAt,
  };
}

async function listSuccessfulRunHandoffMapForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
  options?: { hydrateLiveness?: boolean },
): Promise<Map<string, SuccessfulRunHandoffState>> {
  const uniqueIssueIds = [...new Set(issueIds)];
  const states = new Map<string, SuccessfulRunHandoffState>();
  if (uniqueIssueIds.length === 0) return states;

  for (const issueIdChunk of chunkList(uniqueIssueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
    const rows = await dbOrTx
      .select({
        entityId: activityLog.entityId,
        action: activityLog.action,
        agentId: activityLog.agentId,
        runId: activityLog.runId,
        details: activityLog.details,
        createdAt: activityLog.createdAt,
      })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.entityType, "issue"),
        inArray(activityLog.entityId, issueIdChunk),
        inArray(activityLog.action, [...BLOCKED_INBOX_SUCCESSFUL_RUN_HANDOFF_ACTIONS]),
      ))
      .orderBy(activityLog.entityId, desc(activityLog.createdAt), desc(activityLog.id));

    for (const row of rows as Array<{
      entityId: string;
      action: string;
      agentId: string | null;
      runId: string | null;
      details: Record<string, unknown> | null;
      createdAt: Date;
    }>) {
      if (states.has(row.entityId)) continue;
      const state = readSuccessfulRunHandoffFromActivity(row);
      if (state) states.set(row.entityId, state);
    }
  }

  // Before liveness: a handoff on a closed issue is moot regardless of whether
  // this caller wants liveness hydrated (BLO-16074). Unconditional here because
  // every caller of this helper is a read path; the route-side twin takes a
  // `foldTerminal` opt-out because one of its callers gates an activity-row write.
  await resolveSuccessfulRunHandoffForTerminalIssues(dbOrTx, companyId, states);
  await resolveSuccessfulRunHandoffForLaterContinuation(dbOrTx, companyId, states);
  return options?.hydrateLiveness === false
    ? states
    : hydrateSuccessfulRunHandoffLiveness(dbOrTx, companyId, states);
}


function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactExternalWaitDescription(
  description: string | null | undefined,
  external: { owner: string; action: string } | null,
) {
  if (!description) return null;
  let redacted = description
    .split(/\r?\n/)
    .filter((line) => !/^\s*external\s+(?:owner|action)\s*:/i.test(line))
    .join("\n");

  for (const value of [external?.owner, external?.action]) {
    if (!value) continue;
    redacted = redacted.replace(new RegExp(escapeRegExp(value), "gi"), "[redacted external wait detail]");
  }

  redacted = redacted.replace(/\n{3,}/g, "\n\n").trim();
  return redacted.length > 0 ? redacted : null;
}

function blockedInboxResponseDescription(entry: BlockedInboxAttentionEntry, row: BlockedInboxIssueRow) {
  if (!entry.attention.redaction.externalDetailsRedacted) return row.description;
  // BLO-31839: redact with the needles the classifier actually parsed, never by re-parsing
  // `row.description`. The classifier reads the full graph description; `row.description` is
  // the `ISSUE_LIST_DESCRIPTION_MAX_CHARS` preview. For a park declared past that cutoff —
  // exactly the population the parity fix newly surfaces — re-parsing returns `null` by
  // construction, so the needle set was empty and this returned an unredacted preview while
  // `externalDetailsRedacted: true` asserted otherwise. Carrying the parsed pair makes "what
  // decided redaction" and "what performed it" the same string.
  return redactExternalWaitDescription(row.description, entry.externalWait);
}

/**
 * The two response fields that have to move together whenever a caller asks for blocked-inbox
 * attention.
 *
 * BLO-32045: `blockedInboxAttention.redaction.externalDetailsRedacted` is not a property of the
 * issue, it is a claim about *this response's* `description`. Attaching the verdict without also
 * overriding the description publishes a claim the caller has no way to check. Two paths serve
 * this shape — `listBlockedInboxIssues` and `list({ includeBlockedInboxAttention })` — and only
 * the first redacted, so the flag was false on the general path for every externally-parked row
 * (a strictly wider population than the late-declared case BLO-31839 fixed, which additionally
 * needed the declaration to sit past `ISSUE_LIST_DESCRIPTION_MAX_CHARS`). Emitting both fields
 * from one place is what makes "asserted redacted" and "actually redacted" hard to separate
 * again. `entry.externalWait` stays internal: it holds the very strings being removed.
 *
 * Two limits of this flag, recorded so a later reader does not over-read it:
 *
 * 1. It is a **response-consistency invariant, not a disclosure boundary.** Do not build an
 *    access-control decision on it. `list()` matches `q` with `${issues.description} ILIKE …`
 *    against the *full* column, so `?includeBlockedInboxAttention=true&q=<owner>` still returns
 *    the row — body redacted, presence confirming the guess. The same string is also available
 *    by simply omitting the flag. The blocked-inbox path does not have this property: its `q`
 *    filters in JS over `blockedInboxSearchText`, which reads the redacted description.
 * 2. The two paths agree on the returned description because **both now apply
 *    `projectIssueListDescription`**. PEN-4450 is the point this stopped being free: the
 *    projection selects one code point past the cap, so the mapper is a real trim rather
 *    than the identity, and `list()` — which previously had no post-step at all — would
 *    have become the wrong one. Both apply it before redaction, which operates on the
 *    trimmed preview. `descriptionTruncated` describes the STORED column, not the redacted
 *    value, and so survives redaction unchanged: "there is more text than you were given"
 *    and "some of what you were given was removed" are independent claims and both are
 *    true here. The cross-endpoint equality test couples the two paths; if a third
 *    consumer of `issueListSelect` appears without the mapper, it fails there.
 */
function blockedInboxAttentionResponseFields(
  entry: BlockedInboxAttentionEntry | undefined,
  row: BlockedInboxIssueRow,
) {
  if (!entry) return { description: row.description, blockedInboxAttention: null };
  return {
    description: blockedInboxResponseDescription(entry, row),
    blockedInboxAttention: entry.attention,
  };
}

function blockedInboxSearchText(entry: BlockedInboxAttentionEntry, row: BlockedInboxIssueRow) {
  const attention = entry.attention;
  return [
    row.identifier,
    row.title,
    blockedInboxResponseDescription(entry, row),
    attention.sourceIssue?.identifier,
    attention.sourceIssue?.title,
    attention.leafIssue?.identifier,
    attention.leafIssue?.title,
    attention.recoveryIssue?.identifier,
    attention.recoveryIssue?.title,
    attention.action.label,
    attention.action.detail,
  ]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" ")
    .toLowerCase();
}

function blockedInboxSeverityRank(severity: IssueBlockedInboxAttention["severity"]) {
  switch (severity) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    case "low":
      return 3;
  }
}

function issuePriorityRank(priority: string) {
  switch (priority) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    case "low":
      return 3;
    default:
      return 4;
  }
}

function compareBlockedInboxRows(
  left: BlockedInboxIssueRow & { blockedInboxAttention: IssueBlockedInboxAttention; lastActivityAt?: Date | null },
  right: BlockedInboxIssueRow & { blockedInboxAttention: IssueBlockedInboxAttention; lastActivityAt?: Date | null },
) {
  const leftAttention = left.blockedInboxAttention;
  const rightAttention = right.blockedInboxAttention;
  const severity = blockedInboxSeverityRank(leftAttention.severity)
    - blockedInboxSeverityRank(rightAttention.severity);
  if (severity !== 0) return severity;

  const leftStopped = leftAttention.stoppedSinceAt
    ? new Date(leftAttention.stoppedSinceAt).getTime()
    : Number.POSITIVE_INFINITY;
  const rightStopped = rightAttention.stoppedSinceAt
    ? new Date(rightAttention.stoppedSinceAt).getTime()
    : Number.POSITIVE_INFINITY;
  if (leftStopped !== rightStopped) return leftStopped - rightStopped;

  const priority = issuePriorityRank(left.priority) - issuePriorityRank(right.priority);
  if (priority !== 0) return priority;

  const leftActivity = left.lastActivityAt ? new Date(left.lastActivityAt).getTime() : new Date(left.updatedAt).getTime();
  const rightActivity = right.lastActivityAt ? new Date(right.lastActivityAt).getTime() : new Date(right.updatedAt).getTime();
  if (leftActivity !== rightActivity) return rightActivity - leftActivity;

  return right.id.localeCompare(left.id);
}

/**
 * The attention verdict plus the external-wait pair the classifier parsed to reach it.
 *
 * BLO-31839: these travel together deliberately. `redaction.externalDetailsRedacted` is a
 * promise that the owner/action strings were removed from the response, and the only way to
 * keep that promise is to redact with the same values that set the flag. Re-deriving them
 * from the response projection silently breaks for any park declared past
 * `ISSUE_LIST_DESCRIPTION_MAX_CHARS`, which is precisely the population the parity fix
 * surfaces. `externalWait` is non-null iff the entry took the `external_wait` branch, and it
 * is internal — it must never be serialized, since it holds the values being redacted.
 */
type BlockedInboxAttentionEntry = {
  attention: IssueBlockedInboxAttention;
  externalWait: { owner: string; action: string } | null;
};

async function listIssueBlockedInboxAttentionMap(
  dbOrTx: any,
  companyId: string,
  issueRows: BlockedInboxIssueRow[],
): Promise<Map<string, BlockedInboxAttentionEntry>> {
  const rowIssueIds = [...new Set(issueRows.map((row) => row.id))];
  const result = new Map<string, BlockedInboxAttentionEntry>();
  // PEN-4193: overdue pending cards keyed by the row they sit on. Declared here and filled
  // below, before the reason ladder runs, so `setAttention` can stamp EVERY branch without
  // each branch remembering to. That is the actual fix: the bug was not that one branch got
  // the wrong value, it was that exactly one branch of seven carried the card at all, so any
  // row claimed earlier in the ladder reported no overdue card however long it had waited.
  // Stamping centrally means a branch added later inherits the behaviour instead of
  // silently reintroducing the hole.
  const overdueInteractionIdByIssueId = new Map<string, string>();
  const setAttention = (
    issueId: string,
    attention: IssueBlockedInboxAttention,
    externalWait: { owner: string; action: string } | null = null,
  ) => result.set(issueId, {
    attention: {
      ...attention,
      overdueInteractionId:
        attention.overdueInteractionId ?? overdueInteractionIdByIssueId.get(issueId) ?? null,
    },
    externalWait,
  });
  if (rowIssueIds.length === 0) return result;

  const [graphIssueRows, graphRelationRows, companyAgentRows] = await Promise.all([
    dbOrTx
      .select()
      .from(issues)
      .where(and(
        eq(issues.companyId, companyId),
        visibleIssueCondition(),
        ne(issues.status, "done"),
      )),
    dbOrTx
      .select({
        companyId: issueRelations.companyId,
        blockerIssueId: issueRelations.issueId,
        blockedIssueId: issueRelations.relatedIssueId,
      })
      .from(issueRelations)
      .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"))),
    dbOrTx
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
      .from(agents)
      .where(eq(agents.companyId, companyId)),
  ]);

  const graphIssues = graphIssueRows as IssueRow[];
  const graphRelations = graphRelationRows as Array<{ companyId: string; blockerIssueId: string; blockedIssueId: string }>;
  const companyAgents = companyAgentRows as Array<{
    id: string;
    companyId: string;
    name: string;
    role: string;
    title: string | null;
    status: string;
    pauseReason: string | null;
    runtimeConfig: Record<string, unknown> | null;
    reportsTo: string | null;
  }>;
  const graphIssueIds = graphIssues.map((issue) => issue.id);
  const issuesById = new Map<string, IssueRow>(graphIssues.map((issue) => [issue.id, issue]));

  const [
    activeRunRows,
    wakeRows,
    scheduledRetryRows,
    interactionRows,
    approvalRows,
    handoffMap,
    blockerAttentionByIssueId,
  ] = await Promise.all([
    graphIssueIds.length === 0
      ? Promise.resolve([])
      : dbOrTx
          .select({
            companyId: heartbeatRuns.companyId,
            issueId: sql<string | null>`coalesce(
              ${heartbeatRuns.contextSnapshot} ->> 'issueId',
              ${heartbeatRuns.contextSnapshot} ->> 'taskId'
            )`,
            agentId: heartbeatRuns.agentId,
            status: heartbeatRuns.status,
          })
          .from(heartbeatRuns)
          .where(and(
            eq(heartbeatRuns.companyId, companyId),
            inArray(heartbeatRuns.status, [...BLOCKED_INBOX_ACTIVE_RUN_STATUSES]),
            inArray(sql<string>`coalesce(
              ${heartbeatRuns.contextSnapshot} ->> 'issueId',
              ${heartbeatRuns.contextSnapshot} ->> 'taskId'
            )`, graphIssueIds),
          )),
    // PEN-6104: this `coalesce` is ATTRIBUTION -- "which single issue does this
    // wake belong to" -- and it is correct here, because the blocked inbox counts
    // each wake against exactly one row. ⛔ It is NOT interchangeable with the
    // four-arm DISJUNCTION in `wakeRequestTargetsIssue`, which asks MEMBERSHIP:
    // "does this wake target issue X". `coalesce` returns the FIRST non-null key,
    // so a row whose `_paperclipWakeContext.issueId` names a different issue than
    // its top-level `issueId` is attributed to the top level only and is invisible
    // to a `coalesce` lookup on the nested one. Measured, not assumed:
    // `packages/db/src/agent-wakeup-payload-index-shape.bench.ts` seeds exactly
    // that row and reports disjunction 1 / coalesce 0.
    //
    // The two are therefore deliberately different and must stay so. The reason
    // it matters beyond documentation: PEN-6104's candidate 3 proposed persisting
    // THIS expression as a generated column and indexing it to serve the
    // membership query. The same bench measures that substitution finding 0 rows,
    // i.e. silently dropping wake history. Do not collapse them in either
    // direction.
    graphIssueIds.length === 0
      ? Promise.resolve([])
      : dbOrTx
          .select({
            companyId: agentWakeupRequests.companyId,
            issueId: sql<string | null>`coalesce(
              ${agentWakeupRequests.payload} ->> 'issueId',
              ${agentWakeupRequests.payload} ->> 'taskId',
              ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
              ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
            )`,
            agentId: agentWakeupRequests.agentId,
            status: agentWakeupRequests.status,
          })
          .from(agentWakeupRequests)
          .where(and(
            eq(agentWakeupRequests.companyId, companyId),
            inArray(agentWakeupRequests.status, [...BLOCKED_INBOX_ACTIVE_WAKE_STATUSES]),
            inArray(sql<string>`coalesce(
              ${agentWakeupRequests.payload} ->> 'issueId',
              ${agentWakeupRequests.payload} ->> 'taskId',
              ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
              ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
            )`, graphIssueIds),
          )),
    graphIssueIds.length === 0
      ? Promise.resolve([])
      : dbOrTx
          .select({
            companyId: heartbeatRuns.companyId,
            issueId: sql<string | null>`coalesce(
              ${heartbeatRuns.contextSnapshot} ->> 'issueId',
              ${heartbeatRuns.contextSnapshot} ->> 'taskId'
            )`,
            agentId: heartbeatRuns.agentId,
            status: heartbeatRuns.status,
          })
          .from(heartbeatRuns)
          .where(and(
            eq(heartbeatRuns.companyId, companyId),
            eq(heartbeatRuns.status, "scheduled_retry"),
            inArray(sql<string>`coalesce(
              ${heartbeatRuns.contextSnapshot} ->> 'issueId',
              ${heartbeatRuns.contextSnapshot} ->> 'taskId'
            )`, graphIssueIds),
          )),
    graphIssueIds.length === 0
      ? Promise.resolve([])
      : dbOrTx
          .select({
            id: issueThreadInteractions.id,
            issueId: issueThreadInteractions.issueId,
            kind: issueThreadInteractions.kind,
            createdAt: issueThreadInteractions.createdAt,
          })
          .from(issueThreadInteractions)
          .where(and(
            eq(issueThreadInteractions.companyId, companyId),
            inArray(issueThreadInteractions.status, [...BLOCKED_INBOX_PENDING_INTERACTION_STATUSES]),
            inArray(issueThreadInteractions.issueId, graphIssueIds),
          )),
    graphIssueIds.length === 0
      ? Promise.resolve([])
      : dbOrTx
          .select({
            approvalId: approvals.id,
            issueId: issueApprovals.issueId,
            status: approvals.status,
            requestedByAgentId: approvals.requestedByAgentId,
            requestedByUserId: approvals.requestedByUserId,
            createdAt: approvals.createdAt,
          })
          .from(issueApprovals)
          .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
          .where(and(
            eq(issueApprovals.companyId, companyId),
            eq(approvals.companyId, companyId),
            inArray(approvals.status, [...BLOCKED_INBOX_PENDING_APPROVAL_STATUSES]),
            inArray(issueApprovals.issueId, graphIssueIds),
          )),
    listSuccessfulRunHandoffMapForIssues(dbOrTx, companyId, rowIssueIds, { hydrateLiveness: false }),
    // Resolve the union of blocked roots once. Calling this from the row loop
    // turns every blocked-inbox read into an N+1 graph traversal on companies
    // with a large stopped-work backlog.
    listIssueBlockerAttentionMap(dbOrTx, companyId, issueRows),
  ]);

  const pendingInteractions = (interactionRows as BlockedInboxInteractionRow[]).map((row) => ({
    companyId,
    issueId: row.issueId,
    status: "pending",
    createdAt: row.createdAt,
  }));
  const pendingApprovals = (approvalRows as BlockedInboxApprovalRow[]).map((row) => ({
    companyId,
    issueId: row.issueId,
    status: "pending",
  }));

  const openRecoveryIssues = graphIssues
    .filter((issue) => BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS.includes(issue.originKind as typeof BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS[number]))
    .filter((issue) => !BLOCKED_INBOX_TERMINAL_STATUSES.includes(issue.status as typeof BLOCKED_INBOX_TERMINAL_STATUSES[number]))
    .flatMap((issue) => {
      const entries = [{ companyId, issueId: issue.id, status: issue.status }];
      if (issue.originKind === RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation) {
        const parsed = parseIssueGraphLivenessIncidentKey(issue.originId);
        if (parsed?.companyId === companyId) {
          entries.push({ companyId, issueId: parsed.issueId, status: issue.status });
          entries.push({ companyId, issueId: parsed.leafIssueId, status: issue.status });
        }
      } else if (
        (issue.originKind === RECOVERY_ORIGIN_KINDS.issueProductivityReview ||
          issue.originKind === RECOVERY_ORIGIN_KINDS.strandedIssueRecovery) && issue.originId
      ) {
        entries.push({ companyId, issueId: issue.originId, status: issue.status });
      }
      return entries;
    });

  // BLO-22660: one clock for both staleness passes. The classifier below and the ladder's
  // `interactionCutoffMs` judge the same cards against the same threshold, so reading the
  // clock twice lets a card that crosses 24h between them be fresh to one and stale to the
  // other. recovery/service.ts shares a single `now` through `sharedInput` for exactly this
  // reason; this makes the same property hold here by construction rather than by the gap
  // between the two reads being small.
  const now = new Date();
  const findings = classifyIssueGraphLiveness({
    issues: graphIssues.map((issue) => ({
      id: issue.id,
      companyId: issue.companyId,
      identifier: issue.identifier,
      title: issue.title,
      status: issue.status,
      projectId: issue.projectId,
      goalId: issue.goalId,
      parentId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
      createdByAgentId: issue.createdByAgentId,
      createdByUserId: issue.createdByUserId,
      executionPolicy: issue.executionPolicy,
      executionState: issue.executionState,
      monitorNextCheckAt: issue.monitorNextCheckAt,
      monitorAttemptCount: issue.monitorAttemptCount,
      // BLO-27912: keep this call site in step with the recovery sweep's own projection in
      // recovery/service.ts. A park invisible to one of the two classifier callers would
      // suppress in one surface and re-fire in the other.
      parkedUntil: issue.parkedUntil,
      hasExternalWaitOwner: externalWaitFromDescription(issue.description ?? null) !== null,
    })),
    relations: graphRelations,
    agents: companyAgents,
    activeRuns: (activeRunRows as Array<{ companyId: string; issueId: string | null; agentId: string | null; status: string }>)
      .flatMap((row) => row.issueId
        ? [{ companyId: row.companyId, issueId: row.issueId, agentId: row.agentId, status: row.status }]
        : []),
    queuedWakeRequests: [
      ...(wakeRows as Array<{ companyId: string; issueId: string | null; agentId: string | null; status: string }>),
      ...(scheduledRetryRows as Array<{ companyId: string; issueId: string | null; agentId: string | null; status: string }>),
    ]
      .flatMap((row) => row.issueId
        ? [{ companyId: row.companyId, issueId: row.issueId, agentId: row.agentId, status: row.status }]
        : []),
    pendingInteractions,
    pendingApprovals,
    openRecoveryIssues,
    now,
  });
  const findingByIssueId = new Map<string, IssueLivenessFinding>();
  for (const finding of findings) {
    if (!findingByIssueId.has(finding.issueId)) findingByIssueId.set(finding.issueId, finding);
  }

  // BLO-22660: live cards only. This map short-circuits the reason ladder below *ahead of*
  // the classifier finding, so feeding `createdAt` to the classifier is necessary but not
  // sufficient on this surface -- a stale card would still be reported as
  // `awaiting_decision` / `pending_board_decision` / medium / owner "Board", i.e. the row
  // reads as owned by someone who has not answered in weeks. That is the exact claim this
  // issue exists to stop making, so a provably-stale card falls through to the finding
  // branch and the operator gets `in_review_without_action_path` naming the stale card.
  // The stale row is kept in `staleInteractionByIssueId` rather than dropped, because that
  // finding's recommended action is "resolve or withdraw the card" -- an instruction that
  // needs the card's id to be actionable. Both maps are built in one pass so a row can only
  // ever land in exactly one of them.
  // Pending approvals are deliberately NOT aged the same way: the classifier does not age
  // them either, and bounding them is separate work with its own evidence.
  const interactionCutoffMs = now.getTime() - PENDING_INTERACTION_MAX_AGE_MS;
  const interactionByIssueId = new Map<string, BlockedInboxInteractionRow>();
  const staleInteractionByIssueId = new Map<string, BlockedInboxInteractionRow>();
  for (const row of interactionRows as BlockedInboxInteractionRow[]) {
    // Fail open exactly as the classifier does: only a card we can prove is stale is dropped.
    const createdAtMs = row.createdAt instanceof Date ? row.createdAt.getTime() : NaN;
    if (Number.isFinite(createdAtMs) && createdAtMs <= interactionCutoffMs) {
      if (!staleInteractionByIssueId.has(row.issueId)) staleInteractionByIssueId.set(row.issueId, row);
      // PEN-4193: keyed on the row the card actually sits on. The finding branch below also
      // names a stale card, but it keys on `finding.recoveryIssueId` -- a different row in
      // every dependency-path form -- so it answers "which card does this finding's
      // recommended action refer to", not "is anything overdue on this row". Both are wanted;
      // they are not substitutes, which is why this is a separate map and a separate field.
      if (!overdueInteractionIdByIssueId.has(row.issueId)) {
        overdueInteractionIdByIssueId.set(row.issueId, row.id);
      }
      continue;
    }
    if (!interactionByIssueId.has(row.issueId)) interactionByIssueId.set(row.issueId, row);
  }
  const approvalByIssueId = new Map<string, BlockedInboxApprovalRow>();
  for (const row of approvalRows as BlockedInboxApprovalRow[]) {
    // BLO-47469: a `pending` card waits on the board; a `revision_requested` one waits on its
    // requester. When a row carries both, the board decision is the one to surface.
    const existing = approvalByIssueId.get(row.issueId);
    if (!existing || (existing.status !== "pending" && row.status === "pending")) {
      approvalByIssueId.set(row.issueId, row);
    }
  }
  const liveHandoffRunIssueIds = new Set([
    ...(activeRunRows as Array<{ issueId: string | null }>),
    ...(scheduledRetryRows as Array<{ issueId: string | null }>),
  ].flatMap((row) => row.issueId ? [row.issueId] : []));
  const liveHandoffWakeIssueIds = new Set(
    (wakeRows as Array<{ issueId: string | null }>).flatMap((row) => row.issueId ? [row.issueId] : []),
  );

  for (const row of issueRows) {
    if (row.companyId !== companyId || BLOCKED_INBOX_TERMINAL_STATUSES.includes(row.status as typeof BLOCKED_INBOX_TERMINAL_STATUSES[number]) || row.hiddenAt) {
      continue;
    }
    const source = issueRef(row);
    const handoff = handoffMap.get(row.id);
    const hasLiveHandoffContinuation = Boolean(
      handoff?.state === "required"
      && (liveHandoffRunIssueIds.has(row.id) || liveHandoffWakeIssueIds.has(row.id))
    );
    if (handoff && !hasLiveHandoffContinuation && (handoff.required || handoff.state === "escalated")) {
      setAttention(row.id, attentionBase({
        state: "missing_disposition",
        reason: "missing_successful_run_disposition",
        severity: "high",
        stoppedSinceAt: handoff.createdAt ?? row.updatedAt,
        owner: {
          type: row.assigneeAgentId ? "agent" : row.assigneeUserId ? "user" : "unknown",
          agentId: row.assigneeAgentId,
          userId: row.assigneeUserId,
          label: null,
        },
        action: {
          label: "Choose disposition",
          detail: "Choose exactly one final disposition: done, cancelled, review/input, blocked with owner, delegated follow-up, or queued continuation.",
        },
        sourceIssue: source,
      }));
      continue;
    }

    if (BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS.includes(row.originKind as typeof BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS[number])) {
      let sourceIssue: IssueBlockedInboxIssueRef | null = null;
      let leafIssue: IssueBlockedInboxIssueRef | null = null;
      if (row.originKind === RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation) {
        const parsed = parseIssueGraphLivenessIncidentKey(row.originId);
        if (parsed?.companyId === companyId) {
          sourceIssue = issueRef(issuesById.get(parsed.issueId));
          leafIssue = issueRef(issuesById.get(parsed.leafIssueId));
        }
      } else if (
        (row.originKind === RECOVERY_ORIGIN_KINDS.issueProductivityReview ||
          row.originKind === RECOVERY_ORIGIN_KINDS.strandedIssueRecovery) && row.originId
      ) {
        sourceIssue = issueRef(issuesById.get(row.originId));
      }
      setAttention(row.id, attentionBase({
        state: "recovery_open",
        reason: "open_recovery_issue",
        severity: "high",
        stoppedSinceAt: row.createdAt,
        owner: {
          type: row.assigneeAgentId ? "agent" : row.assigneeUserId ? "user" : "unknown",
          agentId: row.assigneeAgentId,
          userId: row.assigneeUserId,
          label: null,
        },
        action: {
          label: "Resolve recovery",
          detail: "Restore a live path for the source work or record why this recovery issue is a false positive.",
        },
        sourceIssue: sourceIssue ?? source,
        leafIssue,
        recoveryIssue: source,
      }));
      continue;
    }

    const interaction = interactionByIssueId.get(row.id);
    if (interaction) {
      const isUserQuestion = interaction.kind === "ask_user_questions" && Boolean(row.assigneeUserId);
      setAttention(row.id, attentionBase({
        state: "awaiting_decision",
        reason: isUserQuestion ? "pending_user_decision" : "pending_board_decision",
        severity: "medium",
        stoppedSinceAt: interaction.createdAt,
        owner: isUserQuestion
          ? { type: "user", agentId: null, userId: row.assigneeUserId, label: null }
          : { type: "board", agentId: null, userId: null, label: "Board" },
        action: {
          label: isUserQuestion ? "Answer question" : "Answer confirmation",
          detail: "Respond to the pending issue-thread interaction so the assignee has a live next action.",
        },
        sourceIssue: source,
        interactionId: interaction.id,
      }));
      continue;
    }

    const approval = approvalByIssueId.get(row.id);
    if (approval && approval.status === "revision_requested") {
      setAttention(row.id, attentionBase({
        state: "awaiting_decision",
        reason: "pending_approval_revision",
        severity: "medium",
        stoppedSinceAt: approval.createdAt,
        owner: {
          type: approval.requestedByAgentId ? "agent" : approval.requestedByUserId ? "user" : "unknown",
          agentId: approval.requestedByAgentId,
          userId: approval.requestedByUserId,
          label: null,
        },
        action: {
          label: "Resubmit or withdraw approval",
          detail: "The board requested revision on the linked approval; the requester must resubmit it with the objection answered or withdraw it.",
        },
        sourceIssue: source,
        approvalId: approval.approvalId,
      }));
      continue;
    }
    if (approval) {
      setAttention(row.id, attentionBase({
        state: "awaiting_decision",
        reason: "pending_board_decision",
        severity: "medium",
        stoppedSinceAt: approval.createdAt,
        owner: { type: "board", agentId: null, userId: null, label: "Board" },
        action: {
          label: "Decide approval",
          detail: "Approve, reject, or request revision on the linked approval.",
        },
        sourceIssue: source,
        approvalId: approval.approvalId,
      }));
      continue;
    }

    const finding = findingByIssueId.get(row.id);
    if (finding) {
      const leaf = finding.dependencyPath.length > 1
        ? issuesById.get(finding.dependencyPath[finding.dependencyPath.length - 1]!.issueId)
        : issuesById.get(finding.recoveryIssueId);
      const ownerAgentId = finding.state === "blocked_by_unassigned_issue"
        ? null
        : finding.recommendedOwnerAgentId ?? row.assigneeAgentId ?? leaf?.assigneeAgentId ?? null;
      setAttention(row.id, attentionBase({
        state: "needs_attention",
        reason: finding.state as IssueBlockedInboxAttention["reason"],
        severity: finding.state === "blocked_by_assigned_backlog_issue"
          || finding.state === "in_review_without_action_path"
          ? "high"
          : finding.severity === "critical" ? "critical" : "high",
        stoppedSinceAt: leaf?.updatedAt ?? row.updatedAt,
        owner: {
          type: ownerAgentId ? "agent" : leaf?.assigneeUserId ? "user" : "unknown",
          agentId: ownerAgentId,
          userId: leaf?.assigneeUserId ?? null,
          label: null,
        },
        action: {
          label: (() => {
            switch (finding.state) {
              case "blocked_by_unassigned_issue":
                return "Assign blocker";
              case "blocked_by_assigned_backlog_issue":
                return "Resume parked blocker";
              case "blocked_by_uninvokable_assignee":
                return "Assign active owner";
              case "blocked_by_cancelled_issue":
                return "Replace blocker";
              case "blocked_without_blockers":
                return "Give it a next action";
              case "invalid_review_participant":
                return "Repair review participant";
              case "in_review_without_action_path":
                return "Choose review path";
            }
          })(),
          detail: finding.recommendedAction,
        },
        sourceIssue: source,
        leafIssue: issueRef(leaf),
        recoveryIssue: issueRef(issuesById.get(finding.recoveryIssueId)),
        sampleIssueIdentifier: leaf?.identifier ?? finding.identifier,
        // BLO-22660: when this row fell through because its only waiting path was a stale
        // card, `recommendedAction` tells the operator to resolve or withdraw that card.
        // Name it. Key on `recoveryIssueId`, never on `row.id`: all three stale-aware states
        // evaluate `hasStaleInteraction` on the recovery issue (`recoveryIssue: deadEnd` /
        // `reviewIssue` / `blocker` in issue-graph-liveness.ts), which is a different row from
        // the source in every dependency-path form -- and always different for
        // `blocked_by_assigned_backlog_issue`, since a blocker is never its own blocked issue.
        // Null on the finding states that have no stale card, which have no id to point at.
        interactionId: staleInteractionByIssueId.get(finding.recoveryIssueId)?.id ?? null,
      }));
      continue;
    }

    const hasMonitor = Boolean(row.monitorNextCheckAt && row.monitorNextCheckAt.getTime() > Date.now());
    // BLO-31839: read the description from the graph projection, never from `row`. Callers hand
    // this function two different row shapes — `listBlockedInboxIssues` projects
    // `substring(description, 1, ISSUE_LIST_DESCRIPTION_MAX_CHARS)` to bound payload size, while
    // `countBlockedInboxIssues` selected the full column — so reading `row.description` made the
    // external-wait gate depend on the caller's projection. A park declared past the 1200-char
    // cutoff was counted and not enumerable, which is what made the blocked-inbox oracle sit
    // stably +1 against its own list. `graphIssues` is already fetched in full above, so this is
    // the same string the liveness classifier's `hasExternalWaitOwner` reads — the two disagreeing
    // is what let a genuinely parked row fall through to no attention at all and vanish from the
    // inbox. Fall back to `row` only when the row is absent from the graph projection.
    const graphRow = issuesById.get(row.id);
    const externalWaitDescription = graphRow ? graphRow.description : row.description;
    const external = row.status === "blocked" && !hasMonitor
      ? externalWaitFromDescription(externalWaitDescription)
      : null;
    if (external) {
      setAttention(row.id, attentionBase({
        state: "external_wait",
        reason: "external_owner_action",
        severity: "medium",
        stoppedSinceAt: row.updatedAt,
        owner: { type: "external", agentId: null, userId: null, label: null },
        action: {
          label: "External owner action",
          detail: null,
        },
        sourceIssue: source,
        externalDetailsRedacted: true,
      }), external);
      continue;
    }

    const blockerState = blockerAttentionByIssueId.get(row.id);
    if (row.status === "blocked" && (blockerState?.state === "needs_attention" || blockerState?.state === "stalled")) {
      setAttention(row.id, attentionBase({
        state: "needs_attention",
        reason: "blocked_chain_stalled",
        severity: "high",
        stoppedSinceAt: row.updatedAt,
        owner: { type: "unknown", agentId: null, userId: null, label: null },
        action: {
          label: "Inspect blocker chain",
          detail: "Inspect the stalled blocker or review leaf and make the next owner/action explicit.",
        },
        sourceIssue: source,
        sampleIssueIdentifier: blockerState.sampleStalledBlockerIdentifier ?? blockerState.sampleBlockerIdentifier,
      }));
    }
  }

  return result;
}

function parseIssueAssigneeAgentFilter(
  assigneeAgentId: IssueFilters["assigneeAgentId"],
): string | null | undefined {
  const normalizedRaw = typeof assigneeAgentId === "string" ? assigneeAgentId.trim() : assigneeAgentId;
  const normalized = normalizedRaw === "" ? undefined : normalizedRaw;
  if (typeof normalized !== "string") return normalized;
  return normalized.toLowerCase() === "null" ? null : normalized;
}

function assertValidAssigneeAgentFilter(assigneeAgentFilter: string | null | undefined) {
  if (typeof assigneeAgentFilter === "string" && !isUuidLike(assigneeAgentFilter)) {
    throw unprocessable("assigneeAgentId must be a UUID or 'null'");
  }
}

async function blockedInboxIssueConditions(
  dbOrTx: any,
  companyId: string,
  filters?: IssueFilters,
) {
  const conditions = [
    eq(issues.companyId, companyId),
    visibleIssueCondition(),
    notInArray(issues.status, [...BLOCKED_INBOX_TERMINAL_STATUSES]),
  ];
  const touchedByUserId = filters?.touchedByUserId?.trim() || undefined;
  const inboxArchivedByUserId = filters?.inboxArchivedByUserId?.trim() || undefined;
  const unreadForUserId = filters?.unreadForUserId?.trim() || undefined;
  const contextUserId = unreadForUserId ?? touchedByUserId ?? inboxArchivedByUserId;
  const assigneeAgentFilter = parseIssueAssigneeAgentFilter(filters?.assigneeAgentId);
  assertValidAssigneeAgentFilter(assigneeAgentFilter);

  if (filters?.descendantOf) {
    conditions.push(sql<boolean>`
      ${issues.id} IN (
        WITH RECURSIVE descendants(id) AS (
          SELECT ${issues.id}
          FROM ${issues}
          WHERE ${issues.companyId} = ${companyId}
            AND ${issues.parentId} = ${filters.descendantOf}
          UNION
          SELECT ${issues.id}
          FROM ${issues}
          JOIN descendants ON ${issues.parentId} = descendants.id
          WHERE ${issues.companyId} = ${companyId}
        )
        SELECT id FROM descendants
      )
    `);
  }
  const lowTrustCondition = lowTrustBoundaryIssueCondition(companyId, filters?.lowTrustBoundary);
  if (lowTrustCondition) conditions.push(lowTrustCondition);
  if (filters?.status) {
    const statuses = parseStatusFilter(filters.status);
    if (statuses.length > 0) {
      conditions.push(statuses.length === 1 ? eq(issues.status, statuses[0]!) : inArray(issues.status, statuses));
    }
  }
  if (assigneeAgentFilter === null) {
    conditions.push(isNull(issues.assigneeAgentId));
  } else if (assigneeAgentFilter) {
    conditions.push(eq(issues.assigneeAgentId, assigneeAgentFilter));
  }
  if (filters?.participantAgentId) conditions.push(participatedByAgentCondition(companyId, filters.participantAgentId));
  if (filters?.assigneeUserId) conditions.push(eq(issues.assigneeUserId, filters.assigneeUserId));
  if (touchedByUserId) conditions.push(touchedByUserCondition(companyId, touchedByUserId));
  if (inboxArchivedByUserId) conditions.push(inboxVisibleForUserCondition(companyId, inboxArchivedByUserId));
  if (unreadForUserId) conditions.push(unreadForUserCondition(companyId, unreadForUserId));
  if (filters?.projectId) conditions.push(eq(issues.projectId, filters.projectId));
  if (filters?.workspaceId) {
    conditions.push(or(
      eq(issues.executionWorkspaceId, filters.workspaceId),
      eq(issues.projectWorkspaceId, filters.workspaceId),
    )!);
  }
  if (filters?.executionWorkspaceId) conditions.push(eq(issues.executionWorkspaceId, filters.executionWorkspaceId));
  if (filters?.parentId) conditions.push(eq(issues.parentId, filters.parentId));
  if (filters?.originKind) conditions.push(eq(issues.originKind, filters.originKind));
  if (filters?.originKindPrefix) conditions.push(like(issues.originKind, `${filters.originKindPrefix}%`));
  if (filters?.originId) conditions.push(eq(issues.originId, filters.originId));
  if (filters?.originFingerprint) conditions.push(eq(issues.originFingerprint, filters.originFingerprint));
  if (filters?.hasPlanDocument !== undefined) {
    conditions.push(hasPlanDocumentCondition(companyId, filters.hasPlanDocument));
  }
  if (!shouldIncludePluginOperationIssues(filters)) conditions.push(nonPluginOperationIssueCondition());
  if (filters?.labelId) {
    const labeledIssueIds = await dbOrTx
      .select({ issueId: issueLabels.issueId })
      .from(issueLabels)
      .where(and(eq(issueLabels.companyId, companyId), eq(issueLabels.labelId, filters.labelId)));
    if (labeledIssueIds.length === 0) return { conditions: [sql<boolean>`false`], contextUserId };
    conditions.push(inArray(issues.id, labeledIssueIds.map((row: { issueId: string }) => row.issueId)));
  }
  if (
    (filters?.excludeRoutineExecutions && !filters?.originKind && !filters?.originKindPrefix && !filters?.originId) ||
    shouldExcludeRoutineExecutionIssues(filters)
  ) {
    conditions.push(nonRoutineExecutionIssueCondition());
  }

  return { conditions, contextUserId };
}

async function listBlockedInboxIssues(
  dbOrTx: any,
  companyId: string,
  filters?: IssueFilters,
): Promise<Array<IssueWithLabelsAndRun & {
  blockedBy?: IssueRelationIssueSummary[];
  blockerAttention?: IssueBlockerAttention;
  blockedInboxAttention: IssueBlockedInboxAttention;
  productivityReview?: IssueProductivityReview | null;
  liveDescendantCount?: number;
  lastActivityAt: Date;
  myLastTouchAt?: Date | null;
  lastExternalCommentAt?: Date | null;
  isUnreadForMe?: boolean;
}>> {
  const { conditions, contextUserId } = await blockedInboxIssueConditions(dbOrTx, companyId, filters);

  const rows = (await dbOrTx
    .select(issueListSelect)
    .from(issues)
    .where(and(...conditions))
    .orderBy(desc(issues.lastActivityAt), desc(issues.updatedAt), desc(issues.id)))
    .map((row: any) => ({
      ...row,
      ...projectIssueListDescription(row.description),
    }));
  const withLabels = await withIssueLabels(dbOrTx, rows as IssueListSelectRow[]);
  const withRuns = withActiveRuns(
    withLabels,
    await activeRunMapForIssues(dbOrTx, withLabels),
    await scheduledRetryProjectionMapForIssues(dbOrTx, companyId, withLabels.map((row: IssueWithLabels) => row.id)),
  );
  if (withRuns.length === 0) return [];

  const issueIds = withRuns.map((row) => row.id);
  const includeLiveDescendantSummary = filters?.includeLiveDescendantSummary === true;
  const [
    statsRows,
    readRows,
    lastActivityRows,
    blockedByMap,
    blockerAttentionByIssueId,
    productivityReviewByIssueId,
    blockedInboxAttentionByIssueId,
    liveDescendantCountByIssueId,
  ] = await Promise.all([
    contextUserId ? userCommentStatsForIssues(dbOrTx, companyId, contextUserId, issueIds) : Promise.resolve([]),
    contextUserId ? userReadStatsForIssues(dbOrTx, companyId, contextUserId, issueIds) : Promise.resolve([]),
    lastActivityStatsForIssues(dbOrTx, companyId, issueIds),
    blockedByMapForIssues(dbOrTx, companyId, issueIds),
    listIssueBlockerAttentionMap(dbOrTx, companyId, withRuns),
    listIssueProductivityReviewMap(dbOrTx, companyId, issueIds),
    listIssueBlockedInboxAttentionMap(dbOrTx, companyId, withRuns),
    includeLiveDescendantSummary
      ? liveDescendantCountMapForIssues(dbOrTx, companyId, issueIds)
      : Promise.resolve(new Map<string, number>()),
  ]);

  const rawSearchInput = filters?.q?.trim() ?? "";
  const rawSearch = rawSearchInput.toLowerCase();
  const commentSearchMatchIssueIds = new Set<string>();
  if (rawSearchInput) {
    const containsPattern = `%${escapeLikePattern(rawSearchInput)}%`;
    for (const issueIdChunk of chunkList(issueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
      const rows = await dbOrTx
        .select({ issueId: issueComments.issueId })
        .from(issueComments)
        .where(and(
          eq(issueComments.companyId, companyId),
          inArray(issueComments.issueId, issueIdChunk),
          isNull(issueComments.deletedAt),
          sql<boolean>`${issueComments.body} ILIKE ${containsPattern} ESCAPE '\\'`,
        ));
      for (const row of rows as Array<{ issueId: string }>) commentSearchMatchIssueIds.add(row.issueId);
    }
  }
  const statsByIssueId = new Map(statsRows.map((row) => [row.issueId, row]));
  const readByIssueId = new Map(readRows.map((row) => [row.issueId, row.myLastReadAt]));
  const lastActivityByIssueId = new Map(lastActivityRows.map((row) => [row.issueId, row]));

  const enriched = withRuns.flatMap((row) => {
    const blockedInboxEntry = blockedInboxAttentionByIssueId.get(row.id);
    if (!blockedInboxEntry) return [];
    if (
      rawSearch
      && !blockedInboxSearchText(blockedInboxEntry, row).includes(rawSearch)
      && !commentSearchMatchIssueIds.has(row.id)
    ) return [];

    const activity = lastActivityByIssueId.get(row.id);
    const lastActivityAt = latestIssueActivityAt(
      row.updatedAt,
      activity?.latestCommentAt ?? null,
      activity?.latestLogAt ?? null,
    ) ?? row.updatedAt;
    return [{
      ...row,
      description: blockedInboxResponseDescription(blockedInboxEntry, row),
      blockedBy: blockedByMap.get(row.id) ?? [],
      lastActivityAt,
      ...(blockerAttentionByIssueId.has(row.id) ? { blockerAttention: blockerAttentionByIssueId.get(row.id) } : {}),
      // Only the verdict is serialized; `blockedInboxEntry.externalWait` stays internal because
      // it holds the very owner/action strings the redaction above removes (BLO-31839).
      blockedInboxAttention: blockedInboxEntry.attention,
      ...(productivityReviewByIssueId.has(row.id)
        ? { productivityReview: productivityReviewByIssueId.get(row.id) }
        : {}),
      ...(includeLiveDescendantSummary ? { liveDescendantCount: liveDescendantCountByIssueId.get(row.id) ?? 0 } : {}),
      ...(contextUserId
        ? deriveIssueUserContext(row, contextUserId, {
            myLastCommentAt: statsByIssueId.get(row.id)?.myLastCommentAt ?? null,
            myLastReadAt: readByIssueId.get(row.id) ?? null,
            lastExternalCommentAt: statsByIssueId.get(row.id)?.lastExternalCommentAt ?? null,
          })
        : {}),
    }];
  }).sort(compareBlockedInboxRows);

  const offset = typeof filters?.offset === "number" && Number.isFinite(filters.offset)
    ? Math.max(0, Math.floor(filters.offset))
    : 0;
  const limit = typeof filters?.limit === "number" && Number.isFinite(filters.limit)
    ? Math.max(1, Math.floor(filters.limit))
    : undefined;
  return limit === undefined ? enriched.slice(offset) : enriched.slice(offset, offset + limit);
}

async function countBlockedInboxIssues(dbOrTx: any, companyId: string, filters?: IssueFilters): Promise<number> {
  const { conditions } = await blockedInboxIssueConditions(dbOrTx, companyId, filters);
  // BLO-31839: project exactly what `listBlockedInboxIssues` projects, including its
  // `projectIssueListDescription` post-step. This count is the oracle for that list, so it has to
  // see the same row shape: `blockedInboxSearchText` reads `row.description`, and selecting the
  // full column here made a `q` term past ISSUE_LIST_DESCRIPTION_MAX_CHARS countable but not
  // enumerable — the mirror image of the external-wait divergence fixed above. PEN-4450 turned
  // that post-step from a no-op into a load-bearing trim (the projection now selects one code
  // point past the cap), which is exactly why mirroring it rather than arguing it away was
  // right: the argument for skipping it expired and the code did not.
  const rows = (await dbOrTx
    .select(issueListSelect)
    .from(issues)
    .where(and(...conditions)))
    .map((row: any) => ({
      ...row,
      ...projectIssueListDescription(row.description),
    })) as IssueRow[];
  if (rows.length === 0) return 0;

  const blockedInboxAttentionByIssueId = await listIssueBlockedInboxAttentionMap(dbOrTx, companyId, rows);
  const rawSearchInput = filters?.q?.trim() ?? "";
  const rawSearch = rawSearchInput.toLowerCase();
  const commentSearchMatchIssueIds = new Set<string>();
  if (rawSearchInput) {
    const issueIds = rows.map((row) => row.id);
    const containsPattern = `%${escapeLikePattern(rawSearchInput)}%`;
    for (const issueIdChunk of chunkList(issueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
      const commentRows = await dbOrTx
        .select({ issueId: issueComments.issueId })
        .from(issueComments)
        .where(and(
          eq(issueComments.companyId, companyId),
          inArray(issueComments.issueId, issueIdChunk),
          isNull(issueComments.deletedAt),
          sql<boolean>`${issueComments.body} ILIKE ${containsPattern} ESCAPE '\\'`,
        ));
      for (const row of commentRows as Array<{ issueId: string }>) commentSearchMatchIssueIds.add(row.issueId);
    }
  }

  return rows.reduce((count: number, row: IssueRow) => {
    const entry = blockedInboxAttentionByIssueId.get(row.id);
    if (!entry) return count;
    if (
      rawSearch
      && !blockedInboxSearchText(entry, row).includes(rawSearch)
      && !commentSearchMatchIssueIds.has(row.id)
    ) return count;
    return count + 1;
  }, 0);
}

// BLO-15982: matches a 23505 violation of `issues_active_alert_escalation_cover_uq`
// (partial unique index on companyId+originKind+originFingerprint, scoped to
// the alertmanager plugin's escalation-cover origin kind). Mirrors the
// constraint-name matching convention used by task-watchdogs.ts's
// `isUniqueConstraintConflict` and companies.ts's inline check.
function isAlertEscalationCoverDedupConflict(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const maybe = current as {
      code?: string;
      constraint?: string;
      constraint_name?: string;
      cause?: unknown;
    };
    const constraint = maybe.constraint ?? maybe.constraint_name;
    if (maybe.code === "23505" && constraint === "issues_active_alert_escalation_cover_uq") {
      return true;
    }
    current = maybe.cause;
  }
  return false;
}

function isAlertmanagerAggregateCreationConflict(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const maybe = current as {
      code?: string;
      constraint?: string;
      constraint_name?: string;
      cause?: unknown;
    };
    const constraint = maybe.constraint ?? maybe.constraint_name;
    if (
      maybe.code === "23505" &&
      constraint === "issues_active_alertmanager_aggregate_creation_uq"
    ) {
      return true;
    }
    current = maybe.cause;
  }
  return false;
}

// PEN-2395: matches a 23505 violation of `issues_open_routine_execution_uq`
// (partial unique index on companyId+originKind+originId+originFingerprint,
// scoped to open routine-execution rows that hold an `execution_run_id`).
// Walks the `cause` chain because drizzle wraps the driver error in a
// `DrizzleQueryError`, so the constraint name is never on the outermost error.
// Exported for unit test only: this predicate is what keeps the guard's blast
// radius to one constraint, so a silent widening here would convert unrelated
// failures into 409s.
export function isOpenRoutineExecutionLockConflict(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const maybe = current as {
      code?: string;
      constraint?: string;
      constraint_name?: string;
      cause?: unknown;
    };
    const constraint = maybe.constraint ?? maybe.constraint_name;
    if (maybe.code === "23505" && constraint === "issues_open_routine_execution_uq") {
      return true;
    }
    current = maybe.cause;
  }
  return false;
}

function alertmanagerAggregateCreationFingerprint(
  issueData: Pick<typeof issues.$inferInsert, "originKind" | "originFingerprint">,
): string | null {
  const fingerprint = issueData.originFingerprint;
  if (
    issueData.originKind !== ALERTMANAGER_ORIGIN_KIND ||
    typeof fingerprint !== "string" ||
    fingerprint.trim() === "" ||
    fingerprint === "default"
  ) {
    return null;
  }
  return fingerprint;
}

// An in-flight claim that has not moved for this long, and whose owner run is over, stops deferring plans.
export const PLAN_CLAIM_STALE_MS = 30 * 60 * 1000;
// shortcut: claims older than this are not swept again (their deferred plans were woken long ago), raise if the server can be down longer.
export const PLAN_CLAIM_SWEEP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const PLAN_CLAIM_LIVE_OWNER_RUN_STATUSES = ["queued", "running", "scheduled_retry"] as const;

export function issueService(db: Db) {
  const instanceSettings = instanceSettingsService(db);
  // BLO-34207: `update` and `addComment` are called from inside a transaction
  // that already holds `lockIssueParentMutationCompany` (recovery's
  // `escalateStrandedAssignedIssue`). Reading instance settings off the pooled
  // handle there takes a SECOND pool connection while the lock is held, and
  // with `POSTGRES_POOL_MAX` against 8-9 waiters on that same key the read
  // only gets a connection when a waiter hits its `lock_timeout` — the convoy.
  // So bind the settings reads to the caller's handle when there is one.
  //
  // `readInstanceSettingsOn` and not `instanceSettingsService(tx)`: the latter
  // bootstraps the singleton row, which on a caller's tx is a row lock taken
  // BEFORE the company graph lock and held to commit — a deadlock edge. These
  // are pure reads, so they take the read-only view on either handle.
  // Wrapper, not a bare alias: an alias dereferences the module binding when
  // `issueService(db)` is constructed, so any test that partially mocks
  // `instance-settings.js` fails just by building the service. Reading it
  // inside the arrow keeps the dereference at call time.
  const instanceSettingsOn = (dbOrTx: Parameters<typeof readInstanceSettingsOn>[0]) =>
    readInstanceSettingsOn(dbOrTx);
  const treeControlSvc = issueTreeControlService(db);

  async function lockIssueBlockerRelations(
    dbOrTx: Pick<Db, "execute">,
    companyId: string,
    issueId: string,
  ) {
    await dbOrTx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:issue-blockers:${companyId}:${issueId}`}, 0))`,
    );
  }

  async function runningCheckoutExecutionPatch(
    dbOrTx: Pick<Db, "select">,
    checkoutRunId: string | null,
    agentId: string,
    now: Date,
  ) {
    if (!checkoutRunId) return { patch: {} };

    const row = await dbOrTx
      .select({
        status: heartbeatRuns.status,
        runAgentId: heartbeatRuns.agentId,
        agentName: agents.name,
      })
      .from(heartbeatRuns)
      .leftJoin(agents, and(eq(agents.companyId, heartbeatRuns.companyId), eq(agents.id, heartbeatRuns.agentId)))
      .where(eq(heartbeatRuns.id, checkoutRunId))
      .for("update", { of: heartbeatRuns })
      .then((rows) => rows[0] ?? null);

    if (row?.status !== "running" || row.runAgentId !== agentId) return null;
    return {
      patch: {
        executionRunId: checkoutRunId,
        executionAgentNameKey: normalizeAgentNameKey(row.agentName),
        executionLockedAt: now,
      },
    };
  }

  async function withLockedIssueCheckoutExecution<T>(
    issueId: string,
    companyId: string,
    checkoutRunId: string | null,
    agentId: string,
    now: Date,
    operation: (
      tx: DbTransaction,
      checkoutExecutionPatch: NonNullable<Awaited<ReturnType<typeof runningCheckoutExecutionPatch>>>["patch"],
    ) => Promise<T>,
  ) {
    return db.transaction(async (tx) => {
      // Ownership arbitration must precede every row/relationship lock. The
      // recovery sweep holds this same transaction-scoped lock while it
      // performs its dependent mutations on pooled connections.
      await lockIssueOwnership(tx, companyId, issueId);
      await lockIssueBlockerRelations(tx, companyId, issueId);
      const currentBlockerIssueIds = await tx
        .select({ id: issueRelations.issueId })
        .from(issueRelations)
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            eq(issueRelations.relatedIssueId, issueId),
            eq(issueRelations.type, "blocks"),
          ),
        )
        .then((rows) => rows.map((row) => row.id));
      await lockBlockedByIssueRowsForUpdate(issueId, companyId, currentBlockerIssueIds, tx);
      const lockedIssue = await tx
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
        .then((rows) => rows[0] ?? null);
      if (!lockedIssue) return null;

      const dependencyReadiness = await listIssueDependencyReadinessMap(tx, companyId, [issueId]);
      const unresolvedBlockerIssueIds = dependencyReadiness.get(issueId)?.unresolvedBlockerIssueIds ?? [];
      if (unresolvedBlockerIssueIds.length > 0) {
        throw unprocessable("Issue is blocked by unresolved blockers", { unresolvedBlockerIssueIds });
      }

      const checkoutExecution = await runningCheckoutExecutionPatch(tx, checkoutRunId, agentId, now);
      if (!checkoutExecution) return null;
      return operation(tx, checkoutExecution.patch);
    });
  }

  function normalizeCreateIssueTitle(title: string) {
    return title.trim().replace(/\s+/g, " ").toLowerCase();
  }

  async function getIssueByUuid(id: string) {
    const row = await db
      .select()
      .from(issues)
      .where(eq(issues.id, id))
      .then((rows) => rows[0] ?? null);
    if (!row) return null;
    const [enriched] = await withIssueLabels(db, [row]);
    return withParkedDisposition(withMonitorStatus(enriched));
  }

  async function getIssueByIdentifier(identifier: string) {
    const upper = identifier.toUpperCase();
    // Primary lookup against the current `identifier`. This is the hot path —
    // every URL with an identifier in it lands here on every request.
    const row = await db
      .select()
      .from(issues)
      .where(eq(issues.identifier, upper))
      .then((rows) => rows[0] ?? null);
    if (row) {
      const [enriched] = await withIssueLabels(db, [row]);
      return withParkedDisposition(withMonitorStatus(enriched));
    }
    // Legacy fallback: 0084's BLO→PCL backfill stashed the pre-rename
    // identifier in `legacy_identifier` so old URLs (bookmarks, agent
    // memory, copy-pasted refs in chat) still resolve to the correct
    // row. Returning the row here means the caller transparently lands
    // on the renamed issue. URL-bar upgrade is handled UI-side: when
    // the API returns `identifier='PCL-N'` for a request that used the
    // legacy form, `IssueDetail.tsx`'s identifier-mismatch effect fires
    // a `navigate(replace: true)` that swaps the address bar to the
    // current identifier (same effect that handles UUID-via-URL).
    const legacyRow = await db
      .select()
      .from(issues)
      .where(eq(issues.legacyIdentifier, upper))
      .then((rows) => rows[0] ?? null);
    if (!legacyRow) return null;
    const [enriched] = await withIssueLabels(db, [legacyRow]);
    return withParkedDisposition(withMonitorStatus(enriched));
  }

  async function getCurrentScheduledRetryForIssue(issueId: string, companyId: string): Promise<IssueScheduledRetryRow | null> {
    const row = await db
      .select({
        runId: heartbeatRuns.id,
        status: heartbeatRuns.status,
        agentId: heartbeatRuns.agentId,
        agentName: agents.name,
        retryOfRunId: heartbeatRuns.retryOfRunId,
        scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
        scheduledRetryAttempt: heartbeatRuns.scheduledRetryAttempt,
        scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
        error: heartbeatRuns.error,
        errorCode: heartbeatRuns.errorCode,
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.status, "scheduled_retry"),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
        ),
      )
      .orderBy(asc(heartbeatRuns.scheduledRetryAt), asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);

    return row ? { ...row, status: "scheduled_retry" } : null;
  }

  function deriveIssueCommentAuthorType(comment: {
    authorType?: string | null;
    authorAgentId?: string | null;
    authorUserId?: string | null;
  }): IssueCommentAuthorType {
    const explicit = issueCommentAuthorTypeSchema.safeParse(comment.authorType);
    if (explicit.success) return explicit.data;
    if (comment.authorAgentId) return "agent";
    if (comment.authorUserId) return "user";
    return "system";
  }

  function assertIssueCommentAuthorTypeAllowed(
    actor: { agentId?: string | null; userId?: string | null },
    authorType: IssueCommentAuthorType,
  ) {
    if (actor.agentId && authorType !== "agent") {
      throw unprocessable("Comment authorType must match authenticated actor");
    }
    if (actor.userId && authorType !== "user") {
      throw unprocessable("Comment authorType must match authenticated actor");
    }
    if (!actor.agentId && !actor.userId && authorType !== "system") {
      throw unprocessable("System comments cannot use user or agent authorType without an author id");
    }
  }

  function issueCommentIdempotencyAuthorScope(actor: { agentId?: string | null; userId?: string | null }) {
    if (actor.agentId) {
      return and(eq(issueComments.authorAgentId, actor.agentId), isNull(issueComments.authorUserId));
    }
    if (actor.userId) {
      return and(eq(issueComments.authorUserId, actor.userId), isNull(issueComments.authorAgentId));
    }
    return and(isNull(issueComments.authorAgentId), isNull(issueComments.authorUserId));
  }

  function redactIssueComment<T extends {
    body: string;
    authorType?: string | null;
    authorAgentId?: string | null;
    authorUserId?: string | null;
    presentation?: unknown;
    metadata?: unknown;
    deletedAt?: Date | string | null;
    deletedByType?: "agent" | "user" | null;
    deletedByAgentId?: string | null;
    deletedByUserId?: string | null;
    deletedByRunId?: string | null;
  }>(
    comment: T,
    censorUsernameInLogs: boolean,
  ): T & {
    authorType: IssueCommentAuthorType;
    presentation: IssueCommentPresentation | null;
    metadata: IssueCommentMetadata | null;
  } {
    const deletedAt = comment.deletedAt ?? null;
    if (deletedAt) {
      return {
        ...comment,
        authorType: deriveIssueCommentAuthorType(comment),
        body: "",
        presentation: null,
        metadata: null,
        deletedAt,
        deletedByType: comment.deletedByType ?? null,
        deletedByAgentId: comment.deletedByAgentId ?? null,
        deletedByUserId: comment.deletedByUserId ?? null,
        deletedByRunId: comment.deletedByRunId ?? null,
      };
    }

    return {
      ...comment,
      authorType: deriveIssueCommentAuthorType(comment),
      body: redactCurrentUserText(comment.body, { enabled: censorUsernameInLogs }),
      presentation: issueCommentPresentationSchema.nullable().catch(null).parse(comment.presentation ?? null),
      metadata: issueCommentMetadataSchema.nullable().catch(null).parse(comment.metadata ?? null),
    };
  }

  async function readRunLogText(run: {
    runId?: string | null;
    logStore: string | null;
    logRef: string | null;
    logBytes: number | null;
  }) {
    if (run.logStore !== "local_file" || !run.logRef) return "";
    const logBytes = Number(run.logBytes ?? 0);
    if (!Number.isFinite(logBytes) || logBytes <= 0) return "";

    const store = getRunLogStore();
    let offset = 0;
    let content = "";
    let nextOffset: number | undefined = 0;

    try {
      while (nextOffset !== undefined) {
        const remainingBytes = ISSUE_COMMENT_RUN_LOG_DERIVATION_MAX_LOG_BYTES - Buffer.byteLength(content, "utf8");
        if (remainingBytes <= 0) break;
        const chunk = await store.read(
          { store: "local_file", logRef: run.logRef },
          {
            offset,
            limitBytes: Math.min(ISSUE_COMMENT_RUN_LOG_DERIVATION_CHUNK_BYTES, remainingBytes),
          },
        );
        content += chunk.content;
        nextOffset = chunk.nextOffset;
        offset = chunk.nextOffset ?? 0;
      }
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) {
        logger.warn(
          { err, runId: run.runId ?? undefined, logRef: run.logRef },
          "missing heartbeat run log while deriving issue comment metadata",
        );
        return content;
      }
      throw err;
    }

    return content;
  }

  // Persist a resolved attribution so subsequent reads stop re-scanning run
  // logs (and old "Board" threads stay fixed durably). Best-effort: a write
  // failure must never break the read path. The `IS NULL` guard keeps this
  // idempotent and avoids clobbering a value another reader just stored.
  async function persistDerivedIssueCommentAttribution(
    derivedByCommentId: ReadonlyMap<string, DerivedIssueCommentAttribution>,
  ) {
    if (derivedByCommentId.size === 0) return;
    // One bulk `UPDATE ... FROM (VALUES ...)` so the read path is never blocked
    // on N sequential round-trips for a large legacy thread. The `IS NULL` guard
    // keeps this idempotent and avoids clobbering a value another reader just
    // stored. Best-effort: a write failure must never break the read path.
    const rows = [...derivedByCommentId].map(
      ([commentId, derived]) =>
        sql`(${commentId}::uuid, ${derived.derivedAuthorAgentId}::uuid, ${derived.derivedCreatedByRunId}::uuid, ${derived.derivedAuthorSource}::text)`,
    );
    try {
      await db.execute(sql`
        UPDATE ${issueComments} AS c
        SET derived_author_agent_id = v.agent_id,
            derived_created_by_run_id = v.run_id,
            derived_author_source = v.source
        FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(comment_id, agent_id, run_id, source)
        WHERE c.id = v.comment_id AND c.derived_author_agent_id IS NULL
      `);
    } catch (err) {
      logger.warn(
        { err, commentIds: [...derivedByCommentId.keys()] },
        "failed to persist derived issue-comment attribution",
      );
    }
  }

  async function enrichCommentsWithDerivedAgentAttribution<
    T extends {
      id: string;
      companyId: string;
      issueId: string;
      authorAgentId?: string | null;
      authorUserId?: string | null;
      createdByRunId?: string | null;
      derivedAuthorAgentId?: string | null;
      createdAt: Date | string;
    },
  >(comments: readonly T[]) {
    // Candidates: a non-human author, no stored agent, and not already resolved
    // by a previous read / the backfill migration.
    const preliminary = comments.filter((comment) =>
      !comment.authorAgentId
      && !!comment.authorUserId
      && !comment.derivedAuthorAgentId,
    );
    if (preliminary.length === 0) return comments;

    const companyId = comments[0]?.companyId ?? null;
    const issueId = comments[0]?.issueId ?? null;
    if (!companyId || !issueId) return comments;

    // Guard: never reattribute a comment whose author maps to a genuine user
    // profile. Only the non-human sentinels agents post under (e.g.
    // `local-board`) are eligible — even though `local-board` is itself a row in
    // the `user` table, so a plain "exists in user table" check would wrongly
    // exclude every mis-attributed agent comment.
    const nonSentinelAuthorUserIds = [
      ...new Set(
        preliminary
          .map((comment) => comment.authorUserId)
          .filter((id): id is string => !!id && !NON_HUMAN_SENTINEL_AUTHOR_USER_IDS.has(id)),
      ),
    ];
    const genuineUserIds = nonSentinelAuthorUserIds.length
      ? new Set(
          (
            await db
              .select({ id: authUsers.id })
              .from(authUsers)
              .where(inArray(authUsers.id, nonSentinelAuthorUserIds))
          ).map((row) => row.id),
        )
      : new Set<string>();
    // `preliminary` already guarantees a truthy `authorUserId`, so only the two
    // "not a genuine user" arms are live: the explicit non-human sentinel, or an
    // author id absent from the `user` table.
    const candidates = preliminary.filter(
      (comment) =>
        NON_HUMAN_SENTINEL_AUTHOR_USER_IDS.has(comment.authorUserId!)
        || !genuineUserIds.has(comment.authorUserId!),
    );
    if (candidates.length === 0) return comments;

    const minCommentCreatedAtMs = candidates.reduce<number | null>((min, comment) => {
      const timestamp = toTimestampMs(comment.createdAt);
      if (timestamp === null) return min;
      return min === null ? timestamp : Math.min(min, timestamp);
    }, null);
    const maxCommentCreatedAtMs = candidates.reduce<number | null>((max, comment) => {
      const timestamp = toTimestampMs(comment.createdAt);
      if (timestamp === null) return max;
      return max === null ? timestamp : Math.max(max, timestamp);
    }, null);
    if (minCommentCreatedAtMs === null || maxCommentCreatedAtMs === null) return comments;

    const minCommentCreatedAt = new Date(minCommentCreatedAtMs).toISOString();
    const maxCommentCreatedAt = new Date(
      maxCommentCreatedAtMs + ISSUE_COMMENT_RUN_LOG_DERIVATION_END_SLACK_MS,
    ).toISOString();

    // The runs the comments' own `createdByRunId` point at — fetched
    // unconditionally so the lossless run-id tier resolves even when a run is
    // not otherwise associated with the issue.
    const ownRunIds = [
      ...new Set(candidates.map((comment) => comment.createdByRunId).filter((id): id is string => !!id)),
    ];

    const runs = await db
      .select({
        runId: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        createdAt: heartbeatRuns.createdAt,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        logStore: heartbeatRuns.logStore,
        logRef: heartbeatRuns.logRef,
        logBytes: heartbeatRuns.logBytes,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          or(
            and(
              or(
                sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
                sql`exists (
                  select 1
                  from ${activityLog}
                  where ${activityLog.companyId} = ${companyId}
                    and ${activityLog.entityType} = 'issue'
                    and ${activityLog.entityId} = ${issueId}
                    and ${activityLog.runId} = ${heartbeatRuns.id}
                )`,
              ),
              sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt}) >= ${minCommentCreatedAt}::timestamptz`,
              sql`coalesce(${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}) <= ${maxCommentCreatedAt}::timestamptz`,
            ),
            ownRunIds.length > 0 ? inArray(heartbeatRuns.id, ownRunIds) : sql`false`,
          ),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt));

    if (runs.length === 0) return comments;

    // Pass 1: resolve the run-id tier, which never reads log bodies. Most
    // comments resolve here, so we avoid object-storage reads entirely.
    const runsWithoutLogs = runs.map((run) => ({ ...run, logContent: "" }));
    const derivedByCommentId = new Map<string, DerivedIssueCommentAttribution>(
      deriveIssueCommentRunLogAttribution(candidates, runsWithoutLogs),
    );

    // Pass 2: for comments still unresolved after the run-id tier, read the logs
    // of any run whose window overlaps such a comment, to look for the explicit
    // `comment id:` post marker. The marker is a lossless signal regardless of
    // how many runs overlap, so we do not short-circuit on the single-run case.
    const unresolved = candidates.filter((comment) => !derivedByCommentId.has(comment.id));
    if (unresolved.length > 0) {
      const runIdsToRead = new Set<string>();
      for (const run of runs) {
        const runStartMs = toTimestampMs(run.startedAt ?? run.createdAt);
        const runEndMs = toTimestampMs(run.finishedAt ?? run.createdAt);
        if (runStartMs === null || runEndMs === null) continue;
        for (const comment of unresolved) {
          const commentCreatedAtMs = toTimestampMs(comment.createdAt);
          if (commentCreatedAtMs === null) continue;
          if (
            commentCreatedAtMs >= runStartMs
            && commentCreatedAtMs <= runEndMs + ISSUE_COMMENT_RUN_LOG_DERIVATION_END_SLACK_MS
          ) {
            runIdsToRead.add(run.runId);
            break;
          }
        }
      }

      if (runIdsToRead.size > 0) {
        const runsToRead = runs.filter((run) => runIdsToRead.has(run.runId));
        const logByRunId = new Map<string, string>();
        for (let index = 0; index < runsToRead.length; index += ISSUE_COMMENT_RUN_LOG_DERIVATION_MAX_PARALLEL_READS) {
          const batch = runsToRead.slice(index, index + ISSUE_COMMENT_RUN_LOG_DERIVATION_MAX_PARALLEL_READS);
          await Promise.all(
            batch.map(async (run) => {
              logByRunId.set(run.runId, await readRunLogText(run));
            }),
          );
        }
        const runsWithLogs = runs.map((run) => ({ ...run, logContent: logByRunId.get(run.runId) ?? "" }));
        for (const [commentId, derived] of deriveIssueCommentRunLogAttribution(unresolved, runsWithLogs)) {
          derivedByCommentId.set(commentId, derived);
        }
      }
    }

    if (derivedByCommentId.size === 0) return comments;

    await persistDerivedIssueCommentAttribution(derivedByCommentId);

    return comments.map((comment) => {
      const derived = derivedByCommentId.get(comment.id);
      return derived ? { ...comment, ...derived } : comment;
    });
  }

  async function isTreeHoldInteractionCheckoutAllowed(
    companyId: string,
    checkoutRunId: string | null,
    _gate: ActiveIssueTreePauseHoldGate,
  ) {
    if (!checkoutRunId) return false;
    const run = await db
      .select({
        id: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        wakeupRequestId: heartbeatRuns.wakeupRequestId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, checkoutRunId), eq(heartbeatRuns.companyId, companyId)))
      .then((rows) => rows[0] ?? null);
    const issueId = readStringFromRecord(run?.contextSnapshot, "issueId");
    if (!run || !issueId) return false;
    return isVerifiedIssueTreeControlInteractionWake(db, {
      companyId,
      issueId,
      agentId: run.agentId,
      runId: run.id,
      wakeupRequestId: run.wakeupRequestId,
      contextSnapshot: run.contextSnapshot as Record<string, unknown> | null | undefined,
    });
  }

  async function assertAssignableUser(companyId: string, userId: string) {
    const membership = await db
      .select({ id: companyMemberships.id })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, userId),
          eq(companyMemberships.status, "active"),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!membership) {
      throw notFound("Assignee user not found");
    }
  }

  async function assertValidProjectWorkspace(
    companyId: string,
    projectId: string | null | undefined,
    projectWorkspaceId: string,
    dbOrTx: DbReader = db,
  ) {
    const workspace = await dbOrTx
      .select({
        id: projectWorkspaces.id,
        companyId: projectWorkspaces.companyId,
        projectId: projectWorkspaces.projectId,
      })
      .from(projectWorkspaces)
      .where(eq(projectWorkspaces.id, projectWorkspaceId))
      .then((rows) => rows[0] ?? null);
    if (!workspace) throw notFound("Project workspace not found");
    if (workspace.companyId !== companyId) throw unprocessable("Project workspace must belong to same company");
    if (projectId && workspace.projectId !== projectId) {
      throw unprocessable("Project workspace must belong to the selected project");
    }
    return workspace;
  }

  async function assertValidExecutionWorkspace(
    companyId: string,
    projectId: string | null | undefined,
    executionWorkspaceId: string,
    dbOrTx: DbReader = db,
  ) {
    const workspace = await dbOrTx
      .select({
        id: executionWorkspaces.id,
        companyId: executionWorkspaces.companyId,
        projectId: executionWorkspaces.projectId,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId))
      .then((rows) => rows[0] ?? null);
    if (!workspace) throw notFound("Execution workspace not found");
    if (workspace.companyId !== companyId) throw unprocessable("Execution workspace must belong to same company");
    if (projectId && workspace.projectId !== projectId) {
      throw unprocessable("Execution workspace must belong to the selected project");
    }
    return workspace;
  }

  async function assertValidIssueProject(
    companyId: string,
    projectId: string | null | undefined,
    dbOrTx: any = db,
  ) {
    if (!projectId) return;
    const project = await dbOrTx
      .select({ id: projects.id, companyId: projects.companyId })
      .from(projects)
      .where(eq(projects.id, projectId))
      .then((rows: Array<{ id: string; companyId: string }>) => rows[0] ?? null);
    if (!project) throw notFound("Project not found");
    if (project.companyId !== companyId) throw unprocessable("Project must belong to the issue's company");
  }

  async function assertValidIssueMilestone(
    companyId: string,
    projectId: string | null | undefined,
    milestoneId: string | null | undefined,
    dbOrTx: any = db,
  ) {
    if (!milestoneId) return;
    const milestone = await dbOrTx
      .select({ id: milestones.id, companyId: milestones.companyId, projectId: milestones.projectId })
      .from(milestones)
      .where(eq(milestones.id, milestoneId))
      .then((rows: Array<{ id: string; companyId: string; projectId: string | null }>) => rows[0] ?? null);
    if (!milestone) throw notFound("Milestone not found");
    if (milestone.companyId !== companyId) throw unprocessable("Milestone must belong to the issue's company");
    if (milestone.projectId && milestone.projectId !== projectId) {
      throw unprocessable("Milestone must belong to the selected project");
    }
  }

  // BLO-28635: `issueId` is null on the create path — the row does not exist yet,
  // so it cannot be locked and cannot be its own ancestor. The company check and
  // the ancestry depth bound still apply, and they are the whole point of calling
  // this from create: without it a foreign `parentId` persisted silently.
  async function assertValidIssueParent(
    companyId: string,
    issueId: string | null,
    parentId: string | null | undefined,
    dbOrTx: any = db,
  ) {
    if (!parentId) return;
    if (parentId === issueId) throw unprocessable("Parent issue would create a cycle");
    await dbOrTx.execute(
      sql`SELECT ${issues.id} FROM ${issues}
          WHERE ${and(
            eq(issues.companyId, companyId),
            inArray(issues.id, issueId ? [issueId, parentId] : [parentId]),
          )}
          ORDER BY ${issues.id}
          FOR UPDATE`,
    );

    let cursorId: string | null = parentId;
    for (let depth = 0; cursorId; depth += 1) {
      if (depth >= ISSUE_PARENT_ANCESTRY_VALIDATION_MAX_DEPTH) {
        throw unprocessable("Parent issue ancestry is too deep");
      }
      await dbOrTx.execute(
        sql`SELECT ${issues.id} FROM ${issues}
            WHERE ${and(eq(issues.companyId, companyId), eq(issues.id, cursorId))}
            FOR UPDATE`,
      );
      const cursor: { id: string; companyId: string; parentId: string | null } | null = await dbOrTx
        .select({ id: issues.id, companyId: issues.companyId, parentId: issues.parentId })
        .from(issues)
        .where(eq(issues.id, cursorId))
        .then((rows: Array<{ id: string; companyId: string; parentId: string | null }>) => rows[0] ?? null);
      if (!cursor) throw notFound("Parent issue not found");
      if (cursor.companyId !== companyId) throw unprocessable("Parent issue must belong to the issue's company");
      if (cursor.id === issueId) throw unprocessable("Parent issue would create a cycle");
      cursorId = cursor.parentId;
    }
  }

  async function assertValidLabelIds(companyId: string, labelIds: string[], dbOrTx: any = db) {
    if (labelIds.length === 0) return;
    const existing = await dbOrTx
      .select({ id: labels.id })
      .from(labels)
      .where(and(eq(labels.companyId, companyId), inArray(labels.id, labelIds)));
    if (existing.length !== new Set(labelIds).size) {
      throw unprocessable("One or more labels are invalid for this company");
    }
  }

  async function syncIssueLabels(
    issueId: string,
    companyId: string,
    labelIds: string[],
    dbOrTx: any = db,
  ) {
    const deduped = [...new Set(labelIds)];
    await assertValidLabelIds(companyId, deduped, dbOrTx);
    await dbOrTx.delete(issueLabels).where(eq(issueLabels.issueId, issueId));
    if (deduped.length === 0) return;
    await dbOrTx.insert(issueLabels).values(
      deduped.map((labelId) => ({
        issueId,
        labelId,
        companyId,
      })),
    );
  }

  /**
   * Label NAMES for an explicit `labelIds` patch, validated against the company.
   *
   * The evidence gate keys its policy off label names, and it runs before the
   * update transaction that calls `syncIssueLabels`. Reading names from the DB
   * at gate time therefore yields the labels the issue is moving AWAY from.
   * Validation is duplicated from `assertValidLabelIds` deliberately: it has to
   * happen before the gate so an invalid-label patch reports the label error
   * rather than a misleading `missing-evidence`. (BLO-19047)
   */
  async function resolveLabelNames(
    dbOrTx: any,
    companyId: string,
    labelIds: string[],
  ): Promise<Array<{ name: string }>> {
    const deduped = [...new Set(labelIds)];
    if (deduped.length === 0) return [];
    const rows = await dbOrTx
      .select({ name: labels.name })
      .from(labels)
      .where(and(eq(labels.companyId, companyId), inArray(labels.id, deduped)));
    if (rows.length !== deduped.length) {
      throw unprocessable("One or more labels are invalid for this company");
    }
    return rows.map((row: { name: string }) => ({ name: row.name }));
  }

  async function getIssueRelationSummaryMap(
    companyId: string,
    issueIds: string[],
    dbOrTx: DbReader = db,
  ): Promise<Map<string, IssueRelationSummaryMap>> {
    const uniqueIssueIds = [...new Set(issueIds)];
    const empty = new Map<string, IssueRelationSummaryMap>();
    for (const issueId of uniqueIssueIds) {
      empty.set(issueId, { blockedBy: [], blocks: [] });
    }
    if (uniqueIssueIds.length === 0) return empty;

    const [blockedByRows, blockingRows] = await Promise.all([
      dbOrTx
        .select({
          currentIssueId: issueRelations.relatedIssueId,
          relatedId: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          priority: issues.priority,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          parkedUntil: issues.parkedUntil,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.issueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            eq(issueRelations.type, "blocks"),
            inArray(issueRelations.relatedIssueId, uniqueIssueIds),
          ),
        ),
      dbOrTx
        .select({
          currentIssueId: issueRelations.issueId,
          relatedId: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          priority: issues.priority,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          parkedUntil: issues.parkedUntil,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            eq(issueRelations.type, "blocks"),
            inArray(issueRelations.issueId, uniqueIssueIds),
          ),
        ),
    ]);

    for (const row of blockedByRows) {
      empty.get(row.currentIssueId)?.blockedBy.push(summarizeIssueRelationRow(row));
    }
    for (const row of blockingRows) {
      empty.get(row.currentIssueId)?.blocks.push(summarizeIssueRelationRow(row));
    }

    const terminalByRoot = await terminalExplicitBlockersByRoot(
      companyId,
      [...empty.values()].flatMap((relations) => relations.blockedBy),
      dbOrTx,
    );

    for (const relations of empty.values()) {
      relations.blockedBy.sort((a, b) => a.title.localeCompare(b.title));
      for (const blocker of relations.blockedBy) {
        const terminalBlockers = terminalByRoot.get(blocker.id);
        if (terminalBlockers && terminalBlockers.length > 0) {
          blocker.terminalBlockers = terminalBlockers;
        }
      }
      relations.blocks.sort((a, b) => a.title.localeCompare(b.title));
    }

    return empty;
  }

  async function withIssueRelationSummaries<T extends { id: string }>(
    companyId: string,
    rows: T[],
    dbOrTx: DbReader = db,
  ): Promise<Array<T & IssueRelationSummaryMap>> {
    if (rows.length === 0) return [];
    const relationMap = await getIssueRelationSummaryMap(
      companyId,
      rows.map((row) => row.id),
      dbOrTx,
    );
    return rows.map((row) => ({
      ...row,
      ...(relationMap.get(row.id) ?? { blockedBy: [], blocks: [] }),
    }));
  }

  async function assertNoBlockingCycles(
    companyId: string,
    issueId: string,
    blockerIssueIds: string[],
    dbOrTx: DbReader = db,
  ) {
    if (blockerIssueIds.length === 0) return;

    const rows = await dbOrTx
      .select({
        blockerIssueId: issueRelations.issueId,
        blockedIssueId: issueRelations.relatedIssueId,
      })
      .from(issueRelations)
      .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks")));

    const adjacency = new Map<string, string[]>();
    for (const row of rows) {
      const list = adjacency.get(row.blockerIssueId) ?? [];
      list.push(row.blockedIssueId);
      adjacency.set(row.blockerIssueId, list);
    }

    for (const blockerIssueId of blockerIssueIds) {
      const queue = [...(adjacency.get(issueId) ?? [])];
      const visited = new Set<string>([issueId]);
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (current === blockerIssueId) {
          throw unprocessable("Blocking relations cannot contain cycles");
        }
        if (visited.has(current)) continue;
        visited.add(current);
        queue.push(...(adjacency.get(current) ?? []));
      }
    }
  }

  async function lockBlockedByIssueRowsForUpdate(
    issueId: string,
    companyId: string,
    blockedByIssueIds: string[],
    dbOrTx: any = db,
  ) {
    const lockedIssueIds = [issueId, ...new Set(blockedByIssueIds)].sort();
    await dbOrTx.execute(
      sql`SELECT ${issues.id} FROM ${issues}
          WHERE ${and(eq(issues.companyId, companyId), inArray(issues.id, lockedIssueIds))}
          ORDER BY ${issues.id}
          FOR UPDATE`,
    );
  }

  async function syncBlockedByIssueIds(
    issueId: string,
    companyId: string,
    blockedByIssueIds: string[],
    actor: { agentId?: string | null; userId?: string | null } = {},
    dbOrTx: any = db,
  ): Promise<void> {
    if (dbOrTx === db) {
      return db.transaction((tx) =>
        syncBlockedByIssueIds(issueId, companyId, blockedByIssueIds, actor, tx),
      );
    }

    const deduped = [...new Set(blockedByIssueIds)];
    if (deduped.some((candidate) => candidate === issueId)) {
      throw unprocessable("Issue cannot be blocked by itself");
    }

    await lockIssueBlockerRelations(dbOrTx, companyId, issueId);

    await lockBlockedByIssueRowsForUpdate(issueId, companyId, deduped, dbOrTx);

    if (deduped.length > 0) {
      const relatedIssues = await dbOrTx
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), inArray(issues.id, deduped)));
      if (relatedIssues.length !== deduped.length) {
        throw unprocessable("Blocked-by issues must belong to the same company");
      }
      await assertNoBlockingCycles(companyId, issueId, deduped, dbOrTx);
    }

    // Diff rather than delete-and-reinsert: an unchanged edge keeps the creator
    // stamp of whoever declared it. `allow_dependency_edge` (authorization.ts)
    // reads that stamp, so re-stamping every edge on an unrelated write would
    // silently transfer authorship to the latest writer (BLO-30968).
    const blockerOf = and(
      eq(issueRelations.companyId, companyId),
      eq(issueRelations.relatedIssueId, issueId),
      eq(issueRelations.type, "blocks"),
    );
    const existing = new Set<string>(
      (await dbOrTx.select({ issueId: issueRelations.issueId }).from(issueRelations).where(blockerOf))
        .map((row: { issueId: string }) => row.issueId),
    );
    const removed = [...existing].filter((id) => !deduped.includes(id));
    if (removed.length > 0) {
      await dbOrTx.delete(issueRelations).where(and(blockerOf, inArray(issueRelations.issueId, removed)));
    }

    const added = deduped.filter((id) => !existing.has(id));
    if (added.length === 0) return;

    await dbOrTx.insert(issueRelations).values(
      added.map((blockerIssueId) => ({
        companyId,
        issueId: blockerIssueId,
        relatedIssueId: issueId,
        type: "blocks",
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.userId ?? null,
      })),
    );
  }

  // PEN-2074: a run that still holds an unreleased external runtime reservation is
  // parked on an external wait, not finished with its resources. Treating it as
  // reapable would clear the issue locks out from under the reservation and let a
  // competing run start against state the parked run still owns.
  async function hasActiveExternalRuntimeReservation(
    runId: string,
    dbOrTx: DbReader = db,
  ): Promise<boolean> {
    const activeReservation = await dbOrTx
      .select({ id: externalRuntimeReservations.id })
      .from(externalRuntimeReservations)
      .where(
        and(
          eq(externalRuntimeReservations.runId, runId),
          isNull(externalRuntimeReservations.releasedAt),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    return activeReservation !== null;
  }

  /**
   * PEN-2400 (Ally non-blocking 4): named for what it actually returns. Since
   * PEN-2074 this is not a status predicate — a terminal run that still holds an
   * unreleased `externalRuntimeReservations` row returns `false`, because the run
   * is parked on an external wait and still owns its slot. The old name
   * (`isTerminalOrMissingHeartbeatRun`) promised a pure status read, so a caller
   * going by the signature would adopt a lock out from under a live reservation.
   */
  async function isReleasedTerminalOrMissingHeartbeatRun(runId: string, dbOrTx: DbReader = db) {
    const run = await dbOrTx
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    if (!run) return true;
    if (!TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status)) return false;
    return !(await hasActiveExternalRuntimeReservation(runId, dbOrTx));
  }

  async function cancelNeverStartedOwnerRun(
    dbOrTx: any,
    run: {
      id: string;
      status: string;
      startedAt: Date | null;
      wakeupRequestId: string | null;
    } | null | undefined,
    input: { reason: string; errorCode: string },
  ) {
    if (!run || TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status)) return true;
    if (!isReapableHeartbeatRunRow(run)) return false;

    const now = new Date();
    const cancelled: { wakeupRequestId: string | null } | null = await dbOrTx
      .update(heartbeatRuns)
      .set({
        status: "cancelled",
        finishedAt: now,
        error: redactRunError(input.reason),
        errorCode: input.errorCode,
        updatedAt: now,
      })
      .where(
        and(
          eq(heartbeatRuns.id, run.id),
          inArray(heartbeatRuns.status, STALE_ISSUE_CONTEXT_RUN_STATUSES),
          isNull(heartbeatRuns.startedAt),
        ),
      )
      .returning({ wakeupRequestId: heartbeatRuns.wakeupRequestId })
      .then((rows: Array<{ wakeupRequestId: string | null }>) => rows[0] ?? null);
    if (!cancelled) return false;

    const wakeupRequestId = cancelled.wakeupRequestId ?? run.wakeupRequestId;
    if (wakeupRequestId) {
      await dbOrTx
        .update(agentWakeupRequests)
        .set({
          status: "skipped",
          finishedAt: now,
          error: input.reason,
          updatedAt: now,
        })
        .where(eq(agentWakeupRequests.id, wakeupRequestId));
    }
    return true;
  }

  async function isSameAgentRetryOfRun(input: {
    actorRunId: string;
    expectedCheckoutRunId: string;
    actorAgentId: string;
  }) {
    const run = await db
      .select({ agentId: heartbeatRuns.agentId, retryOfRunId: heartbeatRuns.retryOfRunId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, input.actorRunId))
      .then((rows) => rows[0] ?? null);

    return run?.agentId === input.actorAgentId && run.retryOfRunId === input.expectedCheckoutRunId;
  }

  async function isActiveActorRunForIssue(input: {
    issueId: string;
    companyId: string;
    actorAgentId: string;
    actorRunId: string;
  }) {
    const run = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, input.actorRunId),
          eq(heartbeatRuns.companyId, input.companyId),
          eq(heartbeatRuns.agentId, input.actorAgentId),
          eq(heartbeatRuns.status, "running"),
        ),
      )
      .then((rows) => rows[0] ?? null);

    if (!run || !run.contextSnapshot || typeof run.contextSnapshot !== "object" || Array.isArray(run.contextSnapshot)) {
      return false;
    }
    const context = run.contextSnapshot as Record<string, unknown>;
    return context.issueId === input.issueId || context.taskId === input.issueId;
  }

  async function isActorRunNewerThanIssueOwners(input: {
    companyId: string;
    actorRunId: string;
    ownerRunIds: string[];
  }) {
    const ownerRunIds = [...new Set(input.ownerRunIds.filter((id) => id && id !== input.actorRunId))];
    if (ownerRunIds.length === 0) return true;

    const rows = await db
      .select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, input.companyId),
          inArray(heartbeatRuns.id, [input.actorRunId, ...ownerRunIds]),
        ),
      );
    const createdAtByRunId = new Map(rows.map((row) => [row.id, row.createdAt.getTime()]));
    const actorCreatedAt = createdAtByRunId.get(input.actorRunId);
    if (actorCreatedAt == null) return false;

    return ownerRunIds.every((ownerRunId) => {
      const ownerCreatedAt = createdAtByRunId.get(ownerRunId);
      return ownerCreatedAt == null || actorCreatedAt > ownerCreatedAt;
    });
  }

  async function lockHeartbeatRunsForUpdate(
    tx: Pick<Db, "execute">,
    runIds: Array<string | null | undefined>,
  ) {
    const ids = [...new Set(runIds.filter((id): id is string => Boolean(id)))].sort();
    if (ids.length === 0) return;
    await tx.execute(
      sql`select ${heartbeatRuns.id} from ${heartbeatRuns} where ${heartbeatRuns.id} in (${
        sql.join(ids.map((id) => sql`${id}`), sql`, `)
      }) order by ${heartbeatRuns.id} for update`,
    );
  }

  // PEN-5351: `executionAgentNameKey` is not an independent column. It is the
  // name half of the (run id, agent name) pair that identifies the issue's
  // execution-lock holder, and the two writers that got it right —
  // `runningCheckoutExecutionPatch` above and the heartbeat claim
  // (`heartbeat.ts`) — set both halves in one `.set()`.
  //
  // The four `adopt*` writers below moved `executionRunId` and left whatever
  // name the PREVIOUS holder wrote, so the row read "run <new holder>" beside
  // "agent <previous holder>". The holder genuinely can change agent: the
  // heartbeat claim can hand the lock to an execution-review participant who is
  // not the assignee and stamp that agent's name, and when that run goes
  // terminal the assignee's own run adopts the lock back through
  // `adoptStaleCheckoutRun` — which carries no agent check. Every reader that
  // trusts the column then names a foreign seat as the owner of the reader's
  // own sibling run, which is the misattribution PEN-5342 exists to remove.
  //
  // Derived from the ADOPTING RUN's agent rather than from `input.actorAgentId`,
  // for the same reason `runningCheckoutExecutionPatch` reads it off the run
  // row: the column describes whose run holds `executionRunId`, so it has to
  // come from that run. A missing run row or a nameless agent yields `null`,
  // which CLEARS the stale name instead of keeping it — a column that says
  // nothing is recoverable by the reader, one that confidently names the wrong
  // agent is not.
  //
  // No `for update`: this is a denormalized label whose authoritative key
  // (`executionRunId`) is written in the same statement under the issue
  // ownership lock the callers already hold. A second row lock here would add a
  // lock edge for a value that arbitrates nothing.
  //
  // `actorRunId` is nullable on `StaleExecutionLockInput`, and a null one writes
  // a null `executionRunId` — no holder, so no holder name either.
  async function adoptedExecutionAgentNameKey(
    dbOrTx: Pick<Db, "select">,
    actorRunId: string | null | undefined,
  ) {
    if (!actorRunId) return null;
    const row = await dbOrTx
      .select({ agentName: agents.name })
      .from(heartbeatRuns)
      .leftJoin(
        agents,
        and(eq(agents.companyId, heartbeatRuns.companyId), eq(agents.id, heartbeatRuns.agentId)),
      )
      .where(eq(heartbeatRuns.id, actorRunId))
      .then((rows) => rows[0] ?? null);
    return normalizeAgentNameKey(row?.agentName);
  }

  async function adoptActiveActorIssueRun(input: {
    issueId: string;
    companyId: string;
    actorAgentId: string;
    actorRunId: string;
    expectedCheckoutRunId: string | null;
    expectedExecutionRunId: string | null;
  }) {
    if (!(await isActiveActorRunForIssue(input))) return null;
    if (!(await isActorRunNewerThanIssueOwners({
      companyId: input.companyId,
      actorRunId: input.actorRunId,
      ownerRunIds: [input.expectedCheckoutRunId, input.expectedExecutionRunId].filter((id): id is string => Boolean(id)),
    }))) return null;

    return db.transaction(async (tx) => {
      await lockIssueOwnership(tx, input.companyId, input.issueId);
      const lockedIssue = await tx
        .select({
          id: issues.id,
          companyId: issues.companyId,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, input.issueId))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (
        !lockedIssue ||
        lockedIssue.companyId !== input.companyId ||
        lockedIssue.status !== "in_progress" ||
        lockedIssue.assigneeAgentId !== input.actorAgentId ||
        lockedIssue.checkoutRunId !== input.expectedCheckoutRunId ||
        (input.expectedExecutionRunId
          ? lockedIssue.executionRunId !== input.expectedExecutionRunId
          : lockedIssue.executionRunId != null)
      ) {
        return null;
      }

      const ownerRunIds = [...new Set([input.expectedCheckoutRunId, input.expectedExecutionRunId]
        .filter((id): id is string => Boolean(id) && id !== input.actorRunId))];
      await lockHeartbeatRunsForUpdate(tx, [input.actorRunId, ...ownerRunIds]);
      const runs = await tx
        .select({
          id: heartbeatRuns.id,
          status: heartbeatRuns.status,
          startedAt: heartbeatRuns.startedAt,
          wakeupRequestId: heartbeatRuns.wakeupRequestId,
        })
        .from(heartbeatRuns)
        .where(inArray(heartbeatRuns.id, [input.actorRunId, ...ownerRunIds]));
      const runById = new Map(runs.map((run) => [run.id, run]));
      if (runById.get(input.actorRunId)?.status !== "running") return null;
      // BLO-46114: being newer is not a claim on the lock. A same-agent run under
      // maxConcurrentRuns > 1 must not strand an older owner that is still
      // working, so only a reapable (terminal or never-started) owner yields, and
      // a never-started one is reaped so it cannot start against the new owner.
      if (!ownerRunIds.every((id) => isReapableHeartbeatRunRow(runById.get(id)))) return null;
      for (const ownerRunId of ownerRunIds) {
        if (!(await cancelNeverStartedOwnerRun(tx, runById.get(ownerRunId), {
          reason: "Cancelled because the issue checkout was adopted by the current execution run",
          errorCode: "issue_checkout_adopted",
        }))) return null;
      }

      const adoptedAgentNameKey = await adoptedExecutionAgentNameKey(tx, input.actorRunId);
      const now = new Date();
      return tx
        .update(issues)
        .set({
          checkoutRunId: input.actorRunId,
          executionRunId: input.actorRunId,
          executionAgentNameKey: adoptedAgentNameKey,
          executionLockedAt: now,
          checkoutRestoreStatus: checkoutRestoreStatusExpression,
          updatedAt: now,
        })
        .where(
          and(
            eq(issues.id, input.issueId),
            eq(issues.companyId, input.companyId),
            eq(issues.status, "in_progress"),
            eq(issues.assigneeAgentId, input.actorAgentId),
            input.expectedCheckoutRunId
              ? eq(issues.checkoutRunId, input.expectedCheckoutRunId)
              : isNull(issues.checkoutRunId),
            input.expectedExecutionRunId
              ? eq(issues.executionRunId, input.expectedExecutionRunId)
              : undefined,
          ),
        )
        .returning({
          id: issues.id,
          companyId: issues.companyId,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .then((rows) => rows[0] ?? null);
    });
  }

  async function adoptStaleCheckoutRun(input: {
    issueId: string;
    companyId: string;
    actorAgentId: string;
    actorRunId: string;
    expectedCheckoutRunId: string;
  }) {
    const result = await db.transaction(async (tx) => {
      await lockIssueOwnership(tx, input.companyId, input.issueId);
      const lockedIssue = await tx
        .select({
          id: issues.id,
          companyId: issues.companyId,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, input.issueId))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (!lockedIssue) {
        return { adopted: null, latest: null };
      }

      if (
        lockedIssue.status !== "in_progress" ||
        lockedIssue.assigneeAgentId !== input.actorAgentId ||
        lockedIssue.checkoutRunId !== input.expectedCheckoutRunId
      ) {
        return { adopted: null, latest: lockedIssue };
      }

      const ownerRunIds = [...new Set([
        input.expectedCheckoutRunId,
        lockedIssue.executionRunId,
        input.actorRunId,
      ].filter((runId): runId is string => Boolean(runId)))].sort();
      const lockedRuns = await tx
        .select({
          id: heartbeatRuns.id,
          status: heartbeatRuns.status,
          startedAt: heartbeatRuns.startedAt,
          agentId: heartbeatRuns.agentId,
          retryOfRunId: heartbeatRuns.retryOfRunId,
          wakeupRequestId: heartbeatRuns.wakeupRequestId,
        })
        .from(heartbeatRuns)
        .where(inArray(heartbeatRuns.id, ownerRunIds))
        .orderBy(asc(heartbeatRuns.id))
        .for("update");
      const runById = new Map(lockedRuns.map((run) => [run.id, run]));
      const existingRun = runById.get(input.expectedCheckoutRunId) ?? null;
      const actorRun = runById.get(input.actorRunId) ?? null;
      const executionOwnerRun = lockedIssue.executionRunId
        ? runById.get(lockedIssue.executionRunId) ?? null
        : null;
      // BLO-20321: same reapability rule as clearStaleExecutionLock. This test
      // runs FIRST when checkoutRunId is set, so a divergence here would make the
      // fix unreachable for the common shape (checkout and execution locks both
      // pointing at one never-started run).
      const externalWaitHeld = await hasActiveExternalRuntimeReservation(
        input.expectedCheckoutRunId,
        tx,
      );
      const stale = isReapableHeartbeatRunRow(existingRun) && !externalWaitHeld;
      const actorLive = actorRun?.status === "running";
      const sameAgentRetry =
        actorRun?.agentId === input.actorAgentId &&
        actorRun.retryOfRunId === input.expectedCheckoutRunId;
      if ((!stale && (!sameAgentRetry || externalWaitHeld)) || !actorLive) {
        return { adopted: null, latest: lockedIssue };
      }

      const executionOwnerIsAllowed =
        !lockedIssue.executionRunId ||
        lockedIssue.executionRunId === input.actorRunId ||
        lockedIssue.executionRunId === input.expectedCheckoutRunId ||
        isReapableHeartbeatRunRow(executionOwnerRun);
      if (!executionOwnerIsAllowed) {
        return { adopted: null, latest: lockedIssue };
      }

      const cancellation = {
        reason: "Cancelled because the issue checkout was adopted by the current execution run",
        errorCode: "issue_checkout_adopted",
      };
      // BLO-6869: adoption is authorised by EITHER limb of the gate above, so the
      // reap must only be demanded of the limb that needs it. A same-agent retry
      // inherits the lock from its own parent run, which is still `running` and
      // therefore never reapable — requiring it to be cancellable-as-never-started
      // made that limb dead code and answered the retry with 409. When staleness
      // is what authorises adoption the reap is still mandatory, so a never-started
      // owner cannot start later against a state the adopter has since changed.
      if (
        (stale && !(await cancelNeverStartedOwnerRun(tx, existingRun, cancellation))) ||
        (lockedIssue.executionRunId !== input.expectedCheckoutRunId &&
          lockedIssue.executionRunId !== input.actorRunId &&
          !(await cancelNeverStartedOwnerRun(tx, executionOwnerRun, cancellation)))
      ) {
        return { adopted: null, latest: lockedIssue };
      }

      const adoptedAgentNameKey = await adoptedExecutionAgentNameKey(tx, input.actorRunId);
      const now = new Date();
      const adopted = await tx
        .update(issues)
        .set({
          checkoutRunId: input.actorRunId,
          executionRunId: input.actorRunId,
          executionAgentNameKey: adoptedAgentNameKey,
          executionLockedAt: now,
          checkoutRestoreStatus: checkoutRestoreStatusExpression,
          updatedAt: now,
        })
        .where(
          and(
            eq(issues.id, input.issueId),
            eq(issues.status, "in_progress"),
            eq(issues.assigneeAgentId, input.actorAgentId),
            eq(issues.checkoutRunId, input.expectedCheckoutRunId),
            lockedIssue.executionRunId
              ? eq(issues.executionRunId, lockedIssue.executionRunId)
              : isNull(issues.executionRunId),
          ),
        )
        .returning({
          id: issues.id,
          companyId: issues.companyId,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .then((rows) => rows[0] ?? null);
      if (adopted) {
        return { adopted, latest: adopted };
      }

      const latest = await tx
        .select({
          id: issues.id,
          companyId: issues.companyId,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, input.issueId))
        .then((rows) => rows[0] ?? null);
      return { adopted: null, latest };
    });

    if (result.adopted) {
      await cancelStaleIssueContextRuns({
        companyId: result.adopted.companyId,
        issueId: result.adopted.id,
        keepRunId: input.actorRunId,
        reason: "Cancelled because the issue checkout was adopted by the current execution run",
        errorCode: "issue_checkout_adopted",
      });
    }

    return result;
  }

  async function adoptUnownedCheckoutRun(input: {
    issueId: string;
    companyId: string;
    actorAgentId: string;
    actorRunId: string;
  }) {
    const adopted = await db.transaction(async (tx) => {
      await lockIssueOwnership(tx, input.companyId, input.issueId);
      const lockedIssue = await tx
        .select({
          id: issues.id,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, input.issueId))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (
        !lockedIssue ||
        lockedIssue.status !== "in_progress" ||
        lockedIssue.assigneeAgentId !== input.actorAgentId ||
        lockedIssue.checkoutRunId !== null ||
        (lockedIssue.executionRunId !== null && lockedIssue.executionRunId !== input.actorRunId)
      ) {
        return null;
      }

      await lockHeartbeatRunsForUpdate(tx, [input.actorRunId]);
      const actorRun = await tx
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, input.actorRunId))
        .then((rows) => rows[0] ?? null);
      if (actorRun?.status !== "running") return null;

      const adoptedAgentNameKey = await adoptedExecutionAgentNameKey(tx, input.actorRunId);
      const now = new Date();
      return tx
        .update(issues)
        .set({
          checkoutRunId: input.actorRunId,
          executionRunId: input.actorRunId,
          executionAgentNameKey: adoptedAgentNameKey,
          executionLockedAt: now,
          checkoutRestoreStatus: checkoutRestoreStatusExpression,
          updatedAt: now,
        })
        .where(
          and(
            eq(issues.id, input.issueId),
            eq(issues.status, "in_progress"),
            eq(issues.assigneeAgentId, input.actorAgentId),
            isNull(issues.checkoutRunId),
            or(isNull(issues.executionRunId), eq(issues.executionRunId, input.actorRunId)),
          ),
        )
        .returning({
          id: issues.id,
          companyId: issues.companyId,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .then((rows) => rows[0] ?? null);
    });

    if (adopted) {
      await cancelStaleIssueContextRuns({
        companyId: adopted.companyId,
        issueId: adopted.id,
        keepRunId: input.actorRunId,
        reason: "Cancelled because the issue checkout was adopted by the current execution run",
        errorCode: "issue_checkout_adopted",
      });
    }

    return adopted;
  }

  // PEN-2395: `assertCheckoutOwner` answers an authorization question, but it
  // answers it by *writing* — it adopts an unowned, stale, or dead-run checkout
  // so the calling run can proceed. Every one of those adoption writes (three
  // `adopt*` helpers plus the inline refresh after `clearStaleExecutionLock`)
  // sets `execution_run_id`, and that column is in the predicate of the
  // `issues_open_routine_execution_uq` partial index. So when a sibling open
  // execution of the same routine already holds the dispatch lock, the adoption
  // write raises 23505 and the caller's mutation dies with a 500 — including a
  // no-op payload, because this runs in the permission check before the payload
  // is even looked at, which is what made the row read as permanently
  // unwritable rather than merely locked.
  //
  // Adoption is opportunistic self-healing, so losing it is not a server error.
  // Two cases, and only one of them is a real conflict:
  //
  //   - the sibling's lock is held by a TERMINAL run. Nothing owns the work; the
  //     row is just littered. The index does not check run liveness, so a dead
  //     run's lock would otherwise wedge every other execution of that routine
  //     indefinitely — the "permanently unwritable" reading. Reap it and retry.
  //   - the sibling's lock is held by a LIVE run. Fail the way the explicit
  //     checkout path already does: a 409 naming the issue that holds the lock.
  function withOpenRoutineExecutionLockGuard<Result>(
    fn: (id: string, actorAgentId: string, actorRunId: string | null) => Promise<Result>,
  ) {
    return async (id: string, actorAgentId: string, actorRunId: string | null): Promise<Result> => {
      try {
        return await fn(id, actorAgentId, actorRunId);
      } catch (error) {
        if (!isOpenRoutineExecutionLockConflict(error)) throw error;

        const findLockOwner = async () => {
          const target = await db
            .select({ companyId: issues.companyId })
            .from(issues)
            .where(eq(issues.id, id))
            .then((rows) => rows[0] ?? null);
          return target
            ? await findOpenRoutineExecutionLockOwnerForIssue(db, target.companyId, id)
            : null;
        };

        let owner = await findLockOwner();
        // Retry once when nothing actually holds the key any more. Two ways to
        // learn that, and they are the same fact reported differently:
        //
        //   - the lookup comes back EMPTY. `findLockOwner` re-queries live state,
        //     so an empty result means the sibling's run ended and released
        //     `execution_run_id` in the window between the failed write and this
        //     select. That is the live moment PEN-2368 recovered on. Treating it
        //     as a conflict would emit a 409 naming no owner at all — a real
        //     state reported through the wrong channel, which is the very
        //     failure mode this guard exists to remove.
        //   - the lock is held by a TERMINAL run. Nothing owns the work, the row
        //     is just littered, so reap it and take the key.
        if (owner === null || (await clearExecutionRunIfTerminal(owner.id))) {
          if (owner) {
            // Reaping calls `restoreCheckoutPromotedStatus`, so an authorization
            // check on THIS issue can change a SIBLING issue's status. That is
            // legitimate self-healing, but invisible — log it so the change is
            // attributable when someone later asks why the owner moved.
            logger.info(
              {
                issueId: id,
                reapedOwnerIssueId: owner.id,
                reapedOwnerIdentifier: owner.identifier,
                reapedExecutionRunId: owner.executionRunId,
                actorAgentId,
                actorRunId,
              },
              "reaped a routine dispatch lock held by a terminal run on a sibling issue",
            );
          }
          try {
            return await fn(id, actorAgentId, actorRunId);
          } catch (retryError) {
            // Retried at most once. A second conflict means a live sibling took
            // the key in between, so report that rather than letting a raw 23505
            // escape as the 500 this whole guard exists to prevent.
            if (!isOpenRoutineExecutionLockConflict(retryError)) throw retryError;
            owner = await findLockOwner();
          }
        }

        // A null owner that survived the retry is contention, not ownership:
        // say so rather than asserting an owner the response cannot name.
        throw conflict(
          owner
            ? "Routine execution already locked by another open issue"
            : "Routine execution dispatch lock is contended; retry the request",
          {
            issueId: id,
            ownerIssueId: owner?.id ?? null,
            ownerIdentifier: owner?.identifier ?? null,
            ownerExecutionRunId: owner?.executionRunId ?? null,
            actorAgentId,
            actorRunId,
          },
        );
      }
    };
  }

  type TerminalIssueRunCleanupMode = "execution" | "checkout" | "both";

  async function withIssueOwnershipTransaction<T>(
    issueId: string,
    onMissing: T,
    operation: (tx: DbTransaction, companyId: string) => Promise<T>,
  ): Promise<T> {
    return db.transaction(async (tx) => {
      // Read the immutable company scope before taking the row lock. Every
      // ownership writer acquires the advisory key before its issue row lock;
      // doing the same here prevents the cleanup/adoption deadlock where one
      // path holds the row while waiting for the key and the other holds the
      // key while waiting for the row.
      const [identity] = await tx
        .select({ companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .limit(1);
      if (!identity) return onMissing;
      await lockIssueOwnership(tx, identity.companyId, issueId);
      return operation(tx, identity.companyId);
    });
  }

  /**
   * Clear terminal ownership while the issue arbitration lock is held.
   *
   * `checkout` cleanup deliberately clears the bundled execution columns too,
   * preserving the historical all-or-nothing behavior of
   * clearCheckoutRunIfTerminal. `both` is the old execution-then-checkout pair
   * evaluated in one transaction, so a competing adopter cannot commit in the
   * gap between the two cleanup statements.
   */
  async function clearTerminalIssueRunLocksInTx(
    tx: DbTransaction,
    issueId: string,
    mode: TerminalIssueRunCleanupMode,
    companyId: string,
    // PEN-6577: optional sink for the monitor-clear activity events the restore
    // below may log on `tx`. Omitted, publication stays inline — previous
    // behaviour, and the only option for a caller with no commit to drain after.
    deferredPublishes?: ActivityPublish[],
  ): Promise<boolean> {
    const [issue] = await tx
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        companyId: issues.companyId,
      })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
      .limit(1)
      .for("update");
    if (!issue) return false;

    const ownerRunIds = [...new Set([
      issue.checkoutRunId,
      issue.executionRunId,
    ].filter((runId): runId is string => Boolean(runId)))].sort();
    const ownerRuns = ownerRunIds.length > 0
      ? await tx
          .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(inArray(heartbeatRuns.id, ownerRunIds))
          .orderBy(asc(heartbeatRuns.id))
          .for("update")
      : [];
    const runById = new Map(ownerRuns.map((run) => [run.id, run]));
    const executionRun = issue.executionRunId
      ? runById.get(issue.executionRunId) ?? null
      : null;
    const checkoutRun = issue.checkoutRunId
      ? runById.get(issue.checkoutRunId) ?? null
      : null;
    // PEN-2074 conflict resolution: the original PR added a reservation-aware guard
    // at each of the three former call sites (clearExecutionRunIfTerminal and both
    // limbs of the checkout cleanup). `master` has since collapsed those sites into
    // this helper, so the guard is applied once here instead. A missing run row is
    // still terminal — matching both the pre-existing `!executionRun ||` shape and
    // the PR's own `if (run && ...)` guard, which skipped the check when the row
    // was absent.
    const executionTerminal = Boolean(issue.executionRunId) && (
      !executionRun || (
        TERMINAL_HEARTBEAT_RUN_STATUSES.has(executionRun.status) &&
        !(await hasActiveExternalRuntimeReservation(executionRun.id, tx))
      )
    );
    const checkoutTerminal = Boolean(issue.checkoutRunId) && (
      !checkoutRun || (
        TERMINAL_HEARTBEAT_RUN_STATUSES.has(checkoutRun.status) &&
        !(await hasActiveExternalRuntimeReservation(checkoutRun.id, tx))
      )
    );

    const clearExecution = (mode === "execution" || mode === "both") && executionTerminal;
    const clearCheckout = (mode === "checkout" || mode === "both") &&
      checkoutTerminal &&
      (!issue.executionRunId || issue.executionRunId === issue.checkoutRunId || executionTerminal);
    // A checkout cleanup historically clears the execution columns as part of
    // the same mutation, even when executionRunId is already NULL.
    const clearExecutionColumns = clearExecution || clearCheckout;
    if (!clearExecutionColumns && !clearCheckout) return false;

    const patch: Partial<typeof issues.$inferInsert> = { updatedAt: new Date() };
    if (clearCheckout) patch.checkoutRunId = null;
    if (clearExecutionColumns) {
      patch.executionRunId = null;
      patch.executionAgentNameKey = null;
      patch.executionLockedAt = null;
    }

    const conditions = [eq(issues.id, issueId), eq(issues.companyId, companyId)];
    if (clearCheckout) {
      conditions.push(
        issue.checkoutRunId
          ? eq(issues.checkoutRunId, issue.checkoutRunId)
          : isNull(issues.checkoutRunId),
      );
    }
    if (clearExecutionColumns) {
      conditions.push(
        issue.executionRunId
          ? eq(issues.executionRunId, issue.executionRunId)
          : isNull(issues.executionRunId),
      );
    }

    const updated = await tx
      .update(issues)
      .set(patch)
      .where(and(...conditions))
      .returning({ id: issues.id })
      .then((rows) => rows[0] ?? null);
    if (updated) {
      await restoreCheckoutPromotedStatus(tx, { issueId, companyId }, { deferredPublishes });
    }
    return Boolean(updated);
  }

  async function clearTerminalIssueRunLocks(
    issueId: string,
    mode: TerminalIssueRunCleanupMode,
  ): Promise<boolean> {
    // PEN-6577: drained after `withIssueOwnershipTransaction` commits. The
    // generic helper's `operation` contract is untouched — the sink is closed
    // over by the callback rather than threaded through its return type.
    const publishes: ActivityPublish[] = [];
    const cleared = await withIssueOwnershipTransaction(issueId, false, (tx, companyId) =>
      clearTerminalIssueRunLocksInTx(tx, issueId, mode, companyId, publishes));
    for (const publish of publishes) await publish();
    return cleared;
  }

  async function clearExecutionRunIfTerminal(issueId: string): Promise<boolean> {
    return clearTerminalIssueRunLocks(issueId, "execution");
  }

  // Used by checkout/ownership assertions that historically called the two
  // cleanup helpers back-to-back. Keep the pair in one transaction so an
  // adopter cannot commit between the execution and checkout cleanup passes.
  async function clearTerminalIssueRunLocksPair(issueId: string): Promise<boolean> {
    return clearTerminalIssueRunLocks(issueId, "both");
  }

  /**
   * PEN-5342: render a lock holder as `<run id> (agent <name>)`, never bare.
   *
   * A bare run id does not carry what it takes to be read correctly, and the
   * default a reader supplies for the missing half is "another run of mine".
   * Measured on PEN-5082 (cmt `e87c9e8b`): a DevOps run read a foreign holder
   * id off the in-pod push guard and reported, in good faith, "another DevOps
   * run is on this row right now" — the holder was an Engineer run. The cost
   * is not only forensic: in PEN-5082 instance 3 a run opened by correcting a
   * comment its SIBLING had written, then reasoned forward from that
   * corrupted belief about its own history.
   *
   * The name costs nothing: `describeIssueLockConflict` below joins `agents`
   * onto the round trip it already makes to read the holder rows. When that
   * join finds no agent row the id is still printed — an unnamed holder is
   * weaker evidence, not absent evidence — and the `agentId` field on the
   * structured `lockHolders[]` entry remains the machine-readable answer.
   */
  function holderAgentLabel(holder: { agentName: string | null; agentId: string | null }): string {
    if (holder.agentName) return `agent ${holder.agentName}`;
    if (holder.agentId) return `agent id ${holder.agentId}`;
    // Ally on #3314: the 409 remediation is the more widely read of the two
    // surfaces, so it carries the explicit clause rather than the terser
    // wording `formatContendingRunAgent` used to pair with.
    return "holding agent unknown — do not assume it is another run of your own agent";
  }

  function holderLabel(holder: { runId: string; agentName: string | null; agentId: string | null }): string {
    return `${holder.runId} — ${holderAgentLabel(holder)}`;
  }

  /**
   * Diagnostic detail for a 409 raised after the reap ladder above has already
   * declined to release the lock (BLO-28219).
   *
   * Before this existed, the conflict body carried only the two run ids, which
   * cannot distinguish the two cases that reach it — and they need opposite
   * responses:
   *
   *   - the holder is LIVE, i.e. a concurrent sibling run of the same agent
   *     (`maxConcurrentRuns > 1`). The fence is working as designed; the caller
   *     must yield, not retry, and must not re-file a platform bug.
   *   - the holder is not live but the row still could not be adopted (a
   *     genuinely wedged lock), which is the only case worth escalating.
   *
   * BLO-28219 was filed as the second case and was in fact the first: the
   * reporting run read `409` + a run id it knew had hit provider quota, and
   * concluded the lock outlived a dead run. The holder was a *different*, still
   * `running` sibling that only went terminal six minutes later, at which point
   * the lock released on its own within 200ms. Reporting liveness here is what
   * makes those two indistinguishable-by-run-id cases self-diagnosing.
   */
  async function describeIssueLockConflict(input: {
    checkoutRunId: string | null;
    executionRunId: string | null;
    actorAgentId: string;
    actorRunId: string | null;
  }) {
    const ownerRunIds = [...new Set([
      input.checkoutRunId,
      input.executionRunId,
    ].filter((runId): runId is string => Boolean(runId)))].sort();

    // BLO-28441: read the ACTOR's own run in the same round trip as the holders'.
    // A run the server has already marked terminal keeps executing for ~10 more
    // minutes, and every health signal available to it — `/agents/me`, its own
    // pod, `lastHeartbeatAt` — reads clean, so it cannot discover why its writes
    // are refused. Its comments still succeed, so it goes on publishing confident
    // analysis derived from a state the server considers dead. Reporting the
    // holder alone cannot explain that 409: the cause is the caller, not the row.
    const lookupRunIds = [...new Set([...ownerRunIds, input.actorRunId]
      .filter((runId): runId is string => Boolean(runId)))];

    let runRows: {
      id: string;
      agentId: string | null;
      agentName: string | null;
      status: string;
      startedAt: Date | null;
    }[] = [];
    let lookupFailed = false;
    if (lookupRunIds.length > 0) {
      try {
        // PEN-5342: `agentName` joins onto the SAME round trip that already
        // reads the holder rows — no extra query, no extra latency on the 409
        // path. A bare run id is the input to the measured misread this join
        // exists to prevent (see `holderAgentLabel`).
        runRows = await db
          .select({
            id: heartbeatRuns.id,
            agentId: heartbeatRuns.agentId,
            agentName: agents.name,
            status: heartbeatRuns.status,
            startedAt: heartbeatRuns.startedAt,
          })
          .from(heartbeatRuns)
          .leftJoin(agents, and(eq(agents.companyId, heartbeatRuns.companyId), eq(agents.id, heartbeatRuns.agentId)))
          .where(inArray(heartbeatRuns.id, lookupRunIds))
          .orderBy(asc(heartbeatRuns.id));
      } catch {
        lookupFailed = true;
      }
    }
    const runById = new Map(runRows.map((run) => [run.id, run]));

    const actorRun = input.actorRunId ? runById.get(input.actorRunId) ?? null : null;
    const actorRunStatus = actorRun?.status ?? null;
    // Only claim the caller's own run is dead when a row was actually read and
    // the gate this mirrors would refuse it: `runningCheckoutExecutionPatch`
    // grants the lock only to a run whose status is exactly `running`, so
    // anything else -- terminal, never-started, or parked in `scheduled_retry`
    // with startedAt set by the retry ladder -- is refused on that path. This
    // is NOT a universal rule for `assertCheckoutOwner`: `resolveSameRunOwnership`
    // is consulted first and grants a run that is its own holder without
    // reading its status, so a parked run whose lock columns point at itself
    // never reaches this 409 at all (BLO-35402 tracks closing that; it is a
    // behaviour change and out of scope here). Mirroring the `running` condition
    // rather than `isReapableHeartbeatRunRow` matters for the parked case,
    // which reapability treats as alive and which otherwise gets the "retry
    // once" misdirection this remediation replaces. A missing row, or a failed
    // lookup, is NOT evidence of death — telling a healthy run to stop working
    // is the expensive direction to be wrong in, so this fails closed to the
    // existing holder-shaped remediation.
    const actorRunRemediation = actorRun != null && actorRunStatus !== "running"
      ? `Your own run (${input.actorRunId}) is \`${actorRunStatus}\`, so the server will not grant it this lock however the holder resolves. Do NOT retry and do NOT re-file a platform bug — stop working this issue and let your successor run pick it up. Note your comments still succeed, so anything you publish from here is derived from a run the server considers dead.`
      : null;

    if (ownerRunIds.length === 0) {
      return {
        lockHolders: [],
        holderLiveness: "no_holder" as const,
        concurrentSiblingRun: false,
        actorRunStatus,
        remediation: actorRunRemediation
          ?? "No lock holder was present in the conflict snapshot; retry once, then re-read the issue before escalating.",
      };
    }

    if (lookupFailed) {
      return {
        lockHolders: ownerRunIds.map((runId) => ({
          runId,
          agentId: null,
          agentName: null,
          status: null,
          live: null,
          sameAgentAsActor: false,
        })),
        holderLiveness: "unknown" as const,
        concurrentSiblingRun: false,
        actorRunStatus,
        remediation: "The lock-holder status could not be read; retry once, then re-read the issue before escalating.",
      };
    }
    const ownerRunById = runById;

    const holders = ownerRunIds.map((runId) => {
      const run = ownerRunById.get(runId) ?? null;
      return {
        runId,
        agentId: run?.agentId ?? null,
        agentName: run?.agentName ?? null,
        status: run?.status ?? null,
        // "Live" is the exact complement of reapable: a terminal run, or a
        // never-started queued/scheduled_retry one, holds no real claim.
        live: run != null && !isReapableHeartbeatRunRow(run),
        sameAgentAsActor: run?.agentId === input.actorAgentId,
      };
    });

    const liveHolders = holders.filter((holder) => holder.live);
    const liveSiblings = liveHolders.filter((holder) => holder.sameAgentAsActor);

    return {
      lockHolders: holders,
      // The single field a caller should branch on before deciding whether this
      // 409 is a bug at all.
      holderLiveness: liveHolders.length > 0 ? ("live" as const) : ("not_live" as const),
      concurrentSiblingRun: liveSiblings.length > 0,
      actorRunStatus,
      // `remediation` specifically: the error handler hoists a string under this
      // key to the top level of the response body, so the fix path is visible
      // without the caller having to dig into `details`.
      //
      // A dead caller outranks every holder-shaped explanation: if the actor's
      // own run cannot hold a lock, what the holder is doing is irrelevant.
      remediation: actorRunRemediation ?? (liveHolders.length === 0
        ? "The lock holder was not live in this snapshot. Retry once so a terminal or queued holder can be reaped; escalate only if the conflict persists."
        : liveSiblings.length > 0
          ? `Expected: a concurrent run of your own agent (${liveSiblings.map(holderLabel).join(", ")}) is live and holds this issue. Do NOT retry or re-file a platform bug — yield this issue to the sibling run, or wait for it to finish and the lock releases automatically.`
          // PEN-5342: name WHICH agent. This branch is reached precisely when
          // the holder is NOT your own seat, and a reader handed a bare id
          // defaults to "another run of mine" — the one reading this branch
          // cannot afford, because it is the reading this branch exists to
          // refute.
          : `Another agent's live run (${liveHolders.map(holderLabel).join(", ")}) holds this issue. Comment instead of mutating, or wait for that run to finish.`),
    };
  }

  type StaleExecutionLockInput = {
    issueId: string;
    companyId: string;
    expectedCheckoutRunId: string | null;
    expectedExecutionRunId: string;
    actorRunId: string | null;
  };

  async function clearStaleExecutionLockInTx(
    tx: DbTransaction,
    input: StaleExecutionLockInput,
  ): Promise<boolean> {
    // BLO-20321: reap never-started (`queued` / `scheduled_retry`) owners as well
    // as terminal ones. Callers re-acquire the lock and then run
    // cancelStaleIssueContextRuns(keepRunId: <actor run>), which cancels the
    // superseded run — so it cannot start later against a status the assignee has
    // since changed.
    const [issue] = await tx
      .select({
        companyId: issues.companyId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)))
      .for("update")
      .limit(1);
    if (
      !issue ||
      issue.executionRunId !== input.expectedExecutionRunId ||
      issue.checkoutRunId !== input.expectedCheckoutRunId
    ) return false;

    const ownerRunIds = [...new Set([
      input.expectedExecutionRunId,
      input.expectedCheckoutRunId,
    ].filter((runId): runId is string => Boolean(runId)))].sort();
    const ownerRuns = await tx
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        startedAt: heartbeatRuns.startedAt,
        wakeupRequestId: heartbeatRuns.wakeupRequestId,
      })
      .from(heartbeatRuns)
      .where(inArray(heartbeatRuns.id, ownerRunIds))
      .orderBy(asc(heartbeatRuns.id))
      .for("update");
    const ownerRunById = new Map(ownerRuns.map((run) => [run.id, run]));
    const executionOwnerRun = ownerRunById.get(input.expectedExecutionRunId) ?? null;
    const distinctCheckoutOwnerId = input.expectedCheckoutRunId !== null &&
      input.expectedCheckoutRunId !== input.actorRunId &&
      input.expectedCheckoutRunId !== input.expectedExecutionRunId
        ? input.expectedCheckoutRunId
        : null;
    const distinctCheckoutOwnerRun = distinctCheckoutOwnerId
      ? ownerRunById.get(distinctCheckoutOwnerId) ?? null
      : null;
    if (distinctCheckoutOwnerId && !isReapableHeartbeatRunRow(distinctCheckoutOwnerRun)) {
      return false;
    }

    const cancellation = {
      reason: "Cancelled because the stale issue execution lock was released",
      errorCode: "issue_execution_lock_reaped",
    };
    if (
      !(await cancelNeverStartedOwnerRun(tx, executionOwnerRun, cancellation)) ||
      (distinctCheckoutOwnerId &&
        !(await cancelNeverStartedOwnerRun(tx, distinctCheckoutOwnerRun, cancellation)))
    ) return false;

    const cleared = await tx
      .update(issues)
      .set({
        executionRunId: null,
        executionAgentNameKey: null,
        executionLockedAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(issues.id, input.issueId),
          eq(issues.companyId, input.companyId),
          eq(issues.executionRunId, input.expectedExecutionRunId),
          input.expectedCheckoutRunId
            ? eq(issues.checkoutRunId, input.expectedCheckoutRunId)
            : isNull(issues.checkoutRunId),
        ),
      )
      .returning({ id: issues.id })
      .then((rows) => rows[0] ?? null);

    return cleared != null;
  }

  async function clearStaleExecutionLock(input: StaleExecutionLockInput): Promise<boolean> {
    return withIssueOwnershipTransaction(input.issueId, false, (tx) =>
      clearStaleExecutionLockInTx(tx, input));
  }

  async function adoptStaleExecutionLock(input: StaleExecutionLockInput & { actorAgentId: string }) {
    return withIssueOwnershipTransaction(input.issueId, null, async (tx) => {
      const cleared = await clearStaleExecutionLockInTx(tx, input);
      if (!cleared) return null;

      const adoptedAgentNameKey = await adoptedExecutionAgentNameKey(tx, input.actorRunId);
      return tx
        .update(issues)
        .set({
          checkoutRunId: input.actorRunId,
          executionRunId: input.actorRunId,
          executionAgentNameKey: adoptedAgentNameKey,
          executionLockedAt: new Date(),
          checkoutRestoreStatus: checkoutRestoreStatusExpression,
          updatedAt: new Date(),
        })
        .where(and(
          eq(issues.id, input.issueId),
          eq(issues.companyId, input.companyId),
          eq(issues.status, "in_progress"),
          eq(issues.assigneeAgentId, input.actorAgentId),
          isNull(issues.executionRunId),
          input.expectedCheckoutRunId
            ? eq(issues.checkoutRunId, input.expectedCheckoutRunId)
            : isNull(issues.checkoutRunId),
        ))
        .returning({
          id: issues.id,
          companyId: issues.companyId,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .then((rows) => rows[0] ?? null);
    });
  }

  async function cancelStaleIssueContextRuns(input: {
    companyId: string;
    issueId: string;
    keepRunId?: string | null;
    reason: string;
    errorCode: string;
  }, dbOrTx: any = db) {
    const now = new Date();
    const conditions: SQL[] = [
      eq(heartbeatRuns.companyId, input.companyId),
      inArray(heartbeatRuns.status, STALE_ISSUE_CONTEXT_RUN_STATUSES),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.issueId}`,
    ];
    if (input.keepRunId) {
      conditions.push(ne(heartbeatRuns.id, input.keepRunId));
    }

    const cancelled: Array<{ id: string; wakeupRequestId: string | null }> = await dbOrTx
      .update(heartbeatRuns)
      .set({
        status: "cancelled",
        finishedAt: now,
        error: redactRunError(input.reason),
        errorCode: input.errorCode,
        updatedAt: now,
      })
      .where(and(...conditions))
      .returning({
        id: heartbeatRuns.id,
        wakeupRequestId: heartbeatRuns.wakeupRequestId,
      });

    const wakeupRequestIds = cancelled
      .map((run: { wakeupRequestId: string | null }) => run.wakeupRequestId)
      .filter((id: string | null): id is string => Boolean(id));
    if (wakeupRequestIds.length > 0) {
      await dbOrTx
        .update(agentWakeupRequests)
        .set({
          status: "skipped",
          finishedAt: now,
          error: input.reason,
          updatedAt: now,
        })
        .where(inArray(agentWakeupRequests.id, wakeupRequestIds));
    }

    return cancelled.length;
  }

  // Symmetric to clearExecutionRunIfTerminal. Clears checkoutRunId (and the
  // bundled execution lock cols) when the row's checkoutRunId points at a
  // heartbeat run that is terminal or no longer exists. No assignee/status
  // precondition: a terminal run holds no real claim regardless of who is
  // assigned or what status the issue is currently in.
  async function clearCheckoutRunIfTerminal(issueId: string): Promise<boolean> {
    return clearTerminalIssueRunLocks(issueId, "checkout");
  }

  // BLO-27572: `update` needs `addComment` to post the routine cancellation
  // receipt, but both are properties of the same object literal below, so
  // `update` cannot name it directly without making the literal
  // self-referential (which defeats TypeScript's inference for it). Bound
  // immediately after the literal is constructed and read only from inside
  // `update`, which cannot run until the factory has returned.
  let addCommentPort!: SchedulerHeartbeatAddComment;

  const service = {
    clearExecutionRunIfTerminal,
    clearCheckoutRunIfTerminal,
    // Exposed for the PATCH /issues/:id terminal-status transition (BLO-23206),
    // which is the one drain site that lives in the routes layer rather than
    // here. Cancelling an issue previously ended at most ONE run — the running
    // one — leaving queued/scheduled_retry rows to be claimed against the dead
    // issue on the next 30s scheduler tick.
    cancelStaleIssueContextRuns,

    list: async (companyId: string, filters?: IssueFilters) => {
      if (filters?.attention === "blocked") {
        return listBlockedInboxIssues(db, companyId, {
          ...filters,
          includeBlockedBy: true,
          includeBlockedInboxAttention: true,
        });
      }

      const conditions = [eq(issues.companyId, companyId), visibleIssueCondition()];
      const assigneeAgentFilter = parseIssueAssigneeAgentFilter(filters?.assigneeAgentId);
      assertValidAssigneeAgentFilter(assigneeAgentFilter);
      const limit = typeof filters?.limit === "number" && Number.isFinite(filters.limit)
        ? Math.max(1, Math.floor(filters.limit))
        : undefined;
      const offset = typeof filters?.offset === "number" && Number.isFinite(filters.offset)
        ? Math.max(0, Math.floor(filters.offset))
        : 0;
      const touchedByUserId = filters?.touchedByUserId?.trim() || undefined;
      const inboxArchivedByUserId = filters?.inboxArchivedByUserId?.trim() || undefined;
      const unreadForUserId = filters?.unreadForUserId?.trim() || undefined;
      const contextUserId = unreadForUserId ?? touchedByUserId ?? inboxArchivedByUserId;
      const includeBlockedBy = filters?.includeBlockedBy === true;
      const includeBlockedInboxAttention = filters?.includeBlockedInboxAttention === true;
      const includeLiveDescendantSummary = filters?.includeLiveDescendantSummary === true;
      const rawSearch = filters?.q?.trim() ?? "";
      const hasSearch = rawSearch.length > 0;
      const escapedSearch = hasSearch ? escapeLikePattern(rawSearch) : "";
      const startsWithPattern = `${escapedSearch}%`;
      const containsPattern = `%${escapedSearch}%`;
      // PEN-3596: the four search branches and their relevance ranks are built
      // ONCE, by `issueSearchArmsSubquery`, and joined. They used to be six
      // per-row `ILIKE`/`EXISTS` fragments re-derived in the ORDER BY `CASE`;
      // the comment one was a correlated probe costing ~61% of execution in
      // production. See that function's header for the measurement.
      if (filters?.descendantOf) {
        conditions.push(sql<boolean>`
          ${issues.id} IN (
            WITH RECURSIVE descendants(id) AS (
              SELECT ${issues.id}
              FROM ${issues}
              WHERE ${issues.companyId} = ${companyId}
                AND ${issues.parentId} = ${filters.descendantOf}
              UNION
              SELECT ${issues.id}
              FROM ${issues}
              JOIN descendants ON ${issues.parentId} = descendants.id
              WHERE ${issues.companyId} = ${companyId}
            )
            SELECT id FROM descendants
          )
        `);
      }
      const lowTrustCondition = lowTrustBoundaryIssueCondition(companyId, filters?.lowTrustBoundary);
      if (lowTrustCondition) conditions.push(lowTrustCondition);
      if (filters?.status) {
        const statuses = parseStatusFilter(filters.status);
        conditions.push(statuses.length === 1 ? eq(issues.status, statuses[0]) : inArray(issues.status, statuses));
      }
      if (assigneeAgentFilter === null) {
        conditions.push(isNull(issues.assigneeAgentId));
      } else if (assigneeAgentFilter) {
        conditions.push(eq(issues.assigneeAgentId, assigneeAgentFilter));
      }
      if (filters?.participantAgentId) {
        conditions.push(participatedByAgentCondition(companyId, filters.participantAgentId));
      }
      if (filters?.assigneeUserId) {
        conditions.push(eq(issues.assigneeUserId, filters.assigneeUserId));
      }
      if (touchedByUserId) {
        conditions.push(touchedByUserCondition(companyId, touchedByUserId));
      }
      if (inboxArchivedByUserId) {
        conditions.push(inboxVisibleForUserCondition(companyId, inboxArchivedByUserId));
      }
      if (unreadForUserId) {
        conditions.push(unreadForUserCondition(companyId, unreadForUserId));
      }
      if (filters?.projectId) conditions.push(eq(issues.projectId, filters.projectId));
      if (filters?.workspaceId) {
        conditions.push(or(
          eq(issues.executionWorkspaceId, filters.workspaceId),
          eq(issues.projectWorkspaceId, filters.workspaceId),
        )!);
      }
      if (filters?.executionWorkspaceId) {
        conditions.push(eq(issues.executionWorkspaceId, filters.executionWorkspaceId));
      }
      if (filters?.parentId) conditions.push(eq(issues.parentId, filters.parentId));
      if (filters?.originKind) conditions.push(eq(issues.originKind, filters.originKind));
      if (filters?.originKindPrefix) conditions.push(like(issues.originKind, `${filters.originKindPrefix}%`));
      if (filters?.originId) conditions.push(eq(issues.originId, filters.originId));
      if (filters?.originFingerprint) conditions.push(eq(issues.originFingerprint, filters.originFingerprint));
      if (filters?.hasPlanDocument !== undefined) {
        conditions.push(hasPlanDocumentCondition(companyId, filters.hasPlanDocument));
      }
      if (!shouldIncludePluginOperationIssues(filters)) {
        conditions.push(nonPluginOperationIssueCondition());
      }
      if (filters?.labelId) {
        const labeledIssueIds = await db
          .select({ issueId: issueLabels.issueId })
          .from(issueLabels)
          .where(and(eq(issueLabels.companyId, companyId), eq(issueLabels.labelId, filters.labelId)));
        if (labeledIssueIds.length === 0) return [];
        conditions.push(inArray(issues.id, labeledIssueIds.map((row) => row.issueId)));
      }
      // PEN-3596: membership in the search arms is expressed as the JOIN below,
      // not as a WHERE predicate, so the same indexed pass yields both "does
      // this row match?" and "how well?". Pushing an `id IN (...)` here as
      // well would run the four arms a second time.
      if (
        (filters?.excludeRoutineExecutions && !filters?.originKind && !filters?.originKindPrefix && !filters?.originId) ||
        shouldExcludeRoutineExecutionIssues(filters)
      ) {
        conditions.push(nonRoutineExecutionIssueCondition());
      }
      if (filters?.afterId) {
        conditions.push(
          filters.sortDir === "desc" ? lt(issues.id, filters.afterId) : gt(issues.id, filters.afterId),
        );
      }
      const priorityOrder = sql`CASE ${issues.priority} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;
      // PEN-3596: the relevance key is now a COLUMN off the joined arms, not a
      // `CASE` that re-derives four `ILIKE`s (one of them a correlated probe
      // over `issue_comments`) for every candidate row before `LIMIT` can
      // discard it. Ranks and ordering are unchanged — see
      // `issueSearchArmsSubquery` for the equivalence argument and the
      // production measurement that motivated it.
      const searchOrder = issueSearchRankExpr();
      const orderBySpec = {
        hasSearch,
        priorityOrder,
        sortField: filters?.sortField,
        sortDir: filters?.sortDir,
      };
      // PEN-3596: DEFERRED JOIN (late row lookup). The page is chosen on a
      // NARROW tuple -- `issues.id` plus the relevance rank -- and only the
      // `limit` rows that survive `ORDER BY ... LIMIT` are then widened to the
      // full `issueListSelect` column set.
      //
      // WHY. `issueListSelect` is 41 columns and three of them are PER-ROW
      // COMPUTATION, not a column read: `executionState` is a `jsonb_each` +
      // `jsonb_object_agg` round trip, `monitorStatus` a second jsonb descent,
      // and `description` a `substring()` over a TOAST'd value. In the single-
      // statement shape those run for EVERY candidate row the WHERE admits,
      // because the Sort node carries the full output tuple and `LIMIT` cannot
      // discard a row until after it has been produced. The cost was therefore
      // CANDIDATE-bound while the result is PAGE-bound -- `limit=15` and
      // `limit=1000` paid the same widening bill. That is the same defect class
      // #3539 removed from the relevance key and PEN-5213 removed from the sort
      // key; this is the third and last instance of it in this statement.
      //
      // The inner query keeps the arms join, the full `conditions` set and the
      // exact `issueListOrderBy` ordering, so the set of ids and their order are
      // unchanged by construction. The outer re-applies the SAME ordering --
      // a join does not preserve subquery order, so this is required for
      // correctness, not belt-and-braces -- reading the rank off the subquery
      // rather than recomputing it.
      //
      // ⚠️ Gated on `limit !== undefined`. With no limit every candidate row is
      // returned anyway, so the widening is not avoidable and the extra join
      // would be pure overhead; that path keeps the previous single-statement
      // shape byte-identical.
      //
      // ⛔ `searchRank` is selected unconditionally (a literal `0` when there is
      // no search) so the subquery's row type does not vary with `hasSearch`.
      // `issueListOrderBy` still ignores it on the no-search branch, so the
      // no-search ORDER BY is unchanged.
      // ⛔ `.as(...)` is REQUIRED, not cosmetic: drizzle refuses to reference a
      // raw-SQL field of a subquery that carries no alias, and the refusal is a
      // runtime throw from the selection proxy rather than a type error.
      const narrowPageSelect = {
        id: issues.id,
        searchRank: (hasSearch ? searchOrder : sql<number>`0`).as("search_rank"),
      };
      const scopedKeyQuery = db.select(narrowPageSelect).from(issues).$dynamic();
      const joinedKeyQuery = hasSearch
        ? scopedKeyQuery.innerJoin(
          issueSearchArmsSubquery(companyId, startsWithPattern, containsPattern),
          issueSearchArmsJoinOn(),
        )
        : scopedKeyQuery;
      const orderedKeyQuery = joinedKeyQuery
        .where(and(...conditions))
        .orderBy(...issueListOrderBy({ ...orderBySpec, searchOrder }));

      // `$dynamic()` so the join can be conditional without the builder type
      // changing under the assignment; the no-search statement is byte-identical
      // to what it was before this change.
      const scopedQuery = db.select(issueListSelect).from(issues).$dynamic();
      const joinedQuery = hasSearch
        ? scopedQuery.innerJoin(
          issueSearchArmsSubquery(companyId, startsWithPattern, containsPattern),
          issueSearchArmsJoinOn(),
        )
        : scopedQuery;
      const baseQuery = joinedQuery
        .where(and(...conditions))
        .orderBy(...issueListOrderBy({ ...orderBySpec, searchOrder }));

      let pageQuery: any;
      if (limit === undefined) {
        pageQuery = offset > 0 ? baseQuery.offset(offset) : baseQuery;
      } else {
        const keyPageQuery = offset > 0
          ? orderedKeyQuery.limit(limit).offset(offset)
          : orderedKeyQuery.limit(limit);
        const pageSubquery = keyPageQuery.as(ISSUE_LIST_PAGE_ALIAS);
        pageQuery = db
          .select(issueListSelect)
          .from(issues)
          .innerJoin(pageSubquery, eq(pageSubquery.id, issues.id))
          .orderBy(...issueListOrderBy({
            ...orderBySpec,
            searchOrder: sql<number>`${pageSubquery.searchRank}`,
          }));
      }
      // PEN-4450: this is the primary list surface and it had NO description post-step —
      // it returned the raw `issueListSelect` slice. With the probe in that slice, omitting
      // the mapper here would ship 1201 code points and no flag; it is also the path whose
      // description must stay byte-identical to `listBlockedInboxIssues` (the cross-endpoint
      // equality test couples them).
      // PEN-5223: the ONE place that holds both the executed statement and its
      // parameters. `auto_explain` cannot log a statement cancelled by
      // `statement_timeout` (the portal is left PORTAL_FAILED, so `ExecutorEnd`
      // — its only emit site — never runs), so this await is the only seam from
      // which the >30s issues-list plan is reachable at all. Default-off; see
      // `captureTimedOutIssueListPlan` for why the captured plan is the plan
      // production chose rather than a proxy for it.
      //
      // `list()` is deliberately NOT wrapped in `withDbRetry`, so a 57014
      // surfaces here once. Adding a retry wrapper above this would fire the
      // capture per attempt — bound it there if that ever changes.
      let pageRows: any[];
      try {
        pageRows = await pageQuery;
      } catch (error) {
        // Deliberately NOT awaited. The tenant's request has already failed;
        // awaiting would add pool-checkout wait plus up to 2s of planning to a
        // response that is going to be a 503 either way — and a 57014 burst is
        // exactly when the pool is most contended. `captureTimedOutIssueListPlan`
        // never rejects (it swallows everything), so this cannot become an
        // unhandled rejection.
        void captureTimedOutIssueListPlan({
          db,
          query: pageQuery,
          error,
          companyId,
          hasSearch,
          // The LENGTH, never the term: these are user-entered search strings.
          searchTermLength: rawSearch.length,
        });
        throw error;
      }
      // PEN-5296: the deliberate counterpart to the capture above. That one
      // plans a statement that FAILED; this one measures a statement that
      // SUCCEEDED, which is the only way to get actual-vs-estimated row counts
      // -- and `EXPLAIN` without `ANALYZE` has none. Reaching it requires an
      // operator to have named this exact search term in
      // `PAPERCLIP_EXPLAIN_ANALYZE_ISSUE_LIST_TERM`, so it cannot fire on
      // arbitrary tenant traffic, and its placement HERE rather than in the
      // `catch` is what keeps PEN-5223's "never ANALYZE a timed-out statement"
      // rule structurally true rather than merely observed.
      //
      // Deliberately NOT awaited, for a different reason than the capture
      // above: this one re-executes a ~25s statement, and the tenant's response
      // is already complete. Never rejects (it swallows everything).
      if (hasSearch) {
        void captureIssueListAnalyzeProbe({
          db,
          query: pageQuery,
          companyId,
          searchTerm: rawSearch,
          rowsReturned: pageRows.length,
        });
      }
      const rows = pageRows.map((row: any) => ({
        ...row,
        ...projectIssueListDescription(row.description),
      }));
      // BLO-44407: list rows carry no `executionPolicy` key at runtime (see issueListSelect).
      const withLabels = await withIssueLabels(db, rows as IssueListSelectRow[]);
      // Both derived maps are built from the already-paginated page, so this
      // stays additive to the row shape and neutral to `limit`/`offset`.
      const [runMap, retryMap] = await Promise.all([
        activeRunMapForIssues(db, withLabels),
        scheduledRetryProjectionMapForIssues(db, companyId, withLabels.map((row: IssueWithLabels) => row.id)),
      ]);
      const withRuns = withActiveRuns(withLabels, runMap, retryMap);
      if (withRuns.length === 0) {
        return withRuns;
      }

      const issueIds = withRuns.map((row) => row.id);
      const [statsRows, readRows, lastActivityRows, archiveRows, blockedByMap, liveDescendantCountByIssueId] = await Promise.all([
        contextUserId
          ? userCommentStatsForIssues(db, companyId, contextUserId, issueIds)
          : Promise.resolve([]),
        contextUserId
          ? userReadStatsForIssues(db, companyId, contextUserId, issueIds)
          : Promise.resolve([]),
        lastActivityStatsForIssues(db, companyId, issueIds),
        contextUserId
          ? inboxArchiveRowsForIssues(db, companyId, contextUserId, issueIds)
          : Promise.resolve([]),
        includeBlockedBy
          ? blockedByMapForIssues(db, companyId, issueIds)
          : Promise.resolve(new Map<string, IssueRelationIssueSummary[]>()),
        includeLiveDescendantSummary
          ? liveDescendantCountMapForIssues(db, companyId, issueIds)
          : Promise.resolve(new Map<string, number>()),
      ]);
      const statsByIssueId = new Map(statsRows.map((row) => [row.issueId, row]));
      const lastActivityByIssueId = new Map(lastActivityRows.map((row) => [row.issueId, row]));
      const archiveByIssueId = new Map(archiveRows.map((row) => [row.issueId, row]));
      const [
        blockerAttentionByIssueId,
        productivityReviewByIssueId,
        blockedInboxAttentionByIssueId,
      ] = await Promise.all([
        listIssueBlockerAttentionMap(db, companyId, withRuns),
        listIssueProductivityReviewMap(db, companyId, issueIds),
        includeBlockedInboxAttention
          ? listIssueBlockedInboxAttentionMap(db, companyId, withRuns)
          : Promise.resolve(new Map<string, BlockedInboxAttentionEntry>()),
      ]);

      if (!contextUserId) {
        return withRuns.map((row) => {
          const activity = lastActivityByIssueId.get(row.id);
          const lastActivityAt = latestIssueActivityAt(
            row.updatedAt,
            activity?.latestCommentAt ?? null,
            activity?.latestLogAt ?? null,
          ) ?? row.updatedAt;
          return {
            ...row,
            ...(includeBlockedBy ? { blockedBy: blockedByMap.get(row.id) ?? [] } : {}),
            lastActivityAt,
            ...(blockerAttentionByIssueId.has(row.id) ? { blockerAttention: blockerAttentionByIssueId.get(row.id) } : {}),
            ...(includeBlockedInboxAttention
              ? blockedInboxAttentionResponseFields(blockedInboxAttentionByIssueId.get(row.id), row)
              : {}),
            ...(includeLiveDescendantSummary ? { liveDescendantCount: liveDescendantCountByIssueId.get(row.id) ?? 0 } : {}),
            ...(productivityReviewByIssueId.has(row.id)
              ? { productivityReview: productivityReviewByIssueId.get(row.id) }
              : {}),
          };
        });
      }

      const readByIssueId = new Map(readRows.map((row) => [row.issueId, row.myLastReadAt]));

      return withRuns.map((row) => {
        const activity = lastActivityByIssueId.get(row.id);
        const lastActivityAt = latestIssueActivityAt(
          row.updatedAt,
          activity?.latestCommentAt ?? null,
          activity?.latestLogAt ?? null,
        ) ?? row.updatedAt;
        return {
          ...row,
          ...activeInboxArchiveFields(archiveByIssueId.get(row.id), lastActivityAt),
          ...(includeBlockedBy ? { blockedBy: blockedByMap.get(row.id) ?? [] } : {}),
          lastActivityAt,
          ...(blockerAttentionByIssueId.has(row.id) ? { blockerAttention: blockerAttentionByIssueId.get(row.id) } : {}),
          ...(includeBlockedInboxAttention
            ? blockedInboxAttentionResponseFields(blockedInboxAttentionByIssueId.get(row.id), row)
            : {}),
          ...(includeLiveDescendantSummary ? { liveDescendantCount: liveDescendantCountByIssueId.get(row.id) ?? 0 } : {}),
          ...(productivityReviewByIssueId.has(row.id)
            ? { productivityReview: productivityReviewByIssueId.get(row.id) }
            : {}),
          ...deriveIssueUserContext(row, contextUserId, {
            myLastCommentAt: statsByIssueId.get(row.id)?.myLastCommentAt ?? null,
            myLastReadAt: readByIssueId.get(row.id) ?? null,
            lastExternalCommentAt: statsByIssueId.get(row.id)?.lastExternalCommentAt ?? null,
          }),
        };
      });
    },

    count: async (companyId: string, filters?: IssueFilters) => {
      if (filters?.attention === "blocked") {
        return countBlockedInboxIssues(db, companyId, filters);
      }

      const conditions = [eq(issues.companyId, companyId), visibleIssueCondition()];
      const statuses = parseStatusFilter(filters?.status);
      if (statuses.length === 1) conditions.push(eq(issues.status, statuses[0]!));
      else if (statuses.length > 1) conditions.push(inArray(issues.status, statuses));
      const assigneeAgentFilter = parseIssueAssigneeAgentFilter(filters?.assigneeAgentId);
      assertValidAssigneeAgentFilter(assigneeAgentFilter);
      if (assigneeAgentFilter === null) {
        conditions.push(isNull(issues.assigneeAgentId));
      } else if (assigneeAgentFilter) {
        conditions.push(eq(issues.assigneeAgentId, assigneeAgentFilter));
      }
      if (filters?.assigneeUserId) conditions.push(eq(issues.assigneeUserId, filters.assigneeUserId));
      if (filters?.projectId) conditions.push(eq(issues.projectId, filters.projectId));
      if (filters?.workspaceId) {
        conditions.push(or(
          eq(issues.executionWorkspaceId, filters.workspaceId),
          eq(issues.projectWorkspaceId, filters.workspaceId),
        )!);
      }
      if (filters?.executionWorkspaceId) conditions.push(eq(issues.executionWorkspaceId, filters.executionWorkspaceId));
      if (filters?.parentId) conditions.push(eq(issues.parentId, filters.parentId));
      if (filters?.originKind) conditions.push(eq(issues.originKind, filters.originKind));
      if (filters?.originKindPrefix) conditions.push(like(issues.originKind, `${filters.originKindPrefix}%`));
      if (filters?.originId) conditions.push(eq(issues.originId, filters.originId));
      if (filters?.originFingerprint) conditions.push(eq(issues.originFingerprint, filters.originFingerprint));
      if (filters?.hasPlanDocument !== undefined) {
        conditions.push(hasPlanDocumentCondition(companyId, filters.hasPlanDocument));
      }
      if (!shouldIncludePluginOperationIssues(filters)) conditions.push(nonPluginOperationIssueCondition());
      if (
        (filters?.excludeRoutineExecutions && !filters?.originKind && !filters?.originKindPrefix && !filters?.originId) ||
        shouldExcludeRoutineExecutionIssues(filters)
      ) {
        conditions.push(nonRoutineExecutionIssueCondition());
      }
      const [row] = await db
        .select({ count: sql<number>`count(*)` })
        .from(issues)
        .where(and(...conditions));
      return Number(row?.count ?? 0);
    },

    /**
     * Authoritative per-agent open-assignment census for one company.
     *
     * Why this exists: `GET /companies/:id/issues` clamps `limit` to
     * {@link ISSUE_LIST_MAX_LIMIT} and returns a bare array, and offset paging
     * over a mutating collection duplicates and drops rows. Callers that need
     * exact counts must not derive them from that population.
     *
     * BLO-33741 made the clamp visible — the route now reports it via the
     * `X-Result-Truncated`/`X-Applied-Limit` response headers, so a caller can
     * at least tell "1000 rows is everything" from "1000 rows is a prefix".
     * That is a detection signal, NOT a substitute for this census: knowing a
     * page was truncated still leaves you paging a moving collection.
     *
     * The completeness guarantee is structural, not advisory: the whole census
     * is computed by ONE SQL statement. Postgres evaluates a statement against
     * a single MVCC snapshot, so concurrent inserts, status changes, and
     * re-assignments either land wholly inside the census or wholly outside it.
     * There is no window in which an issue can be counted twice or missed.
     * Keep it one statement — splitting the totals and the per-agent grouping
     * into two round trips reintroduces exactly the tearing this removes.
     *
     * `highestPriorityIssue` is deterministic: priority rank ascending, then
     * `createdAt` ascending, then `id` ascending. A stable tiebreak matters
     * because the agent-health fingerprint hashes this identity.
     */
    openAssignmentCensus: async (
      companyId: string,
      filters?: OpenAssignmentCensusFilters,
    ): Promise<OpenAssignmentCensus> => {
      const requestedStatuses = parseStatusFilter(filters?.status);
      const openStatuses = requestedStatuses.length > 0
        ? requestedStatuses
        : [...OPEN_ISSUE_STATUSES];

      const conditions: SQL[] = [
        eq(issues.companyId, companyId),
        visibleIssueCondition(),
        inArray(issues.status, openStatuses),
      ];
      if (!filters?.includePluginOperations) conditions.push(nonPluginOperationIssueCondition());
      if (!filters?.includeRoutineExecutions) conditions.push(nonRoutineExecutionIssueCondition());
      const lowTrustCondition = lowTrustBoundaryIssueCondition(companyId, filters?.lowTrustBoundary);
      if (lowTrustCondition) conditions.push(lowTrustCondition);

      const priorityRank = sql`CASE ${issues.priority}
        WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;
      // One extra group is fetched so `truncated` reflects reality rather than
      // "we happened to return exactly the cap".
      const groupFetchLimit = OPEN_ASSIGNMENT_CENSUS_MAX_AGENT_GROUPS + 1;

      const result = await db.execute(sql`
        WITH scope AS (
          SELECT
            ${issues.id} AS id,
            ${issues.identifier} AS identifier,
            ${issues.title} AS title,
            ${issues.status} AS status,
            ${issues.priority} AS priority,
            ${issues.assigneeAgentId} AS assignee_agent_id,
            ${issues.assigneeUserId} AS assignee_user_id,
            ${issues.createdAt} AS created_at,
            ${issues.updatedAt} AS updated_at,
            ${priorityRank} AS priority_rank
          FROM ${issues}
          WHERE ${and(...conditions)}
        ),
        agent_scope AS (
          SELECT * FROM scope WHERE assignee_agent_id IS NOT NULL
        ),
        per_agent AS (
          SELECT
            assignee_agent_id,
            -- sum(), not count(): the inner query is already grouped by status,
            -- so count(*) here would return the number of distinct statuses.
            sum(status_count)::int AS open_count,
            jsonb_object_agg(status_key, status_count) AS counts_by_status
          FROM (
            SELECT assignee_agent_id, status AS status_key, count(*)::int AS status_count
            FROM agent_scope
            GROUP BY assignee_agent_id, status
          ) AS by_status
          GROUP BY assignee_agent_id
        ),
        per_agent_priority AS (
          SELECT assignee_agent_id, jsonb_object_agg(priority, priority_count) AS counts_by_priority
          FROM (
            SELECT assignee_agent_id, priority, count(*)::int AS priority_count
            FROM agent_scope
            GROUP BY assignee_agent_id, priority
          ) AS by_priority
          GROUP BY assignee_agent_id
        ),
        top_issue AS (
          SELECT DISTINCT ON (assignee_agent_id)
            assignee_agent_id, id, identifier, title, status, priority, created_at, updated_at
          FROM agent_scope
          ORDER BY assignee_agent_id, priority_rank ASC, created_at ASC, id ASC
        ),
        agent_rows AS (
          SELECT
            p.assignee_agent_id,
            p.open_count,
            t.priority AS highest_priority,
            jsonb_build_object(
              'id', t.id,
              'identifier', t.identifier,
              'title', t.title,
              'status', t.status,
              'priority', t.priority,
              'createdAt', to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              'updatedAt', to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ) AS highest_priority_issue,
            p.counts_by_status,
            COALESCE(pp.counts_by_priority, '{}'::jsonb) AS counts_by_priority
          FROM per_agent p
          JOIN top_issue t ON t.assignee_agent_id = p.assignee_agent_id
          LEFT JOIN per_agent_priority pp ON pp.assignee_agent_id = p.assignee_agent_id
          ORDER BY p.open_count DESC, p.assignee_agent_id ASC
          LIMIT ${groupFetchLimit}
        )
        SELECT jsonb_build_object(
          'censusAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'agentGroupCount', (SELECT count(*)::int FROM per_agent),
          'totals', jsonb_build_object(
            'open', (SELECT count(*)::int FROM scope),
            'openAssignedToAgents', (SELECT count(*)::int FROM agent_scope),
            'openAssignedToUsers', (
              SELECT count(*)::int FROM scope
              WHERE assignee_agent_id IS NULL AND assignee_user_id IS NOT NULL
            ),
            'openUnassigned', (
              SELECT count(*)::int FROM scope
              WHERE assignee_agent_id IS NULL AND assignee_user_id IS NULL
            ),
            'agentsWithOpenWork', (SELECT count(*)::int FROM per_agent)
          ),
          'agents', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
              'assigneeAgentId', assignee_agent_id,
              'openCount', open_count,
              'highestPriority', highest_priority,
              'highestPriorityIssue', highest_priority_issue,
              'countsByStatus', counts_by_status,
              'countsByPriority', counts_by_priority
            )) FROM agent_rows
          ), '[]'::jsonb)
        ) AS census
      `);

      const resultRows = (result as unknown as { rows?: Array<{ census?: unknown }> }).rows
        ?? (result as unknown as Array<{ census?: unknown }>);
      const payload = (Array.isArray(resultRows) ? resultRows[0]?.census : undefined) as
        | (Omit<OpenAssignmentCensus, "companyId" | "openStatuses" | "complete" | "truncated">
          & { totals?: Partial<OpenAssignmentCensus["totals"]> })
        | undefined;

      const agents = (payload?.agents ?? []) as OpenAssignmentCensusAgentRow[];
      const truncated = agents.length > OPEN_ASSIGNMENT_CENSUS_MAX_AGENT_GROUPS;

      return {
        companyId,
        censusAt: payload?.censusAt ?? new Date().toISOString(),
        openStatuses,
        complete: !truncated,
        truncated,
        agentGroupCount: Number(payload?.agentGroupCount ?? 0),
        totals: {
          open: Number(payload?.totals?.open ?? 0),
          openAssignedToAgents: Number(payload?.totals?.openAssignedToAgents ?? 0),
          openAssignedToUsers: Number(payload?.totals?.openAssignedToUsers ?? 0),
          openUnassigned: Number(payload?.totals?.openUnassigned ?? 0),
          agentsWithOpenWork: Number(payload?.totals?.agentsWithOpenWork ?? 0),
        },
        agents: truncated ? agents.slice(0, OPEN_ASSIGNMENT_CENSUS_MAX_AGENT_GROUPS) : agents,
      };
    },

    countUnreadTouchedByUser: async (
      companyId: string,
      userId: string,
      status?: string | readonly string[],
    ) => {
      const conditions = [
        eq(issues.companyId, companyId),
        visibleIssueCondition(),
        nonPluginOperationIssueCondition(),
        unreadForUserCondition(companyId, userId),
      ];
      const statuses = parseStatusFilter(status);
      if (statuses.length === 1) {
        conditions.push(eq(issues.status, statuses[0]));
      } else if (statuses.length > 1) {
        conditions.push(inArray(issues.status, statuses));
      }
      const [row] = await db
        .select({ count: sql<number>`count(*)` })
        .from(issues)
        .where(and(...conditions));
      return Number(row?.count ?? 0);
    },

    markRead: async (companyId: string, issueId: string, userId: string, readAt: Date = new Date()) => {
      const now = new Date();
      const [row] = await db
        .insert(issueReadStates)
        .values({
          companyId,
          issueId,
          userId,
          lastReadAt: readAt,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [issueReadStates.companyId, issueReadStates.issueId, issueReadStates.userId],
          set: {
            lastReadAt: readAt,
            updatedAt: now,
          },
        })
        .returning();
      return row;
    },

    markUnread: async (companyId: string, issueId: string, userId: string) => {
      const deleted = await db
        .delete(issueReadStates)
        .where(
          and(
            eq(issueReadStates.companyId, companyId),
            eq(issueReadStates.issueId, issueId),
            eq(issueReadStates.userId, userId),
          ),
        )
        .returning();
      return deleted.length > 0;
    },

    archiveInbox: async (
      companyId: string,
      issueId: string,
      userId: string,
      archivedAt: Date = new Date(),
      attribution?: {
        archivedByActorType: "user" | "agent";
        archivedByAgentId?: string | null;
        archivedByRunId?: string | null;
      },
    ) => {
      const now = new Date();
      const [row] = await db
        .insert(issueInboxArchives)
        .values({
          companyId,
          issueId,
          userId,
          archivedByActorType: attribution?.archivedByActorType ?? "user",
          archivedByAgentId: attribution?.archivedByAgentId ?? null,
          archivedByRunId: attribution?.archivedByRunId ?? null,
          archivedAt,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [issueInboxArchives.companyId, issueInboxArchives.issueId, issueInboxArchives.userId],
          set: {
            archivedAt,
            archivedByActorType: attribution?.archivedByActorType ?? "user",
            archivedByAgentId: attribution?.archivedByAgentId ?? null,
            archivedByRunId: attribution?.archivedByRunId ?? null,
            updatedAt: now,
          },
        })
        .returning();
      return row;
    },

    unarchiveInbox: async (companyId: string, issueId: string, userId: string) => {
      const [row] = await db
        .delete(issueInboxArchives)
        .where(
          and(
            eq(issueInboxArchives.companyId, companyId),
            eq(issueInboxArchives.issueId, issueId),
            eq(issueInboxArchives.userId, userId),
          ),
        )
        .returning();
      return row ?? null;
    },

    getActiveInboxArchiveFields: async (
      issue: Pick<IssueRow, "id" | "companyId" | "updatedAt">,
      userId: string,
    ) => {
      const [[activity], [archive]] = await Promise.all([
        lastActivityStatsForIssues(db, issue.companyId, [issue.id]),
        inboxArchiveRowsForIssues(db, issue.companyId, userId, [issue.id]),
      ]);
      const lastActivityAt = latestIssueActivityAt(
        issue.updatedAt,
        activity?.latestCommentAt ?? null,
        activity?.latestLogAt ?? null,
      ) ?? issue.updatedAt;
      return activeInboxArchiveFields(archive, lastActivityAt);
    },

    getById: async (raw: string) => {
      const id = raw.trim();
      const identifier = normalizeIssueReferenceIdentifier(id);
      if (identifier) {
        return getIssueByIdentifier(identifier);
      }
      if (!isUuidLike(id)) {
        return null;
      }
      return getIssueByUuid(id);
    },

    getByIdentifier: async (identifier: string) => {
      return getIssueByIdentifier(identifier);
    },

    /**
     * The non-terminal run named by this issue's `executionRunId`, or null.
     *
     * BLO-19001: single-issue counterpart to the `activeRun` the list paths
     * attach via `withActiveRuns`. `getById` deliberately stays lean, so the
     * issue-detail route composes this in alongside its other enrichments.
     *
     * Null covers "no run recorded", "the recorded run belongs to another
     * company", and "the recorded run has already
     * terminalized" — `activeRunMapForIssues` only returns rows whose status is
     * non-terminal. That is the distinction a caller needs: a stale
     * `executionRunId` left behind by a finished run reads as not-held, while a
     * live sibling run reads as present. A queued or `scheduled_retry` run is
     * present but does not yet hold a worktree; callers should use
     * `isRunHoldingIssue` for that stricter cede decision.
     *
     * ## Do NOT use this to decide "has another run claimed this issue?"
     *
     * BLO-19749. This reads ONE of the two lock columns. `checkout()` blocks on
     * `checkoutRunId` OR `executionRunId`, so an issue whose `executionRunId` is
     * null while a live run still holds `checkoutRunId` reads `activeRun: null`
     * here and 409s `Issue checkout conflict` there. Both columns are already on
     * the issue payload; the authoritative "is it claimed" test is whether
     * EITHER names a run whose status is non-terminal
     * (`runStatusHoldsIssueExecutionLock` in `issue-execution-lock.ts`).
     *
     * A `scheduled_retry` holder used to fall through this same hole for the
     * *other* reason — it is non-terminal, so it holds the lock and 409s, but the
     * old `["queued","running"]` filter dropped it, making `activeRun` blind to
     * the entire retry ladder. That half is fixed; the two-column gap above is
     * intrinsic to reading a single column and is why the cede-check must not be
     * written against this field.
     */
    getActiveRun: async (
      issue: Pick<IssueRow, "companyId" | "executionRunId">,
    ): Promise<IssueActiveRunRow | null> => {
      if (!issue.executionRunId) return null;
      const map = await activeRunMapForIssues(db, [issue]);
      return map.get(activeRunMapKey(issue.companyId, issue.executionRunId)) ?? null;
    },

    /**
     * Find a paperclip issue by its Linear-side issue id via the
     * `linear_issue_links` table. Used by the Linear plugin's webhook
     * create handler to detect mirrors written by the host's allocator
     * path (`originKind != 'plugin:paperclip-plugin-linear'` parents
     * with linker rows). Without this lookup, the plugin's own dedup
     * (originKind+originId, plugin_state IssueLink) misses host-allocator
     * mirrors and creates duplicates — closing the post-cutover loop.
     *
     * Scoped to (companyId, linearIssueId) — matches the allocator-write
     * path's row shape. Returns null when no link exists.
     */
    getByLinearIssueId: async (companyId: string, linearIssueId: string) => {
      const link = await db
        .select({ paperclipIssueId: linearIssueLinks.paperclipIssueId })
        .from(linearIssueLinks)
        .where(
          and(
            eq(linearIssueLinks.companyId, companyId),
            eq(linearIssueLinks.linearIssueId, linearIssueId),
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (!link) return null;
      const issue = await getIssueByUuid(link.paperclipIssueId);
      if (!issue) {
        // Skew: link row points to a paperclip_issue_id that no longer
        // resolves. The FK is ON DELETE CASCADE so this should be
        // unreachable under normal operation; surface as console.error
        // so a pg_dump-restore mishap or out-of-band hard-delete is
        // caught instead of silently masquerading as "no link" — which
        // would make the caller (Linear plugin webhook handler) fall
        // through to mint path and re-open the loop.
        console.error(
          `[issues.getByLinearIssueId] linear_issue_links row for ` +
            `companyId=${companyId} linearIssueId=${linearIssueId} ` +
            `points to missing issues.id=${link.paperclipIssueId}; ` +
            `returning null but this is a data-integrity skew that ` +
            `should not be reachable through normal operations.`,
        );
      }
      return issue;
    },

    linkLinearIssue: async (
      companyId: string,
      input: {
        issueId: string;
        linearIssueId: string;
        linearIdentifier: string;
        replaceExisting?: boolean;
      },
    ) => {
      const issue = await getIssueByUuid(input.issueId);
      if (!issue || issue.companyId !== companyId) {
        throw notFound("Issue not found");
      }

      const matchingRows = await db
        .select({
          id: linearIssueLinks.id,
          companyId: linearIssueLinks.companyId,
          paperclipIssueId: linearIssueLinks.paperclipIssueId,
          linearIssueId: linearIssueLinks.linearIssueId,
          linearIdentifier: linearIssueLinks.linearIdentifier,
        })
        .from(linearIssueLinks)
        .where(
          or(
            eq(linearIssueLinks.paperclipIssueId, input.issueId),
            and(
              eq(linearIssueLinks.companyId, companyId),
              eq(linearIssueLinks.linearIssueId, input.linearIssueId),
            ),
            and(
              eq(linearIssueLinks.companyId, companyId),
              eq(linearIssueLinks.linearIdentifier, input.linearIdentifier),
            ),
          ),
        );

      const sameBinding = matchingRows.find((row) =>
        row.companyId === companyId
        && row.paperclipIssueId === input.issueId
        && row.linearIssueId === input.linearIssueId
      );
      const conflicts = matchingRows.filter((row) =>
        row.id !== sameBinding?.id
        && (
          row.companyId !== companyId
          || row.paperclipIssueId !== input.issueId
          || row.linearIssueId !== input.linearIssueId
          || row.linearIdentifier !== input.linearIdentifier
        )
      );
      if (conflicts.length > 0) {
        const replaceablePaperclipRow = input.replaceExisting
          ? matchingRows.find((row) =>
            row.companyId === companyId
            && row.paperclipIssueId === input.issueId
          )
          : null;
        const hasOnlySamePaperclipConflicts = conflicts.every((row) =>
          row.companyId === companyId
          && row.paperclipIssueId === input.issueId
        );
        if (replaceablePaperclipRow && hasOnlySamePaperclipConflicts) {
          await db
            .update(linearIssueLinks)
            .set({
              linearIssueId: input.linearIssueId,
              linearIdentifier: input.linearIdentifier,
              updatedAt: new Date(),
            })
            .where(eq(linearIssueLinks.id, replaceablePaperclipRow.id));
          return;
        }

        throw conflict("Linear issue link conflict", {
          issueId: input.issueId,
          linearIssueId: input.linearIssueId,
          linearIdentifier: input.linearIdentifier,
          conflicts,
        });
      }

      const existing = sameBinding ?? matchingRows[0];
      if (existing) {
        await db
          .update(linearIssueLinks)
          .set({
            linearIdentifier: input.linearIdentifier,
            updatedAt: new Date(),
          })
          .where(eq(linearIssueLinks.id, existing.id));
        return;
      }

      try {
        await db.insert(linearIssueLinks).values({
          companyId,
          paperclipIssueId: input.issueId,
          linearIssueId: input.linearIssueId,
          linearIdentifier: input.linearIdentifier,
        });
      } catch (err) {
        const maybe = err as { code?: string; constraint?: string; constraint_name?: string };
        if (maybe.code === "23505") {
          throw conflict("Linear issue link conflict", {
            issueId: input.issueId,
            linearIssueId: input.linearIssueId,
            linearIdentifier: input.linearIdentifier,
            constraint: maybe.constraint ?? maybe.constraint_name,
          });
        }
        throw err;
      }
    },

    getCurrentScheduledRetry: async (issueId: string) => {
      const issue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");
      return getCurrentScheduledRetryForIssue(issue.id, issue.companyId);
    },

    getRelationSummaries: async (issueId: string) => {
      const issue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");
      const relations = await getIssueRelationSummaryMap(issue.companyId, [issueId], db);
      return relations.get(issueId) ?? { blockedBy: [], blocks: [] };
    },

    getBlockerDiagnostics: async (
      issueId: string,
      maxBlockers = ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS,
    ) => {
      const issue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");

      const cappedMax = Math.max(0, Math.min(maxBlockers, ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS));
      const blockerRows = await db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          projectId: issues.projectId,
          parentId: issues.parentId,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          priority: issues.priority,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.issueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, issue.companyId),
            eq(issueRelations.type, "blocks"),
            eq(issueRelations.relatedIssueId, issue.id),
            eq(issues.companyId, issue.companyId),
          ),
        )
        .orderBy(asc(issues.title), asc(issues.id))
        .limit(cappedMax + 1);

      const readiness = await listIssueDependencyReadinessMap(db, issue.companyId, [issue.id]);

      return {
        blockers: blockerRows.slice(0, cappedMax) as IssueBlockerDiagnosticsIssueRow[],
        readiness: readiness.get(issue.id) ?? createIssueDependencyReadiness(issue.id),
        truncated: blockerRows.length > cappedMax,
      };
    },

    getWakeDiagnostics: async (
      issueId: string,
      opts?: {
        maxWakeRequests?: number;
        maxActivityRecords?: number;
        lookbackDays?: number;
      },
    ) => {
      const issue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");

      const maxWakeRequests = Math.max(
        0,
        Math.min(
          opts?.maxWakeRequests ?? ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS,
          ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS,
        ),
      );
      const maxActivityRecords = Math.max(
        0,
        Math.min(
          opts?.maxActivityRecords ?? ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS,
          ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS,
        ),
      );
      const lookbackDays = Math.max(
        1,
        Math.min(
          opts?.lookbackDays ?? ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS,
          ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS,
        ),
      );
      const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);

      // PEN-6085: each read gets its own transaction, its own budget, and
      // its own degradation. They run CONCURRENTLY -- they are independent, and
      // as sequential `await`s the route's worst case was the SUM of two 30 s
      // statement budgets, which is what put ~9% of requests in the 30-60 s
      // bucket and returned `503` to the caller after a minute. Two
      // transactions burn the same connection-seconds as one did sequentially;
      // only the wall time halves.
      //
      // PEN-6104: the wake section's builder is captured out of its callback so
      // the probe below can re-plan the EXACT statement that ran, parameters
      // and all, rather than a reconstruction of it. It is bound to that
      // section's transaction, but `getSQL()` renders identically either way
      // and the probe executes on its own transaction, so nothing is retained
      // past the section that owns it.
      let wakeQuery: ExplainableQuery | null = null;
      // PEN-6104: wall time of the wake section AS THE HANDLER PAYS IT.
      //
      // ⚠️ This is measured around `readBoundedWakeDiagnosticsSection`, NOT
      // around the inner `await`, and that is deliberate: it keeps pool
      // acquisition, `BEGIN`, `SET LOCAL statement_timeout` and `COMMIT` INSIDE
      // the number. Those terms are the whole point -- `wakeStatementMs` minus
      // the plan's own `Execution Time` is approximately pool wait + setup
      // round trips + planning, and a large remainder is the evidence for
      // reading (b) (the floor is contention, not the scan) rather than (a).
      // Timed around the inner `await` instead, the remainder would collapse
      // and the instrument would answer (a) by construction.
      //
      // ⚠️ Since PEN-6085 the two sections race each other for a connection, so
      // this sample is pessimistic by whatever the activity read takes from the
      // same pool. That is a property of the endpoint as shipped, not an
      // artifact of the probe.
      let wakeStatementMs = 0;
      const wakeSectionStartedAt = Date.now();
      const [wakeOutcome, activityOutcome] = await Promise.all([
        readBoundedWakeDiagnosticsSection(db, "wakeRequests", issue.id, (tx) => {
          const query = tx
            .select({
              agentId: agentWakeupRequests.agentId,
              source: agentWakeupRequests.source,
              reason: agentWakeupRequests.reason,
              status: agentWakeupRequests.status,
              coalescedCount: agentWakeupRequests.coalescedCount,
              runId: agentWakeupRequests.runId,
              requestedAt: agentWakeupRequests.requestedAt,
              claimedAt: agentWakeupRequests.claimedAt,
              finishedAt: agentWakeupRequests.finishedAt,
              error: agentWakeupRequests.error,
            })
            .from(agentWakeupRequests)
            .where(
              and(
                eq(agentWakeupRequests.companyId, issue.companyId),
                gte(agentWakeupRequests.requestedAt, since),
                wakeRequestTargetsIssue(issue.id),
              ),
            )
            .orderBy(desc(agentWakeupRequests.requestedAt), desc(agentWakeupRequests.createdAt))
            .limit(maxWakeRequests + 1);
          wakeQuery = query;
          return query;
        }).finally(() => {
          wakeStatementMs = Date.now() - wakeSectionStartedAt;
        }),
        readBoundedWakeDiagnosticsSection(db, "activityRecords", issue.id, (tx) =>
          tx
            .select({
              action: activityLog.action,
              entityType: activityLog.entityType,
              entityId: activityLog.entityId,
              agentId: activityLog.agentId,
              runId: activityLog.runId,
              details: activityLog.details,
              createdAt: activityLog.createdAt,
            })
            .from(activityLog)
            .where(
              and(
                eq(activityLog.companyId, issue.companyId),
                gte(activityLog.createdAt, since),
                inArray(activityLog.action, [...ISSUE_WAKE_DIAGNOSTICS_ACTIVITY_ACTIONS]),
                wakeDiagnosticActivityTargetsIssue(issue.id),
              ),
            )
            .orderBy(desc(activityLog.createdAt))
            .limit(maxActivityRecords + 1),
        ),
      ]);

      const wakeRows = wakeOutcome.rows;
      const activityRows = activityOutcome.rows;

      // PEN-6104 done-when 1: default-off, and reaching it requires an operator
      // to have named this exact issue in
      // `PAPERCLIP_EXPLAIN_ANALYZE_WAKE_DIAGNOSTICS_ISSUE_IDS`, so it cannot
      // fire on arbitrary tenant traffic. Deliberately NOT awaited -- the
      // response is already complete -- and it never rejects (it swallows
      // everything).
      //
      // ⛔ `!wakeOutcome.degraded` is what keeps PEN-5223's "never ANALYZE a
      // timed-out statement" rule true here. Before PEN-6085 a timed-out read
      // THREW and the success-path placement gave that for free; now it is
      // caught and returned as `degraded` with an empty `rows`, so an unguarded
      // probe would re-run a statement that had just burned its full budget --
      // the exact case the prohibition names. The guard restores the property
      // by construction rather than by convention.
      if (wakeQuery && !wakeOutcome.degraded) {
        void captureWakeDiagnosticsAnalyzeProbe({
          db,
          query: wakeQuery,
          companyId: issue.companyId,
          issueId: issue.id,
          rowsReturned: wakeRows.length,
          statementMs: wakeStatementMs,
        });
      }

      return {
        wakeRequests: wakeRows.slice(0, maxWakeRequests) as IssueWakeDiagnosticsWakeRequestRow[],
        activityRecords: activityRows.slice(0, maxActivityRecords) as IssueWakeDiagnosticsActivityRow[],
        truncatedWakeRequests: wakeRows.length > maxWakeRequests,
        truncatedActivityRecords: activityRows.length > maxActivityRecords,
        degradedWakeRequests: wakeOutcome.degraded,
        degradedActivityRecords: activityOutcome.degraded,
        caps: {
          maxWakeRequests: ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS,
          maxActivityRecords: ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS,
          lookbackDays: ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS,
          statementTimeoutMs: ISSUE_WAKE_DIAGNOSTICS_STATEMENT_TIMEOUT_MS,
        },
      };
    },

    getSubtreeDiagnostics: async (
      issueId: string,
      opts?: {
        maxDepth?: number;
        maxNodes?: number;
        maxBlockersPerNode?: number;
        maxWakeRequestsPerNode?: number;
        maxActivityRecordsPerNode?: number;
        lookbackDays?: number;
      },
    ) => {
      const issue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");

      const maxDepth = Math.max(
        0,
        Math.min(opts?.maxDepth ?? ISSUE_SUBTREE_DIAGNOSTICS_MAX_DEPTH, ISSUE_SUBTREE_DIAGNOSTICS_MAX_DEPTH),
      );
      const maxNodes = Math.max(
        1,
        Math.min(opts?.maxNodes ?? ISSUE_SUBTREE_DIAGNOSTICS_MAX_NODES, ISSUE_SUBTREE_DIAGNOSTICS_MAX_NODES),
      );
      const maxBlockersPerNode = Math.max(
        0,
        Math.min(
          opts?.maxBlockersPerNode ?? ISSUE_SUBTREE_DIAGNOSTICS_MAX_BLOCKERS_PER_NODE,
          ISSUE_SUBTREE_DIAGNOSTICS_MAX_BLOCKERS_PER_NODE,
        ),
      );
      const maxWakeRequestsPerNode = Math.max(
        0,
        Math.min(
          opts?.maxWakeRequestsPerNode ?? ISSUE_SUBTREE_DIAGNOSTICS_MAX_WAKE_REQUESTS_PER_NODE,
          ISSUE_SUBTREE_DIAGNOSTICS_MAX_WAKE_REQUESTS_PER_NODE,
        ),
      );
      const maxActivityRecordsPerNode = Math.max(
        0,
        Math.min(
          opts?.maxActivityRecordsPerNode ?? ISSUE_SUBTREE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS_PER_NODE,
          ISSUE_SUBTREE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS_PER_NODE,
        ),
      );
      const lookbackDays = Math.max(
        1,
        Math.min(opts?.lookbackDays ?? ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS, ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS),
      );
      const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);
      const sinceIso = since.toISOString();

      const rawSubtreeRows = await db.execute(sql<IssueSubtreeDiagnosticsIssueRow>`
        WITH RECURSIVE issue_tree AS (
          SELECT
            id,
            company_id,
            project_id,
            parent_id,
            identifier,
            title,
            status,
            priority,
            assignee_agent_id,
            assignee_user_id,
            created_at,
            updated_at,
            0 AS depth,
            ARRAY[id] AS path
          FROM issues
          WHERE company_id = ${issue.companyId}
            AND id = ${issue.id}
            AND hidden_at IS NULL
            AND harness_kind IS NULL
          UNION ALL
          SELECT
            child.id,
            child.company_id,
            child.project_id,
            child.parent_id,
            child.identifier,
            child.title,
            child.status,
            child.priority,
            child.assignee_agent_id,
            child.assignee_user_id,
            child.created_at,
            child.updated_at,
            issue_tree.depth + 1,
            issue_tree.path || child.id
          FROM issues child
          JOIN issue_tree ON child.parent_id = issue_tree.id
          WHERE child.company_id = ${issue.companyId}
            AND child.hidden_at IS NULL
            AND child.harness_kind IS NULL
            AND issue_tree.depth < ${maxDepth + 1}
            AND NOT child.id = ANY(issue_tree.path)
        )
        SELECT
          id,
          company_id AS "companyId",
          project_id AS "projectId",
          parent_id AS "parentId",
          identifier,
          title,
          status,
          priority,
          assignee_agent_id AS "assigneeAgentId",
          assignee_user_id AS "assigneeUserId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          depth::int AS depth
        FROM issue_tree
        ORDER BY depth ASC, created_at ASC, id ASC
        LIMIT ${maxNodes + 1}
      `);
      const subtreeRows = Array.from(rawSubtreeRows)
        .map((row) => ({ ...row, depth: Number(row.depth) }));
      const rowsWithinDepth = subtreeRows.filter((row) => row.depth <= maxDepth);
      const nodes = rowsWithinDepth.slice(0, maxNodes) as IssueSubtreeDiagnosticsIssueRow[];
      const truncatedNodes = rowsWithinDepth.length > maxNodes;
      const truncatedDepth = truncatedNodes || subtreeRows.some((row) => row.depth > maxDepth);
      const nodeIds = nodes.map((node) => node.id);

      const readiness = nodeIds.length > 0
        ? await listIssueDependencyReadinessMap(db, issue.companyId, nodeIds)
        : new Map<string, IssueDependencyReadiness>();
      const blockersByIssueId = new Map<string, IssueSubtreeDiagnosticsBlockerRow[]>();
      const wakeRequestsByIssueId = new Map<string, IssueSubtreeDiagnosticsWakeRequestRow[]>();
      const activityRecordsByIssueId = new Map<string, IssueSubtreeDiagnosticsActivityRow[]>();
      const truncatedBlockerIssueIds = new Set<string>();
      const truncatedWakeIssueIds = new Set<string>();
      const truncatedActivityIssueIds = new Set<string>();

      if (nodeIds.length > 0) {
        const nodeIdValues = sql.join(nodeIds.map((id) => sql`${id}`), sql`, `);
        const rawBlockerRows = Array.from(await db.execute(sql`
          WITH blocker_rows AS (
            SELECT
              blocker.id,
              blocker.company_id AS "companyId",
              blocker.project_id AS "projectId",
              blocker.parent_id AS "parentId",
              blocker.identifier,
              blocker.title,
              blocker.status,
              blocker.priority,
              blocker.assignee_agent_id AS "assigneeAgentId",
              blocker.assignee_user_id AS "assigneeUserId",
              relation.related_issue_id AS "blockedIssueId",
              relation.created_at AS "relationCreatedAt",
              row_number() OVER (
                PARTITION BY relation.related_issue_id
                ORDER BY blocker.title ASC, blocker.id ASC
              )::int AS "rowNumber"
            FROM issue_relations relation
            INNER JOIN issues blocker ON blocker.id = relation.issue_id
            WHERE relation.company_id = ${issue.companyId}
              AND relation.type = 'blocks'
              AND blocker.company_id = ${issue.companyId}
              AND blocker.hidden_at IS NULL
              AND blocker.harness_kind IS NULL
              AND relation.related_issue_id::text IN (${nodeIdValues})
          )
          SELECT *
          FROM blocker_rows
          WHERE "rowNumber" <= ${maxBlockersPerNode + 1}
          ORDER BY "blockedIssueId" ASC, "rowNumber" ASC
        `)) as IssueSubtreeDiagnosticsBlockerResultRow[];
        for (const row of rawBlockerRows) {
          const normalized = { ...row, rowNumber: Number(row.rowNumber) };
          if (normalized.rowNumber > maxBlockersPerNode) {
            truncatedBlockerIssueIds.add(normalized.blockedIssueId);
            continue;
          }
          const rows = blockersByIssueId.get(normalized.blockedIssueId) ?? [];
          rows.push(normalized);
          blockersByIssueId.set(normalized.blockedIssueId, rows);
        }

        // PEN-6104: ATTRIBUTION, not membership -- the subtree view groups each
        // wake under one node, so `coalesce` is the right expression here. See
        // the longer note on the blocked-inbox read above for why this must not
        // be swapped for `wakeRequestTargetsIssue`'s four-arm disjunction, or
        // persisted as a generated column to serve it.
        const wakeTargetIssueIdSql = sql<string>`
          coalesce(
            wake.payload ->> 'issueId',
            wake.payload ->> 'taskId',
            wake.payload -> '_paperclipWakeContext' ->> 'issueId',
            wake.payload -> '_paperclipWakeContext' ->> 'taskId'
          )
        `;
        const rawWakeRows = Array.from(await db.execute(sql`
          WITH wake_rows AS (
            SELECT
              ${wakeTargetIssueIdSql} AS "issueId",
              wake.agent_id AS "agentId",
              wake.source,
              wake.reason,
              wake.status,
              wake.coalesced_count AS "coalescedCount",
              wake.run_id AS "runId",
              wake.requested_at AS "requestedAt",
              wake.claimed_at AS "claimedAt",
              wake.finished_at AS "finishedAt",
              wake.error,
              row_number() OVER (
                PARTITION BY ${wakeTargetIssueIdSql}
                ORDER BY wake.requested_at DESC, wake.created_at DESC
              )::int AS "rowNumber"
            FROM agent_wakeup_requests wake
            WHERE wake.company_id = ${issue.companyId}
              AND wake.requested_at >= ${sinceIso}::timestamptz
              AND ${wakeTargetIssueIdSql} IN (${nodeIdValues})
          )
          SELECT *
          FROM wake_rows
          WHERE "rowNumber" <= ${maxWakeRequestsPerNode + 1}
          ORDER BY "issueId" ASC, "requestedAt" DESC
        `)) as IssueSubtreeDiagnosticsWakeRequestResultRow[];
        for (const row of rawWakeRows) {
          const normalized = { ...row, rowNumber: Number(row.rowNumber) };
          if (normalized.rowNumber > maxWakeRequestsPerNode) {
            truncatedWakeIssueIds.add(normalized.issueId);
            continue;
          }
          const rows = wakeRequestsByIssueId.get(normalized.issueId) ?? [];
          rows.push(normalized);
          wakeRequestsByIssueId.set(normalized.issueId, rows);
        }

        const activityTargetIssueIdSql = sql<string>`
          coalesce(
            CASE WHEN activity.entity_type = 'issue' THEN activity.entity_id ELSE NULL END,
            activity.details ->> 'issueId',
            activity.details ->> 'rootIssueId'
          )
        `;
        const activityActionValues = sql.join(
          ISSUE_WAKE_DIAGNOSTICS_ACTIVITY_ACTIONS.map((action) => sql`${action}`),
          sql`, `,
        );
        const rawActivityRows = Array.from(await db.execute(sql`
          WITH activity_rows AS (
            SELECT
              ${activityTargetIssueIdSql} AS "issueId",
              activity.action,
              activity.entity_type AS "entityType",
              activity.entity_id AS "entityId",
              activity.agent_id AS "agentId",
              activity.run_id AS "runId",
              activity.details,
              activity.created_at AS "createdAt",
              row_number() OVER (
                PARTITION BY ${activityTargetIssueIdSql}
                ORDER BY activity.created_at DESC, activity.id DESC
              )::int AS "rowNumber"
            FROM activity_log activity
            WHERE activity.company_id = ${issue.companyId}
              AND activity.created_at >= ${sinceIso}::timestamptz
              AND activity.action IN (${activityActionValues})
              AND ${activityTargetIssueIdSql} IN (${nodeIdValues})
          )
          SELECT *
          FROM activity_rows
          WHERE "rowNumber" <= ${maxActivityRecordsPerNode + 1}
          ORDER BY "issueId" ASC, "createdAt" DESC
        `)) as IssueSubtreeDiagnosticsActivityResultRow[];
        for (const row of rawActivityRows) {
          const normalized = { ...row, rowNumber: Number(row.rowNumber) };
          if (normalized.rowNumber > maxActivityRecordsPerNode) {
            truncatedActivityIssueIds.add(normalized.issueId);
            continue;
          }
          const rows = activityRecordsByIssueId.get(normalized.issueId) ?? [];
          rows.push(normalized);
          activityRecordsByIssueId.set(normalized.issueId, rows);
        }
      }

      return {
        nodes,
        blockersByIssueId,
        readinessByIssueId: readiness,
        wakeRequestsByIssueId,
        activityRecordsByIssueId,
        truncatedNodes,
        truncatedDepth,
        truncatedBlockerIssueIds,
        truncatedWakeIssueIds,
        truncatedActivityIssueIds,
        caps: {
          maxDepth,
          maxNodes,
          maxBlockersPerNode,
          maxWakeRequestsPerNode,
          maxActivityRecordsPerNode,
          lookbackDays,
        },
      };
    },

    getDependencyReadiness: async (issueId: string, dbOrTx: any = db) => {
      const issue = await dbOrTx
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows: Array<{ id: string; companyId: string }>) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");
      const readiness = await listIssueDependencyReadinessMap(dbOrTx, issue.companyId, [issueId]);
      return readiness.get(issueId) ?? createIssueDependencyReadiness(issueId);
    },

    listDependencyReadiness: async (companyId: string, issueIds: string[], dbOrTx: any = db) => {
      return listIssueDependencyReadinessMap(dbOrTx, companyId, issueIds);
    },

    listBlockerAttention: async (
      companyId: string,
      issueRows: IssueBlockerAttentionInputNode[],
      dbOrTx: any = db,
    ) => {
      return listIssueBlockerAttentionMap(dbOrTx, companyId, issueRows);
    },

    listProductivityReviews: async (
      companyId: string,
      sourceIssueIds: string[],
      dbOrTx: any = db,
    ) => {
      return listIssueProductivityReviewMap(dbOrTx, companyId, sourceIssueIds);
    },

    listWakeableBlockedDependents: async (blockerIssueId: string) => {
      const blockerIssue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, blockerIssueId))
        .then((rows) => rows[0] ?? null);
      if (!blockerIssue) return [];

      const candidates = await db
        .select({
          id: issues.id,
          assigneeAgentId: issues.assigneeAgentId,
          status: issues.status,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, blockerIssue.companyId),
            eq(issueRelations.type, "blocks"),
            eq(issueRelations.issueId, blockerIssueId),
          ),
        );
      if (candidates.length === 0) return [];

      const wakeableCandidates = candidates.filter(
        (candidate) =>
          candidate.assigneeAgentId && !["backlog", "done", "cancelled"].includes(candidate.status),
      );
      if (wakeableCandidates.length === 0) return [];

      // Defer to the unified readiness check so that a dependent only fires when
      // (a) every blocker is done AND (b) every done blocker's workspace has
      // recorded a successful workspace_finalize. The finalize hook also calls
      // this function on completion, so a wake initially gated by an in-flight
      // sync-back will re-fire once the restore lands locally.
      const readinessMap = await listIssueDependencyReadinessMap(
        db,
        blockerIssue.companyId,
        wakeableCandidates.map((candidate) => candidate.id),
      );

      const withReadiness = wakeableCandidates
        .map((candidate) => {
          const readiness = readinessMap.get(candidate.id) ?? createIssueDependencyReadiness(candidate.id);
          return { candidate, readiness };
        })
        .filter(({ candidate, readiness }) => {
          if (readiness.isDependencyReady && readiness.blockerIssueIds.length > 0) return true;
          // BLO-13250: a dependent excluded here because a blocker is done but
          // its execution workspace hasn't recorded workspace_finalize yet
          // used to vanish from the candidate set with zero audit trail — the
          // fast-path sent/skipped/failed counters never saw it, so a stuck
          // dependent was indistinguishable from "nothing happened yet".
          // Log + count it explicitly; the finalize hook re-runs this same
          // query on completion, so this fires again (as ready, or gated on a
          // different blocker) rather than being a one-shot drop.
          //
          // Only fire when the finalize barrier is the *sole* reason the
          // dependent isn't ready — `unresolvedBlockerIssueIds` also contains
          // blockers that aren't `done` at all (see
          // `listIssueDependencyReadinessMap`), so a mismatched length means
          // some other, wholly-unresolved blocker is the real reason this
          // dependent is stuck. Attributing that case to the finalize gate
          // would mislead an operator chasing the wrong barrier.
          if (
            readiness.pendingFinalizeBlockerIssueIds.length > 0 &&
            readiness.pendingFinalizeBlockerIssueIds.length === readiness.unresolvedBlockerIssueIds.length
          ) {
            incrementBlockerResolvedWakeMetric("fast_path_finalize_gated");
            logger.info(
              {
                issueId: blockerIssueId,
                dependentIssueId: candidate.id,
                agentId: candidate.assigneeAgentId,
                pendingFinalizeBlockerIssueIds: readiness.pendingFinalizeBlockerIssueIds,
                outcome: "gated",
                skipReason: "workspace_finalize_pending",
              },
              "blocker-resolved dependent wake outcome",
            );
          }
          return false;
        });

      const blockedCandidateIds = withReadiness
        .filter(({ candidate }) => candidate.status === "blocked")
        .map(({ candidate }) => candidate.id);
      const suppressedIssueIds = blockedCandidateIds.length === 0
        ? new Set<string>()
        : new Set(
            (
              await listBlockedIssueAutoResumeSuppressions(db, blockerIssue.companyId, blockedCandidateIds, {
                triggerPath: "blocker_done",
              })
            ).keys(),
          );

      return withReadiness
        .filter(({ candidate }) => !suppressedIssueIds.has(candidate.id))
        .map(({ candidate, readiness }) => ({
          id: candidate.id,
          assigneeAgentId: candidate.assigneeAgentId!,
          blockerIssueIds: readiness.blockerIssueIds,
        }));
    },

    // Sweep companion to listWakeableBlockedDependents. The latter only fires
    // at the moment a blocker transitions to `done` (`routes/issues.ts` becameDone
    // edge); if that wake is lost (process restart, blocker completed before the
    // dependent existed, etc.) the dependent stays silently stuck with zero wakes
    // targeting it. This sweep finds all eligible dependents whose every blocker
    // is already `done`, so a periodic reconciler can re-fire wakes for them.
    // "Done by status" alone isn't ready, though: after the cheap status-only
    // prefilter below, candidates are re-checked against
    // `listIssueDependencyReadinessMap` so the workspace_finalize barrier gates
    // the sweep the same way it gates the fast path (BLO-13577, sibling fix to
    // BLO-13250's fast-path `fast_path_finalize_gated` instrumentation).
    //
    // Cancelled blockers intentionally remain unresolved (see `listIssueDependencyReadinessMap`).
    listResolvedBlockerDependentsToSweep: async (
      companyId: string | undefined,
      opts: { limit?: number; minBlockerResolvedAge?: { milliseconds: number } } = {},
    ) => {
      const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
      const minAgeMs = Math.max(0, opts.minBlockerResolvedAge?.milliseconds ?? 0);

      const candidateConditions = [
        isNotNull(issues.assigneeAgentId),
        isNull(issues.completedAt),
        isNull(issues.cancelledAt),
        // This is lost-wake recovery for executable work. `in_review` issues
        // already have a reviewer/CI path and should not be polled by agents.
        inArray(issues.status, ["todo", "in_progress", "blocked"]),
      ];
      if (companyId) candidateConditions.push(eq(issues.companyId, companyId));

      const candidates = await db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          assigneeAgentId: issues.assigneeAgentId,
          status: issues.status,
        })
        .from(issues)
        .where(and(...candidateConditions))
        .limit(limit * 4); // overfetch; many will fail the all-blockers-done predicate

      if (candidates.length === 0) return [];

      const candidateIds = candidates.map((c) => c.id);
      const blockerRows = await db
        .select({
          dependentId: issueRelations.relatedIssueId,
          blockerIssueId: issueRelations.issueId,
          blockerStatus: issues.status,
          blockerCompletedAt: issues.completedAt,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.issueId, issues.id))
        .where(
          and(
            eq(issueRelations.type, "blocks"),
            inArray(issueRelations.relatedIssueId, candidateIds),
          ),
        );

      const byDependent = new Map<
        string,
        { ids: string[]; allDone: boolean; latestResolvedAt: Date | null }
      >();
      for (const row of blockerRows) {
        const entry = byDependent.get(row.dependentId) ?? { ids: [], allDone: true, latestResolvedAt: null };
        entry.ids.push(row.blockerIssueId);
        if (row.blockerStatus !== "done") entry.allDone = false;
        if (row.blockerCompletedAt && (!entry.latestResolvedAt || row.blockerCompletedAt > entry.latestResolvedAt)) {
          entry.latestResolvedAt = row.blockerCompletedAt;
        }
        byDependent.set(row.dependentId, entry);
      }

      const ageCutoff = minAgeMs > 0 ? new Date(Date.now() - minAgeMs) : null;
      const naiveReady: Array<{
        id: string;
        companyId: string;
        assigneeAgentId: string;
        blockerIssueIds: string[];
        latestBlockerResolvedAt: Date | null;
      }> = [];
      const candidateStatusById = new Map(candidates.map((c) => [c.id, c.status]));
      const candidateCompanyIdById = new Map(candidates.map((c) => [c.id, c.companyId]));
      for (const candidate of candidates) {
        const blockers = byDependent.get(candidate.id);
        if (!blockers || blockers.ids.length === 0 || !blockers.allDone) continue;
        if (ageCutoff && (!blockers.latestResolvedAt || blockers.latestResolvedAt > ageCutoff)) continue;
        naiveReady.push({
          id: candidate.id,
          companyId: candidate.companyId,
          assigneeAgentId: candidate.assigneeAgentId!,
          blockerIssueIds: blockers.ids,
          latestBlockerResolvedAt: blockers.latestResolvedAt,
        });
      }

      // BLO-13577: "all blockers done by status" is not sufficient — mirror
      // listWakeableBlockedDependents' workspace_finalize readiness check here
      // too, or this sweep re-introduces BLO-13250's silent-drop bug one hop
      // later (on reconciliation instead of the becameDone edge). Group by
      // company since this sweep can span every company in one pass while
      // listIssueDependencyReadinessMap is scoped to a single companyId.
      const naiveReadyByCompany = new Map<string, typeof naiveReady>();
      for (const candidate of naiveReady) {
        const list = naiveReadyByCompany.get(candidate.companyId) ?? [];
        list.push(candidate);
        naiveReadyByCompany.set(candidate.companyId, list);
      }
      const results: typeof naiveReady = [];
      companyLoop: for (const [candidateCompanyId, candidatesForCompany] of naiveReadyByCompany) {
        const readinessMap = await listIssueDependencyReadinessMap(
          db,
          candidateCompanyId,
          candidatesForCompany.map((c) => c.id),
        );
        for (const candidate of candidatesForCompany) {
          const readiness = readinessMap.get(candidate.id) ?? createIssueDependencyReadiness(candidate.id);
          if (readiness.isDependencyReady) {
            results.push(candidate);
            // Stop scanning as soon as `limit` is reached, same as the
            // pre-#601 single-loop behavior — checking only between companies
            // let one over-full company push every naively-ready candidate
            // through the readiness DB call (and through sweep_finalize_gated
            // accounting) even past `limit`, and, when companyId is undefined,
            // starved every company after the one that first filled `results`
            // (Ally review on #602).
            if (results.length >= limit) break companyLoop;
            continue;
          }
          // Only attribute the gate to workspace_finalize when it's the sole
          // reason the dependent isn't ready yet (see the matching comment in
          // listWakeableBlockedDependents) — otherwise a wholly-unresolved
          // blocker would be mislabeled as a finalize wait.
          if (
            readiness.pendingFinalizeBlockerIssueIds.length > 0 &&
            readiness.pendingFinalizeBlockerIssueIds.length === readiness.unresolvedBlockerIssueIds.length
          ) {
            incrementBlockerResolvedWakeMetric("sweep_finalize_gated");
            logger.info(
              {
                dependentIssueId: candidate.id,
                agentId: candidate.assigneeAgentId,
                pendingFinalizeBlockerIssueIds: readiness.pendingFinalizeBlockerIssueIds,
                outcome: "gated",
                skipReason: "workspace_finalize_pending",
              },
              "reconcileResolvedBlockerDependents dependent outcome",
            );
          } else {
            // Mixed or wholly-unresolved-blocker case: not attributable to
            // workspace_finalize. Without this branch the candidate left the
            // loop with zero counter increment and zero log line — the exact
            // "operator sees all-zero counters for a stuck dependent" failure
            // mode BLO-13250/BLO-13577 exist to eliminate (Ally review on #602).
            incrementBlockerResolvedWakeMetric("sweep_unresolved_gated");
            logger.info(
              {
                dependentIssueId: candidate.id,
                agentId: candidate.assigneeAgentId,
                unresolvedBlockerIssueIds: readiness.unresolvedBlockerIssueIds,
                outcome: "gated",
                skipReason: "blocker_unresolved",
              },
              "reconcileResolvedBlockerDependents dependent outcome",
            );
          }
        }
      }

      const resultIds = results.map((r) => r.id);
      if (resultIds.length === 0) return results;

      // Explicit waiting paths (request_confirmation/chooser interactions and
      // linked approvals) are already a live action path. The blocker-resolved
      // sweep is a lost-wake recovery path; it must not re-wake executor agents
      // that are parked waiting for a human or reviewer decision.
      const explicitlyWaitingIssueIds = new Set<string>();
      const pendingInteractionRows = await db
        .select({ issueId: issueThreadInteractions.issueId })
        .from(issueThreadInteractions)
        .where(
          and(
            inArray(issueThreadInteractions.issueId, resultIds),
            inArray(issueThreadInteractions.status, BLOCKER_ATTENTION_PENDING_INTERACTION_STATUSES),
          ),
        );
      for (const row of pendingInteractionRows) explicitlyWaitingIssueIds.add(row.issueId);

      const pendingApprovalRows = await db
        .select({ issueId: issueApprovals.issueId })
        .from(issueApprovals)
        .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
        .where(
          and(
            inArray(issueApprovals.issueId, resultIds),
            inArray(approvals.status, BLOCKER_ATTENTION_PENDING_APPROVAL_STATUSES),
          ),
        );
      for (const row of pendingApprovalRows) explicitlyWaitingIssueIds.add(row.issueId);

      const resultsAfterExplicitWaitingSuppression = explicitlyWaitingIssueIds.size === 0
        ? results
        : results.filter((r) => {
            const suppress = explicitlyWaitingIssueIds.has(r.id);
            if (suppress) {
              logger.debug(
                { issueId: r.id },
                "blockers_resolved_sweep: suppressed because issue has an explicit pending interaction or approval",
              );
            }
            return !suppress;
          });

      // BLO-3496: companion suppression to listWakeableBlockedDependents. The
      // edge-triggered path checks executive `do not retry before <ts>` markers
      // before waking; the sweep must too, otherwise a CTO hold gets bypassed
      // every time the periodic reconciler runs and fires the wake again.
      const blockedResultIds = resultsAfterExplicitWaitingSuppression
        .filter((r) => candidateStatusById.get(r.id) === "blocked")
        .map((r) => r.id);
      if (blockedResultIds.length === 0) return resultsAfterExplicitWaitingSuppression;

      const blockedResultIdsByCompanyId = new Map<string, string[]>();
      for (const issueId of blockedResultIds) {
        const candidateCompanyId = candidateCompanyIdById.get(issueId);
        if (!candidateCompanyId) continue;
        const ids = blockedResultIdsByCompanyId.get(candidateCompanyId) ?? [];
        ids.push(issueId);
        blockedResultIdsByCompanyId.set(candidateCompanyId, ids);
      }
      const suppressedIssueIds = new Set<string>();
      for (const [candidateCompanyId, issueIds] of blockedResultIdsByCompanyId) {
        const companySuppressions = await listBlockedIssueAutoResumeSuppressions(db, candidateCompanyId, issueIds, {
          triggerPath: "resolved_blocker_sweep",
        });
        for (const issueId of companySuppressions.keys()) suppressedIssueIds.add(issueId);
      }
      return suppressedIssueIds.size === 0
        ? resultsAfterExplicitWaitingSuppression
        : resultsAfterExplicitWaitingSuppression.filter((r) => !suppressedIssueIds.has(r.id));
    },

    getWakeableParentAfterChildCompletion: async (parentIssueId: string) => {
      const parent = await db
        .select({
          id: issues.id,
          assigneeAgentId: issues.assigneeAgentId,
          status: issues.status,
          companyId: issues.companyId,
        })
        .from(issues)
        .where(eq(issues.id, parentIssueId))
        .then((rows) => rows[0] ?? null);
      if (!parent || !parent.assigneeAgentId || ["backlog", "done", "cancelled"].includes(parent.status)) {
        return null;
      }

      const children = await db
        .select({
          id: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          priority: issues.priority,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          updatedAt: issues.updatedAt,
        })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, parent.companyId),
            eq(issues.parentId, parentIssueId),
            notInArray(issues.originKind, SYSTEM_HARNESS_CHILD_ORIGIN_KINDS),
          ),
        )
        .orderBy(asc(issues.issueNumber), asc(issues.createdAt));
      if (children.length === 0) return null;
      if (!children.every((child) => child.status === "done" || child.status === "cancelled")) {
        return null;
      }

      const childIdsForSummaries = children.slice(0, MAX_CHILD_COMPLETION_SUMMARIES).map((child) => child.id);
      const commentRows = childIdsForSummaries.length > 0
        ? await db
            .select({
              issueId: issueComments.issueId,
              body: issueComments.body,
              createdAt: issueComments.createdAt,
            })
            .from(issueComments)
            .where(and(
              eq(issueComments.companyId, parent.companyId),
              inArray(issueComments.issueId, childIdsForSummaries),
              isNull(issueComments.deletedAt),
            ))
            .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
        : [];
      const latestCommentByIssueId = new Map<string, string>();
      for (const comment of commentRows) {
        if (!latestCommentByIssueId.has(comment.issueId)) {
          latestCommentByIssueId.set(comment.issueId, comment.body);
        }
      }
      const childIssueSummaries: ChildIssueCompletionSummary[] = children
        .slice(0, MAX_CHILD_COMPLETION_SUMMARIES)
        .map((child) => ({
          ...child,
          summary: truncateInlineSummary(latestCommentByIssueId.get(child.id)),
        }));

      return {
        id: parent.id,
        assigneeAgentId: parent.assigneeAgentId,
        childIssueIds: children.map((child) => child.id),
        childIssueSummaries,
        childIssueSummaryTruncated: children.length > childIssueSummaries.length,
      };
    },

    createChild: async (
      parentIssueId: string,
      data: IssueChildCreateInput,
    ) => {
      const parent = await db
        .select()
        .from(issues)
        .where(eq(issues.id, parentIssueId))
        .then((rows) => rows[0] ?? null);
      if (!parent) throw notFound("Parent issue not found");

      const [{ childCount }] = await db
        .select({ childCount: sql<number>`count(*)::int` })
        .from(issues)
        .where(and(eq(issues.companyId, parent.companyId), eq(issues.parentId, parent.id)));
      if (childCount >= MAX_CHILD_ISSUES_CREATED_BY_HELPER) {
        throw unprocessable(`Parent issue already has the maximum ${MAX_CHILD_ISSUES_CREATED_BY_HELPER} child issues for this helper`);
      }

      const {
        acceptanceCriteria,
        blockParentUntilDone,
        executionWorkspaceInheritanceMode = "linkage",
        actorAgentId,
        actorUserId,
        ...issueData
      } = data;
      const inheritStrategyOnly = executionWorkspaceInheritanceMode === "strategy_only";
      const hasExplicitWorkspaceOverride = hasExplicitExecutionWorkspaceOverride(issueData);
      const inheritedPreRealizationWorkspaceSettings =
        inheritStrategyOnly && !hasExplicitWorkspaceOverride
          ? buildPreRealizationExecutionWorkspaceSettings(parent.executionWorkspaceSettings)
          : null;
      let child = await issueService(db).create(parent.companyId, {
        ...issueData,
        parentId: parent.id,
        projectId: issueData.projectId ?? parent.projectId,
        projectWorkspaceId: issueData.projectWorkspaceId ?? (inheritStrategyOnly ? parent.projectWorkspaceId : undefined),
        goalId: issueData.goalId ?? parent.goalId,
        actorResponsibleUserId: issueData.actorResponsibleUserId ?? null,
        trustExplicitResponsibleUserId: issueData.trustExplicitResponsibleUserId === true,
        requestDepth: clampIssueRequestDepth(
          Math.max(clampIssueRequestDepth(parent.requestDepth) + 1, issueData.requestDepth ?? 0),
        ),
        description: appendAcceptanceCriteriaToDescription(issueData.description, acceptanceCriteria),
        ...(inheritedPreRealizationWorkspaceSettings
          ? { executionWorkspaceSettings: inheritedPreRealizationWorkspaceSettings }
          : {}),
        ...(inheritStrategyOnly
          ? { skipExecutionWorkspaceInheritance: true }
          // null: inherit through parentId, which create() treats as not asked for.
          : { inheritExecutionWorkspaceFromIssueId: null }),
      });

      if (blockParentUntilDone) {
        await db.transaction(async (tx) => {
          await lockIssueParentMutationCompany(parent.companyId, tx);
          const existingBlockers = await tx
            .select({ blockerIssueId: issueRelations.issueId })
            .from(issueRelations)
            .where(and(eq(issueRelations.companyId, parent.companyId), eq(issueRelations.relatedIssueId, parent.id), eq(issueRelations.type, "blocks")));
          await syncBlockedByIssueIds(
            parent.id,
            parent.companyId,
            [...new Set([...existingBlockers.map((row) => row.blockerIssueId), child.id])],
            { agentId: actorAgentId ?? null, userId: actorUserId ?? null },
            tx,
          );
        });
        [child] = await withIssueRelationSummaries(parent.companyId, [child], db);
      }

      return {
        issue: child,
        parentBlockerAdded: Boolean(blockParentUntilDone),
      };
    },

    // The run that deferred this accepted revision of the plan and then, with the other claim done, handled it itself.
    // Null when a later run deferred again, however it ended, or when that run failed: then a wake is still owed.
    findRunThatTookPlanAcceptanceBack: async (input: {
      companyId: string;
      agentId: string;
      issueId: string;
      revisionId: string;
    }) => {
      const [latest] = await db
        .select({
          id: heartbeatRuns.id,
          // A run that is queued again keeps its record, and can defer the next time it starts: then it defers.
          deferred: sql<boolean>`${heartbeatRuns.contextSnapshot} -> 'acceptedPlanWakeRouting' ->> 'runId' is not distinct from ${heartbeatRuns.id}::text`,
        })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, input.companyId),
          eq(heartbeatRuns.agentId, input.agentId),
          eq(heartbeatRuns.contextIssueId, input.issueId),
          // Its own mark, not one a retry copied from the run before it.
          or(
            and(
              // One that failed or was cancelled does not hide an earlier run that took it back.
              inArray(heartbeatRuns.status, ["running", "succeeded"]),
              sql`${heartbeatRuns.contextSnapshot} ->> 'acceptedPlanTakenBackByRunId' = ${heartbeatRuns.id}::text`,
              sql`${heartbeatRuns.contextSnapshot} ->> 'acceptedPlanTakenBackRevisionId' = ${input.revisionId}`,
            ),
            sql`${heartbeatRuns.contextSnapshot} -> 'acceptedPlanWakeRouting' ->> 'runId' = ${heartbeatRuns.id}::text`,
          ),
        ))
        .orderBy(sql`${heartbeatRuns.startedAt} desc nulls last`)
        .limit(1);
      return latest && !latest.deferred ? latest.id : null;
    },

    // In-flight claims that nothing is finishing: the owner run is over (or gone) and the claim has not moved.
    listStalePlanDecompositionClaims: async (now: Date = new Date()) =>
      db
        .select({
          id: issuePlanDecompositions.id,
          companyId: issuePlanDecompositions.companyId,
          sourceIssueId: issuePlanDecompositions.sourceIssueId,
          createdAt: issuePlanDecompositions.createdAt,
        })
        .from(issuePlanDecompositions)
        .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, issuePlanDecompositions.ownerRunId))
        .where(and(
          eq(issuePlanDecompositions.status, "in_flight"),
          lt(issuePlanDecompositions.updatedAt, new Date(now.getTime() - PLAN_CLAIM_STALE_MS)),
          gt(issuePlanDecompositions.updatedAt, new Date(now.getTime() - PLAN_CLAIM_SWEEP_MAX_AGE_MS)),
          or(
            isNull(heartbeatRuns.status),
            notInArray(heartbeatRuns.status, [...PLAN_CLAIM_LIVE_OWNER_RUN_STATUSES]),
          ),
        )),

    // Accepted plans a run deferred because its agent held `claim`, still waiting to be decomposed.
    // Found by the run's issue: a later wake can overwrite the run's `interactionId`.
    listPlanAcceptancesDeferredBy: async (claim: {
      companyId: string;
      sourceIssueId: string;
      createdAt: Date;
    }) => {
      const deferredRuns = await db
        .select({
          agentId: heartbeatRuns.agentId,
          issueId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`,
          startedAt: heartbeatRuns.startedAt,
        })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, claim.companyId),
          // A run can start shortly before the claim it then defers to; the margin also covers clock skew.
          gte(heartbeatRuns.startedAt, new Date(claim.createdAt.getTime() - 60 * 60 * 1000)),
          sql`${heartbeatRuns.contextSnapshot} -> 'acceptedPlanWakeRouting' ->> 'otherActiveClaimIssueId' = ${claim.sourceIssueId}`,
          sql`${heartbeatRuns.contextSnapshot} -> 'acceptedPlanWakeRouting' ->> 'runId' = ${heartbeatRuns.id}::text`,
        ));
      const issueIds = [...new Set(deferredRuns.map((run) => run.issueId))]
        .filter((id): id is string => id !== null && isUuidLike(id));
      if (issueIds.length === 0) return [];

      const cards = await db
        .select({
          issue: { id: issues.id, assigneeAgentId: issues.assigneeAgentId, status: issues.status },
          interaction: issueThreadInteractions,
        })
        .from(issueThreadInteractions)
        .innerJoin(issues, eq(issues.id, issueThreadInteractions.issueId))
        .where(and(
          eq(issueThreadInteractions.companyId, claim.companyId),
          inArray(issueThreadInteractions.issueId, issueIds),
          eq(issueThreadInteractions.kind, "request_confirmation"),
        ))
        .orderBy(desc(issueThreadInteractions.createdAt));

      const waiting: typeof cards = [];
      const seenIssueIds = new Set<string>();
      for (const row of cards) {
        const { issue, interaction } = row;
        const target = readAcceptedPlanConfirmationTarget(interaction.payload);
        if (target?.key !== "plan" || target.issueId !== issue.id || seenIssueIds.has(issue.id)) continue;
        // Only the newest plan card counts: it supersedes any earlier acceptance.
        seenIssueIds.add(issue.id);
        const assigneeAgentId = issue.assigneeAgentId;
        if (interaction.status !== "accepted" || !assigneeAgentId) continue;
        if (!deferredRuns.some((run) => run.issueId === issue.id && run.agentId === assigneeAgentId)) continue;

        // A wake from any claim covers the deferrals that started before it; a run deferred again starts later.
        const newestDeferredStart = deferredRuns
          .filter((run) => run.issueId === issue.id && run.agentId === assigneeAgentId)
          .reduce((max, run) => (run.startedAt && run.startedAt > max ? run.startedAt : max), new Date(0));
        const [takenBackBy, decomposed, humanComments, woken] = await Promise.all([
          service.findRunThatTookPlanAcceptanceBack({
            companyId: claim.companyId,
            agentId: assigneeAgentId,
            issueId: issue.id,
            revisionId: target.revisionId,
          }),
          db
            .select({ id: issuePlanDecompositions.id })
            .from(issuePlanDecompositions)
            .where(and(
              eq(issuePlanDecompositions.companyId, claim.companyId),
              eq(issuePlanDecompositions.sourceIssueId, issue.id),
              eq(issuePlanDecompositions.acceptedPlanRevisionId, target.revisionId),
            ))
            .limit(1),
          // A human comment since the acceptance may have withdrawn it; its own run handles it.
          db
            .select({ id: issueComments.id })
            .from(issueComments)
            .where(and(
              eq(issueComments.companyId, claim.companyId),
              eq(issueComments.issueId, issue.id),
              isNotNull(issueComments.authorUserId),
              isNull(issueComments.createdByRunId),
              isNull(issueComments.deletedAt),
              gt(issueComments.createdAt, interaction.resolvedAt ?? interaction.createdAt),
            ))
            .limit(1),
          // A replay, or a later claim, must not wake an acceptance twice; a deferral newer than the wake is owed its own.
          // A wake that was never delivered still goes out, including one merged into a cancelled run.
          db
            .select({ id: agentWakeupRequests.id })
            .from(agentWakeupRequests)
            .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, agentWakeupRequests.runId))
            .where(and(
              eq(agentWakeupRequests.companyId, claim.companyId),
              eq(agentWakeupRequests.agentId, assigneeAgentId),
              sql`${agentWakeupRequests.payload} ->> 'deferredPlanAcceptanceId' = ${interaction.id}`,
              gt(agentWakeupRequests.requestedAt, newestDeferredStart),
              notInArray(agentWakeupRequests.status, ["skipped", "cancelled", "dispatch_failed"]),
              sql`${heartbeatRuns.status} is distinct from 'cancelled'`,
            ))
            .limit(1),
        ]);
        if (takenBackBy || decomposed.length > 0 || humanComments.length > 0 || woken.length > 0) continue;
        waiting.push(row);
      }
      return waiting;
    },

    decomposeAcceptedPlan: async (
      sourceIssueId: string,
      data: AcceptedPlanDecompositionInput,
    ) => {
      const sourceIssue = await db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          projectId: issues.projectId,
          goalId: issues.goalId,
        })
        .from(issues)
        .where(eq(issues.id, sourceIssueId))
        .then((rows) => rows[0] ?? null);
      if (!sourceIssue) throw notFound("Source issue not found");

      const requestFingerprint = createAcceptedPlanDecompositionRequestFingerprint({
        acceptedPlanRevisionId: data.acceptedPlanRevisionId,
        children: data.children,
      });

      const initialClaim = await db.transaction(async (tx) => {
        await tx.execute(sql`select ${issues.id} from ${issues} where ${issues.id} = ${sourceIssue.id} for update`);

        const belongsToPlanDocument = await tx
          .select({ revisionId: documentRevisions.id })
          .from(issueDocuments)
          .innerJoin(documentRevisions, eq(issueDocuments.documentId, documentRevisions.documentId))
          .where(and(
            eq(issueDocuments.companyId, sourceIssue.companyId),
            eq(issueDocuments.issueId, sourceIssue.id),
            eq(issueDocuments.key, "plan"),
            eq(documentRevisions.id, data.acceptedPlanRevisionId),
          ))
          .then((rows) => rows[0] ?? null);
        if (!belongsToPlanDocument) {
          throw unprocessable("acceptedPlanRevisionId must belong to the source issue's plan document");
        }

        const acceptedInteraction = await findAcceptedPlanDocumentInteraction(tx, {
          companyId: sourceIssue.companyId,
          sourceIssueId: sourceIssue.id,
          acceptedPlanRevisionId: data.acceptedPlanRevisionId,
        });
        if (!acceptedInteraction) {
          throw unprocessable("acceptedPlanRevisionId must have an accepted plan confirmation");
        }

        const existing = await tx
          .select()
          .from(issuePlanDecompositions)
          .where(and(
            eq(issuePlanDecompositions.companyId, sourceIssue.companyId),
            eq(issuePlanDecompositions.sourceIssueId, sourceIssue.id),
            eq(issuePlanDecompositions.acceptedPlanRevisionId, data.acceptedPlanRevisionId),
          ))
          .then((rows) => rows[0] ?? null);

        const now = new Date();
        if (!existing) {
          const [created] = await tx
            .insert(issuePlanDecompositions)
            .values({
              companyId: sourceIssue.companyId,
              sourceIssueId: sourceIssue.id,
              acceptedPlanRevisionId: data.acceptedPlanRevisionId,
              acceptedInteractionId: acceptedInteraction.id,
              status: "in_flight",
              requestFingerprint,
              requestedChildCount: data.children.length,
              requestedChildren: data.children as unknown as Record<string, unknown>[],
              childIssueIds: [],
              ownerAgentId: data.actorAgentId ?? null,
              ownerUserId: data.actorUserId ?? null,
              ownerRunId: data.actorRunId ?? null,
              updatedAt: now,
            })
            .returning();
          if (!created) throw new Error("Failed to create accepted-plan decomposition claim");
          return created;
        }

        if (existing.requestFingerprint !== requestFingerprint) {
          throw conflict("Accepted-plan decomposition already exists for this revision with a different child set");
        }

        return existing;
      });

      let currentClaim = initialClaim;
      const newlyCreatedIssues: Array<typeof issues.$inferSelect> = [];

      while (true) {
        const step = await db.transaction(async (tx) => {
          await tx.execute(
            sql`select ${issuePlanDecompositions.id}
                from ${issuePlanDecompositions}
                where ${issuePlanDecompositions.id} = ${currentClaim.id}
                for update`,
          );

          const claim = await tx
            .select()
            .from(issuePlanDecompositions)
            .where(eq(issuePlanDecompositions.id, currentClaim.id))
            .then((rows) => rows[0] ?? null);
          if (!claim) throw notFound("Accepted-plan decomposition claim not found");
          if (claim.requestFingerprint !== requestFingerprint) {
            throw conflict("Accepted-plan decomposition already exists for this revision with a different child set");
          }

          const existingChildIssueIds = normalizeIssuePlanDecompositionChildIds(claim.childIssueIds);
          if (claim.status === "completed" || existingChildIssueIds.length >= data.children.length) {
            const nextIds = existingChildIssueIds.slice(0, data.children.length);
            if (claim.status === "completed" && nextIds.length === data.children.length) {
              return {
                claim,
                createdIssue: null,
              };
            }

            const completedAt = claim.completedAt ?? new Date();
            const ownerPatch = await resolveAcceptedPlanClaimOwner({
              dbOrTx: tx,
              claim,
              actorAgentId: data.actorAgentId,
              actorUserId: data.actorUserId,
              actorRunId: data.actorRunId,
            });
            const [completed] = await tx
              .update(issuePlanDecompositions)
              .set({
                status: "completed",
                childIssueIds: nextIds,
                completedAt,
                ...ownerPatch,
                updatedAt: completedAt,
              })
              .where(eq(issuePlanDecompositions.id, claim.id))
              .returning();
            if (!completed) throw new Error("Failed to complete accepted-plan decomposition claim");
            return {
              claim: completed,
              createdIssue: null,
            };
          }

          const nextChildInput = data.children[existingChildIssueIds.length];
          if (!nextChildInput) {
            throw new Error("Accepted-plan decomposition child cursor moved past the requested children");
          }

          const createdChild = await issueService(tx as unknown as Db).createChild(sourceIssue.id, {
            ...nextChildInput,
            executionWorkspaceInheritanceMode: "strategy_only",
          });
          const nextIds = [...existingChildIssueIds, createdChild.issue.id];
          const now = new Date();
          const nextStatus = nextIds.length === data.children.length ? "completed" : "in_flight";
          const ownerPatch = await resolveAcceptedPlanClaimOwner({
            dbOrTx: tx,
            claim,
            actorAgentId: data.actorAgentId,
            actorUserId: data.actorUserId,
            actorRunId: data.actorRunId,
          });
          const [updatedClaim] = await tx
            .update(issuePlanDecompositions)
            .set({
              status: nextStatus,
              childIssueIds: nextIds,
              completedAt: nextStatus === "completed" ? now : null,
              ...ownerPatch,
              updatedAt: now,
            })
            .where(eq(issuePlanDecompositions.id, claim.id))
            .returning();
          if (!updatedClaim) throw new Error("Failed to persist accepted-plan decomposition progress");
          return {
            claim: updatedClaim,
            createdIssue: createdChild.issue,
          };
        });

        currentClaim = step.claim;
        if (step.createdIssue) {
          newlyCreatedIssues.push(step.createdIssue);
        }
        if (step.claim.status === "completed") break;
      }

      const childIssueIds = normalizeIssuePlanDecompositionChildIds(currentClaim.childIssueIds);
      const childIssueRows = childIssueIds.length > 0
        ? await db
            .select()
            .from(issues)
            .where(and(eq(issues.companyId, sourceIssue.companyId), inArray(issues.id, childIssueIds)))
        : [];
      const childIssueMap = new Map(childIssueRows.map((row) => [row.id, row]));
      const orderedChildIssues = childIssueIds
        .map((childIssueId) => childIssueMap.get(childIssueId))
        .filter((row): row is typeof issues.$inferSelect => Boolean(row));

      const decomposition = serializeAcceptedPlanDecomposition(currentClaim);

      return {
        decomposition,
        childIssueIds: decomposition.childIssueIds,
        childIssues: orderedChildIssues,
        newlyCreatedIssues,
      };
    },

    listAcceptedPlanDecompositions: async (sourceIssueId: string) => {
      const sourceIssue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, sourceIssueId))
        .then((rows) => rows[0] ?? null);
      if (!sourceIssue) return [];

      const rows = await db
        .select({
          decomposition: issuePlanDecompositions,
          revisionNumber: documentRevisions.revisionNumber,
        })
        .from(issuePlanDecompositions)
        .leftJoin(
          documentRevisions,
          eq(documentRevisions.id, issuePlanDecompositions.acceptedPlanRevisionId),
        )
        .where(and(
          eq(issuePlanDecompositions.companyId, sourceIssue.companyId),
          eq(issuePlanDecompositions.sourceIssueId, sourceIssue.id),
        ))
        .orderBy(desc(issuePlanDecompositions.createdAt));

      if (rows.length === 0) return [];

      const allChildIds = new Set<string>();
      for (const row of rows) {
        for (const childId of normalizeIssuePlanDecompositionChildIds(row.decomposition.childIssueIds)) {
          allChildIds.add(childId);
        }
      }

      const childIssueRows = allChildIds.size > 0
        ? await db
            .select({
              id: issues.id,
              identifier: issues.identifier,
              title: issues.title,
              status: issues.status,
              priority: issues.priority,
              assigneeAgentId: issues.assigneeAgentId,
              assigneeUserId: issues.assigneeUserId,
            })
            .from(issues)
            .where(and(eq(issues.companyId, sourceIssue.companyId), inArray(issues.id, Array.from(allChildIds))))
        : [];
      const childIssueMap = new Map(childIssueRows.map((row) => [row.id, row]));

      return rows.map((row) => {
        const decomposition = serializeAcceptedPlanDecomposition(row.decomposition);
        const childIds = decomposition.childIssueIds;
        return {
          ...decomposition,
          acceptedPlanRevisionNumber: row.revisionNumber ?? null,
          childIssues: childIds
            .map((childId) => childIssueMap.get(childId) ?? null)
            .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
        };
      });
    },

    create: async (companyId: string, data: IssueCreateInput) => {
      const {
        labelIds: inputLabelIds,
        blockedByIssueIds,
        inheritExecutionWorkspaceFromIssueId,
        runDerivedWorkspaceInheritance,
        linkedLinearIssue,
        skipExecutionWorkspaceInheritance,
        watchdog,
        watchdogActorRunId,
        actorRunId,
        actorResponsibleUserId,
        trustExplicitResponsibleUserId,
        idempotencyKey: rawIdempotencyKey,
        allowDuplicate,
        prReviewTarget: explicitPrReviewTarget,
        onDeduplicated,
        beforeSideEffects,
        fencingPrecondition,
        ...issueData
      } = data;
      // GitHub owner/repo identity is case-insensitive, so the persisted
      // fingerprint must be too: without this, `Blockcast/paperclip` and
      // `blockcast/paperclip` are different fingerprints and the same PR
      // dedupes to two issues. This column is introduced by this migration,
      // so there are no mixed-case rows to stay compatible with — unlike the
      // live `pr_review:` task keys, whose producers are still mid-rollout and
      // are matched through `matchesAnyTaskKey`'s dual-read predicate instead.
      const prReviewTarget = explicitPrReviewTarget ?? inferPrReviewTargetFromCanonicalTitle(issueData);
      const prReviewFingerprint = prReviewTarget
        ? `pr_review:${normalizePrReviewRepoFullName(prReviewTarget.repoFullName)}:${prReviewTarget.prNumber}`
        : null;
      if (prReviewFingerprint) {
        issueData.originKind = "pr_review";
        issueData.originFingerprint = prReviewFingerprint;
      }
      const isolatedWorkspacesEnabled = (await instanceSettings.getExperimental()).enableIsolatedWorkspaces;
      if (!isolatedWorkspacesEnabled) {
        delete issueData.executionWorkspaceId;
        delete issueData.executionWorkspacePreference;
        delete issueData.executionWorkspaceSettings;
      }
      if (data.assigneeAgentId && data.assigneeUserId) {
        throw unprocessable("Issue can only have one assignee");
      }
      if (data.assigneeAgentId) {
        await assertAssignableAgent(db, companyId, data.assigneeAgentId, { kind: "work" });
      }
      if (data.assigneeUserId) {
        await assertAssignableUser(companyId, data.assigneeUserId);
      }
      if (data.status === "in_progress" && !data.assigneeAgentId && !data.assigneeUserId) {
        throw unprocessable("in_progress issues require an assignee");
      }

      // If the allocator hits Linear during the tx and the tx subsequently
      // fails, the Linear-side issue would otherwise dangle without a
      // paperclip mirror. We capture its id from inside the tx and, on tx
      // rollback, fire a best-effort IssueDelete so the namespaces stay in
      // sync. Cleanup errors are logged-and-swallowed to avoid masking the
      // original failure that triggered the rollback.
      let createdLinearIssueId: string | null = null;
      // BLO-20341: the repo-binding advisory must not fire for a create that
      // was deduplicated into an existing issue — that issue already got (or
      // correctly declined) its comment when it was really created.
      let deduplicatedIntoExistingIssue = false;
      let createdIssue;
      try {
        createdIssue = await db.transaction(async (tx) => {
        // First statement in the transaction, deliberately. A caller that has
        // already lost its fence must not reach the aggregate advisory lock or
        // any provider-side create below; the share lock taken here also blocks
        // a steal from committing while this create is in flight.
        await assertPluginFencingGeneration(tx, fencingPrecondition);
        const idempotencyKey = rawIdempotencyKey?.trim() || null;
        const normalizedTitle = normalizeCreateIssueTitle(issueData.title);
        if (issueData.assigneeAgentId) {
          // Acquire the PR scope before the title/idempotency locks below. The
          // later duplicate check intentionally stays after replay so a prior
          // successful create remains idempotent while the transaction lock
          // makes any racing webhook wake visible first.
          await lockPrReviewIssueScopes(tx, {
            companyId,
            assigneeAgentId: issueData.assigneeAgentId,
            title: issueData.title,
            description: issueData.description,
            prReviewTarget,
          });
        }
        if (allowDuplicate === false) {
          const titleGuardKey =
            `issue-create:title:${companyId}:${issueData.parentId ?? "root"}:${normalizedTitle}`;
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${titleGuardKey}, 0))`);
        }
        if (idempotencyKey) {
          const idempotencyGuardKey = `issue-create:idempotency:${companyId}:${idempotencyKey}`;
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${idempotencyGuardKey}, 0))`);
        }
        if (prReviewFingerprint) {
          const prReviewGuardKey = `issue-create:${companyId}:${prReviewFingerprint}`;
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${prReviewGuardKey}, 0))`);
        }

        let existingIssue: typeof issues.$inferSelect | undefined;
        let deduplicationReason: "idempotency_key" | "recent_open_title" | "pr_review_target" | "pr_review_target_stale" | null = null;
        if (idempotencyKey) {
          const idempotencyKeyRetentionCutoff = new Date(Date.now() - ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_MS);
          await tx.execute(sql`
            delete from ${issueCreateIdempotencyKeys}
            where ${issueCreateIdempotencyKeys.id} in (
              select ${issueCreateIdempotencyKeys.id}
              from ${issueCreateIdempotencyKeys}
              where ${issueCreateIdempotencyKeys.companyId} = ${companyId}
                and ${issueCreateIdempotencyKeys.createdAt} < ${idempotencyKeyRetentionCutoff.toISOString()}::timestamptz
              order by ${issueCreateIdempotencyKeys.createdAt} asc, ${issueCreateIdempotencyKeys.id} asc
              limit ${ISSUE_CREATE_IDEMPOTENCY_KEY_CLEANUP_BATCH_SIZE}
            )
          `);

          [existingIssue] = await tx
            .select()
            .from(issueCreateIdempotencyKeys)
            .innerJoin(issues, eq(issueCreateIdempotencyKeys.issueId, issues.id))
            .where(and(
              eq(issueCreateIdempotencyKeys.companyId, companyId),
              eq(issueCreateIdempotencyKeys.idempotencyKey, idempotencyKey),
            ))
            .limit(1)
            .then((rows) => rows.map((row) => row.issues));
          if (existingIssue) deduplicationReason = "idempotency_key";
        }
        if (!existingIssue && prReviewFingerprint) {
          [existingIssue] = await tx
            .select()
            .from(issues)
            .where(and(
              eq(issues.companyId, companyId),
              eq(issues.originKind, "pr_review"),
              eq(issues.originFingerprint, prReviewFingerprint),
              isNull(issues.hiddenAt),
              notInArray(issues.status, ["done", "cancelled"]),
            ))
            .limit(1);
          // BLO-46886: a late or replayed request for an OLDER head must not
          // retarget the row backwards onto a dead SHA. Only when the incoming
          // head differs from the row's do we ask GitHub; fail open (retarget)
          // when GitHub cannot answer, which is the pre-guard behaviour.
          const incomingHead = canonicalReviewTitleHeadSha(issueData.title);
          let staleHead = false;
          if (existingIssue && incomingHead && !existingIssue.title.includes(incomingHead)) {
            const liveHead = await githubFetchPrHeadSha({
              repoFullName: prReviewTarget!.repoFullName,
              prNumber: prReviewTarget!.prNumber,
              signal: AbortSignal.timeout(5_000),
            }).catch(() => null);
            staleHead = !!liveHead && !liveHead.toLowerCase().startsWith(incomingHead);
            if (staleHead) {
              logger.warn(
                { issueId: existingIssue.id, prReviewFingerprint, incomingHead, liveHead },
                "pr_review dedupe ignored a stale-head filing",
              );
              deduplicationReason = "pr_review_target_stale";
            }
          }
          if (existingIssue && !staleHead) {
            // PEN-5876: this branch is the field set's SECOND writer. Lock the
            // row and keep its pre-write text, so the rewrite below is recorded
            // in the revision history on the same terms as a PATCH. Left
            // unrecorded it would leave `latest_field_revision_id` pointing at
            // the pre-rewrite revision, and a later PATCH carrying that id as
            // `baseRevisionId` would MATCH and overwrite text the CAS was meant
            // to protect. (Ally review of #3509.)
            //
            // The lock is taken HERE and not at the dedupe SELECT above on
            // purpose: that select is followed by a GitHub head-SHA fetch with a
            // 5s timeout, and a row lock must not be held across network I/O.
            await tx.execute(
              sql`SELECT ${issues.id} FROM ${issues}
                  WHERE ${eq(issues.id, existingIssue.id)}
                  FOR UPDATE`,
            );
            const [beforeRewrite] = await tx
              .select()
              .from(issues)
              .where(eq(issues.id, existingIssue.id));
            const preRewrite = beforeRewrite ?? existingIssue;
            [existingIssue] = await tx
              .update(issues)
              .set({
                title: issueData.title,
                description: issueData.description ?? preRewrite.description,
                updatedAt: new Date(),
              })
              .where(eq(issues.id, existingIssue.id))
              .returning();
            const repointed = await recordIssueFieldRevisions(
              tx,
              preRewrite,
              existingIssue,
              {
                // Attributed to the run that filed the duplicate, not left
                // anonymous: "whose text is this?" is half of what the history
                // exists to answer, and this path is precisely one where the
                // rewrite announces itself on no row at all.
                actorAgentId: issueData.createdByAgentId ?? null,
                actorUserId: issueData.createdByUserId ?? null,
                actorRunId: actorRunId ?? null,
                changeSummary: "pr_review dedupe retargeted this row onto a newer filing",
              },
            );
            if (repointed) {
              existingIssue.latestFieldRevisionId = repointed.latestFieldRevisionId;
              existingIssue.latestFieldRevisionNumber = repointed.latestFieldRevisionNumber;
            }
            deduplicationReason = "pr_review_target";
          }
        }
        if (!existingIssue && allowDuplicate === false) {
          [existingIssue] = await tx
            .select()
            .from(issues)
            .where(and(
              eq(issues.companyId, companyId),
              issueData.parentId ? eq(issues.parentId, issueData.parentId) : isNull(issues.parentId),
              isNull(issues.hiddenAt),
              notInArray(issues.status, ["done", "cancelled"]),
              gte(issues.createdAt, new Date(Date.now() - 48 * 60 * 60 * 1000)),
              sql`lower(regexp_replace(btrim(${issues.title}), '\\s+', ' ', 'g')) = ${normalizedTitle}`,
            ))
            .orderBy(asc(issues.createdAt), asc(issues.id))
            .limit(1);
          if (existingIssue) deduplicationReason = "recent_open_title";
        }
        const alertmanagerAggregateFingerprint =
          alertmanagerAggregateCreationFingerprint(issueData);
        if (!existingIssue && alertmanagerAggregateFingerprint) {
          // This arbitration must run before allocateIdentifier(): Linear-backed
          // companies mint the external issue there, so aggregate losers need to
          // observe the retained row before any provider side effects occur.
          const aggregateGuardKey =
            `issue-create:alertmanager-aggregate:${companyId}:${alertmanagerAggregateFingerprint}`;
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${aggregateGuardKey}, 0))`);
          [existingIssue] = await tx
            .select()
            .from(issues)
            .where(and(
              eq(issues.companyId, companyId),
              eq(issues.originKind, ALERTMANAGER_ORIGIN_KIND),
              eq(issues.originFingerprint, alertmanagerAggregateFingerprint),
              isNull(issues.hiddenAt),
              notInArray(issues.status, ["done", "cancelled"]),
            ))
            .orderBy(asc(issues.createdAt), asc(issues.id))
            .limit(1);
        }
        if (existingIssue) {
          if (idempotencyKey) {
            await tx
              .insert(issueCreateIdempotencyKeys)
              .values({ companyId, idempotencyKey, issueId: existingIssue.id })
              .onConflictDoNothing();
          }
          if (deduplicationReason) onDeduplicated?.(deduplicationReason);
          deduplicatedIntoExistingIssue = true;
          const [enriched] = await withIssueLabels(tx, [existingIssue]);
          const [withRelations] = await withIssueRelationSummaries(companyId, [enriched], tx);
          return withRelations;
        }
        if (issueData.assigneeAgentId) {
          // Guarded here rather than in routes/issues.ts so every create path is
          // covered — POST /issues, POST /issues/:id/children, and the
          // accepted-plan decomposition bulk create all funnel through here.
          // It runs after idempotency/recent-title replay so a successful create
          // keeps replaying as the same issue instead of turning into a hard
          // rejection if a live PR review appears between attempts (BLO-20526).
          await assertNotDuplicatePrReviewIssue(tx, {
            companyId,
            assigneeAgentId: issueData.assigneeAgentId,
            title: issueData.title,
            description: issueData.description,
            prReviewTarget,
          });
        }

        // Create can mutate the same issue graph as update via parentId and
        // blockedByIssueIds. Keep the company-scoped graph lock outermost
        // before create-time blocker sync starts taking row locks.
        if (issueData.parentId !== undefined || blockedByIssueIds !== undefined) {
          await lockIssueParentMutationCompany(companyId, tx);
        }
        // BLO-28635: create validated `projectId` (BLO-23207) but never `parentId`,
        // so a foreign parent persisted. The only thing that caught it was an
        // incidental 404 from the workspace-inheritance read below, and that read
        // is skipped whenever `inheritExecutionWorkspaceFromIssueId` is supplied
        // (API-exposed) or `skipExecutionWorkspaceInheritance` is set. Assert here —
        // ahead of that read, so the failure is the correct 422 rather than a
        // misleading "Workspace inheritance issue not found".
        await assertValidIssueParent(companyId, issueData.id ?? null, issueData.parentId, tx);

        const defaultCompanyGoal = await getDefaultCompanyGoal(tx, companyId);
        let projectWorkspaceId = issueData.projectWorkspaceId ?? null;
        let executionWorkspaceId = issueData.executionWorkspaceId ?? null;
        let executionWorkspacePreference = issueData.executionWorkspacePreference ?? null;
        let executionWorkspaceSettings =
          (issueData.executionWorkspaceSettings as Record<string, unknown> | null | undefined) ?? null;
        const workspaceInheritanceIssueId = skipExecutionWorkspaceInheritance
          ? null
          : inheritExecutionWorkspaceFromIssueId ?? issueData.parentId ?? null;
        const hasExplicitWorkspaceOverride = hasExplicitExecutionWorkspaceOverride(issueData);
        const hasWorkspaceIntent = hasExecutionWorkspaceIntent(issueData);
        if (workspaceInheritanceIssueId) {
          const workspaceSource = await getWorkspaceInheritanceIssue(tx, companyId, workspaceInheritanceIssueId);
          if (issueData.projectId == null && workspaceSource.projectId) {
            issueData.projectId = workspaceSource.projectId;
          }
          // An explicit `projectId` that disagrees with the inheritance source wins
          // over the source's workspaces. Inheriting them anyway can only reach the
          // assertions below as "… must belong to the selected project", and that 422
          // is what pushes callers into omitting `projectId` altogether (BLO-19924).
          // Evaluated after the backfill above, so a projectless create still inherits.
          const sourceProjectMatchesIssue =
            issueData.projectId == null ||
            workspaceSource.projectId == null ||
            workspaceSource.projectId === issueData.projectId;
          if (sourceProjectMatchesIssue && projectWorkspaceId == null && workspaceSource.projectWorkspaceId) {
            projectWorkspaceId = workspaceSource.projectWorkspaceId;
          }
          if (
            sourceProjectMatchesIssue &&
            isolatedWorkspacesEnabled &&
            !hasExplicitWorkspaceOverride &&
            workspaceSource.executionWorkspaceId
          ) {
            const sourceWorkspace = await tx
              .select({
                id: executionWorkspaces.id,
                mode: executionWorkspaces.mode,
                strategyType: executionWorkspaces.strategyType,
                projectId: executionWorkspaces.projectId,
                projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
              })
              .from(executionWorkspaces)
              .where(eq(executionWorkspaces.id, workspaceSource.executionWorkspaceId))
              .then((rows) => rows[0] ?? null);
            // The caller's own project choice wins: a project-workspace they sent resolves
            // the project later, so it counts as a choice too (test the input, not the local).
            const callerChoseProject = issueData.projectId != null;
            const workspaceProjectFits = callerChoseProject
              ? sourceWorkspace?.projectId === issueData.projectId
              : issueData.projectWorkspaceId == null;
            if (sourceWorkspace && workspaceProjectFits) {
              // BLO-67460: a worktree can be on another branch by dispatch, which strands an issue
              // pinned to it. Unless the caller asked for this one, the new issue gets its own.
              const askedFor = Boolean(inheritExecutionWorkspaceFromIssueId) && !runDerivedWorkspaceInheritance;
              const ownWorktree = !askedFor && sourceWorkspace.strategyType === "git_worktree";
              // Only isolated_workspace keeps a worktree strategy: a shared_workspace source
              // (agent-configured strategy) would otherwise land in the primary checkout.
              const mode = ownWorktree
                ? "isolated_workspace"
                : issueExecutionWorkspaceModeForPersistedWorkspace(sourceWorkspace.mode);
              // The pinned workspace id used to supply a missing project.
              issueData.projectId ??= sourceWorkspace.projectId;
              projectWorkspaceId ??= sourceWorkspace.projectWorkspaceId;
              executionWorkspaceId = ownWorktree ? null : sourceWorkspace.id;
              executionWorkspacePreference = ownWorktree ? "isolated_workspace" : "reuse_existing";
              executionWorkspaceSettings = {
                ...((workspaceSource.executionWorkspaceSettings as Record<string, unknown> | null | undefined) ?? {}),
                mode,
              };
            }
          }
        }
        if (issueData.projectId == null && projectWorkspaceId) {
          const workspace = await assertValidProjectWorkspace(companyId, null, projectWorkspaceId, tx);
          issueData.projectId = workspace.projectId;
        }
        if (issueData.projectId == null && executionWorkspaceId) {
          const workspace = await assertValidExecutionWorkspace(companyId, null, executionWorkspaceId, tx);
          issueData.projectId = workspace.projectId;
        }
        // Note for the inference below: reaching it with `projectId == null` PROVES both
        // workspace *ids* are also null, so it needs no separate guard against those two.
        // `execution_workspaces.project_id` and `project_workspaces.project_id` are both
        // `NOT NULL` (packages/db/src/schema/execution_workspaces.ts:20,
        // project_workspaces.ts:19; DDL in migrations/0035_marvelous_satana.sql, never
        // relaxed since). So each block above either assigns a non-null projectId or
        // throws — a *projectless* explicit/inherited workspace is not a representable
        // state. Raised twice in review (PR #811) as a case where inference would fight
        // the re-validation at ~7729 and fail the create; recorded here because the
        // reasoning is non-local and the counterexample is unwritable as a test.
        //
        // This argument is about the two workspace *ids* ONLY, and does not extend to
        // `executionWorkspacePreference` / `executionWorkspaceSettings`: those carry
        // workspace intent with no project attached, nothing above resolves a project
        // from them, and they DO reach the inference with `projectId` null. They get a
        // real guard — see policy note 4 below. Don't read this paragraph as "no
        // workspace guard is ever needed here."
        // BLO-18760: an issue created with none of the inheritance signals
        // above (no parent, no explicit workspace) is *born* with
        // projectId: null and, on its first run, falls back onto the
        // per-agent fallback workspace — a long-lived, shared directory that
        // can accumulate a real (but unrelated, concurrently-touched) git
        // checkout from past work, making a local `git clone --shared` from
        // it a coin-flip to fail with a fatal git error before the agent
        // ever starts. Give the issue a real managed checkout instead of
        // leaving it workspace-less, but only when the signal is
        // unambiguous: exactly one non-archived project the assignee leads.
        // Anything murkier (no assignee, no lead project, or more than one
        // candidate) is left alone rather than guessing at which repo the
        // agent meant.
        //
        // Two policy decisions encoded here, both deliberate (Ally review, PR #811):
        //
        // 1. `== null` treats an *explicit* `projectId: null` the same as omitting the
        //    field. This is required, not incidental: the board/UI create path posts an
        //    explicit null, which is precisely the intake case BLO-18760 exists to fix.
        //    Honoring explicit null as "definitely no project" would make this a no-op
        //    for the only caller that matters. A caller that genuinely wants a
        //    workspace-less issue can still get one by leaving the issue unassigned, or
        //    by assigning an agent with no (or an ambiguous) lead project.
        //
        // 2. `archivedAt` is the ONLY exclusion. A `completed` or `paused` project stays
        //    a candidate on purpose — what the issue inherits is the project's git
        //    checkout, and that checkout is just as valid on a finished project as an
        //    active one. Project status describes the *work*, not the repo. Archived is
        //    excluded because archival is the one signal that the checkout itself is no
        //    longer maintained.
        //
        // 3. Root creates ONLY. A child whose parent is *intentionally* projectless must
        //    stay projectless rather than be inferred onto its assignee's led project:
        //    projectId carries the default goal, the execution-workspace policy, and the
        //    repository, so inferring here would silently split parent and child across
        //    all three — a child quietly doing work against a different repo than the
        //    parent it reports into. Both guards are load-bearing and neither implies the
        //    other: `workspaceInheritanceIssueId` is null when a caller passes
        //    `skipExecutionWorkspaceInheritance` even though a parent exists (the
        //    `inheritStrategyOnly` sub-issue path does exactly this), and it is non-null
        //    for an explicit `inheritExecutionWorkspaceFromIssueId` with no parent at all.
        //    Intake — the case BLO-18760 exists to fix — has neither.
        //
        // 4. No explicit workspace intent. `executionWorkspacePreference` /
        //    `executionWorkspaceSettings` carry workspace intent without carrying a
        //    project, so unlike a workspace *id* (whose `project_id` is NOT NULL, and
        //    which the two blocks above already resolve a project from) they can reach
        //    here with `projectId` still null. Inferring under them would not just add a
        //    project — it would silently pull in that project's default goal, project
        //    workspace, and repository, and would convert a deliberate error into a
        //    success: a projectless `isolated_workspace` request is meant to fail
        //    `assertExplicitPinnedWorktreeIssueRunnable` (WORKSPACE_WORKTREE_REQUIRES_PROJECT),
        //    and inference would instead quietly bind it to whichever project the
        //    assignee happens to lead. A caller who names a workspace mode has said
        //    something about where this runs; honour it and let the validation speak.
        //    Nullable API payloads are not workspace intent: explicit null workspace
        //    fields mean "no workspace override" and follow the same inference path as
        //    omitted fields, matching `projectId: null` above. That null-tolerance is
        //    scoped to THIS guard — hence `hasExecutionWorkspaceIntent` here versus
        //    `hasExplicitExecutionWorkspaceOverride` at the two inheritance sites above.
        //    Do not re-merge them: for inheritance, explicit nulls are a deliberate
        //    opt-out ("do not adopt the parent's workspace") and must keep suppressing
        //    it. Collapsing both onto `!= null` regressed exactly that and let a
        //    liveness escalation adopt its blocker's checkout.
        //    Intake sends none of these fields, so the fix still fires where it matters.
        //    Inert when `enableIsolatedWorkspaces` is off, and correctly so: create()
        //    deletes all three fields in that mode, so the flag is already false — and
        //    the same setting gates assertExplicitPinnedWorktreeIssueRunnable, so there
        //    is no rejection left to preserve.
        if (
          issueData.projectId == null &&
          issueData.assigneeAgentId &&
          issueData.parentId == null &&
          workspaceInheritanceIssueId == null &&
          !hasWorkspaceIntent
        ) {
          const ledProjects = await tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.companyId, companyId),
                eq(projects.leadAgentId, issueData.assigneeAgentId),
                isNull(projects.archivedAt),
              ),
            )
            .limit(2);
          if (ledProjects.length === 1) {
            issueData.projectId = ledProjects[0].id;
          }
        }
        await assertValidIssueProject(companyId, issueData.projectId, tx);
        const projectGoalId = await getProjectDefaultGoalId(tx, companyId, issueData.projectId);
        // Cache the project policy lookup for this insert. Both the
        // default-settings block and the assignee-environment-promotion block
        // need the same row; without caching they'd issue two round-trips.
        let projectPolicyCached: ReturnType<typeof parseProjectExecutionWorkspacePolicy> | null = null;
        let projectPolicyLoaded = false;
        const loadProjectPolicyOnce = async () => {
          if (projectPolicyLoaded) return projectPolicyCached;
          projectPolicyLoaded = true;
          if (!issueData.projectId) return null;
          const projectRow = await tx
            .select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
            .from(projects)
            .where(and(eq(projects.id, issueData.projectId), eq(projects.companyId, companyId)))
            .then((rows) => rows[0] ?? null);
          projectPolicyCached = parseProjectExecutionWorkspacePolicy(projectRow?.executionWorkspacePolicy);
          return projectPolicyCached;
        };

        if (
          executionWorkspaceSettings == null &&
          executionWorkspaceId == null &&
          issueData.projectId
        ) {
          executionWorkspaceSettings =
            defaultIssueExecutionWorkspaceSettingsForProject(
              gateProjectExecutionWorkspacePolicy(
                await loadProjectPolicyOnce(),
                isolatedWorkspacesEnabled,
              ),
            ) as Record<string, unknown> | null;
        }
        if (!projectWorkspaceId && issueData.projectId) {
          const project = await tx
            .select({
              executionWorkspacePolicy: projects.executionWorkspacePolicy,
            })
            .from(projects)
            .where(and(eq(projects.id, issueData.projectId), eq(projects.companyId, companyId)))
            .then((rows) => rows[0] ?? null);
          const projectPolicy = parseProjectExecutionWorkspacePolicy(project?.executionWorkspacePolicy);
          projectWorkspaceId = projectPolicy?.defaultProjectWorkspaceId ?? null;
          if (!projectWorkspaceId) {
            projectWorkspaceId = await tx
              .select({ id: projectWorkspaces.id })
              .from(projectWorkspaces)
              .where(and(eq(projectWorkspaces.projectId, issueData.projectId), eq(projectWorkspaces.companyId, companyId)))
              .orderBy(desc(projectWorkspaces.isPrimary), asc(projectWorkspaces.createdAt), asc(projectWorkspaces.id))
              .then((rows) => rows[0]?.id ?? null);
          }
        }
        if (projectWorkspaceId) {
          await assertValidProjectWorkspace(companyId, issueData.projectId, projectWorkspaceId, tx);
        }
        if (executionWorkspaceId) {
          await assertValidExecutionWorkspace(companyId, issueData.projectId, executionWorkspaceId, tx);
        }
        if (isolatedWorkspacesEnabled && issueData.executionWorkspaceSettings !== undefined) {
          assertExplicitPinnedWorktreeIssueRunnable({
            projectId: issueData.projectId ?? null,
            projectWorkspaceId,
            executionWorkspaceId,
            executionWorkspacePreference,
            executionWorkspaceSettings: issueData.executionWorkspaceSettings,
          });
        }
        await beforeSideEffects?.(tx);
        // Identifier minting is delegated to allocateIdentifier(), which
        // dispatches on companies.identifier_provider. The paperclip-internal
        // path runs inside this same tx (atomic counter + insert); the
        // Linear path (Task 2.2 of the linear-id-unification plan) will hit
        // Linear's GraphQL before the issues insert, taking the identifier
        // back out-of-tx. For now every company stays on paperclip-source,
        // so behaviour is unchanged from before this refactor.
        const allocation = await allocateIdentifier({
          db: tx,
          companyId,
          title: issueData.title,
          description: issueData.description,
          linkedLinearIssue,
        });
        // Capture the Linear-side issue id as soon as allocation returns so
        // the outer compensating-delete handler can fire even if the issues
        // insert below throws (FK violation, status invariant, etc.).
        // Gated on createdLinearSideIssue: if the caller passed
        // linkedLinearIssue, the Linear issue pre-existed and a tx
        // rollback must NOT delete it. Paperclip-source allocations leave
        // externalIssueId undefined and are skipped here too.
        if (allocation.createdLinearSideIssue && allocation.externalIssueId) {
          createdLinearIssueId = allocation.externalIssueId;
        }
        const issueNumber = allocation.issueNumber;
        const identifier = allocation.identifier;
        const responsibleUserId = await resolveResponsibleUserIdForIssueCreate(tx, companyId, {
          explicitResponsibleUserId: issueData.responsibleUserId ?? null,
          createdByUserId: issueData.createdByUserId ?? null,
          parentId: issueData.parentId ?? null,
          originKind: issueData.originKind ?? "manual",
          originRunId: issueData.originRunId ?? null,
          actorRunId: actorRunId ?? null,
          actorResponsibleUserId: actorResponsibleUserId ?? null,
          trustExplicitResponsibleUserId: trustExplicitResponsibleUserId === true,
        });

        const values = {
          ...issueData,
          responsibleUserId,
          // BLO-43103: last writer wins over `...issueData`, so an explicit
          // assignee is echoed back unchanged and only a create with neither
          // column set is defaulted.
          ...(await resolveCreateIssueAssignee({
            assigneeAgentId: issueData.assigneeAgentId,
            assigneeUserId: issueData.assigneeUserId,
            createdByAgentId: issueData.createdByAgentId,
            responsibleUserId,
            originKind: issueData.originKind,
          }, async () => {
            const [company] = await tx
              .select({ defaultResponsibleUserId: companies.defaultResponsibleUserId })
              .from(companies)
              .where(eq(companies.id, companyId))
              .limit(1);
            return company?.defaultResponsibleUserId ?? null;
          })),
          requestDepth: clampIssueRequestDepth(issueData.requestDepth),
          originKind: issueData.originKind ?? "manual",
          goalId: resolveIssueGoalId({
            projectId: issueData.projectId,
            goalId: await assertIssueGoalId(tx, companyId, issueData.goalId),
            projectGoalId,
            defaultGoalId: defaultCompanyGoal?.id ?? null,
          }),
          ...(projectWorkspaceId ? { projectWorkspaceId } : {}),
          ...(executionWorkspaceId ? { executionWorkspaceId } : {}),
          ...(executionWorkspacePreference ? { executionWorkspacePreference } : {}),
          ...(executionWorkspaceSettings ? { executionWorkspaceSettings } : {}),
          companyId,
          issueNumber,
          identifier,
        } as typeof issues.$inferInsert;
        if (values.status === "in_progress" && !values.startedAt) {
          values.startedAt = new Date();
        }
        if (values.status === "done") {
          values.completedAt = new Date();
        }
        if (values.status === "cancelled") {
          values.cancelledAt = new Date();
        }
        Object.assign(
          values,
          buildInitialIssueMonitorFields({
            policy: normalizeIssueExecutionPolicy(issueData.executionPolicy ?? null),
            status: values.status ?? "backlog",
            assigneeAgentId: values.assigneeAgentId ?? null,
            assigneeUserId: values.assigneeUserId ?? null,
          }),
        );

        const [issue] = await tx.insert(issues).values(values).returning();

        // When the identifier was minted by Linear (companies.identifier_provider
        // = 'linear'), persist the link row in the same tx so the paperclip↔Linear
        // mapping is durably committed alongside the issue itself. If the issue
        // insert fails, the linear_issue_links row never appears and the Linear
        // counterpart created via createLinearIssue() becomes a dangling Linear
        // issue (no paperclip mirror). That's an accepted trade-off: at the
        // current write rates the rare error path is preferable to a more
        // complex compensating Linear-delete flow.
        if (allocation.source === "linear" && allocation.externalIssueId) {
          await tx.insert(linearIssueLinks).values({
            companyId,
            paperclipIssueId: issue.id,
            linearIssueId: allocation.externalIssueId,
            linearIdentifier: allocation.identifier,
          });
        } else if (linkedLinearIssue) {
          // Mirror-import into a paperclip-provider company: identifier
          // stays paperclip-internal but we still bind the cross-tracker
          // mapping so Linear-keyed lookups (`WHERE linear_identifier =
          // 'BLO-N'`) find the mirror. Without this branch, plugin sync
          // state would diverge from the host link table.
          await tx.insert(linearIssueLinks).values({
            companyId,
            paperclipIssueId: issue.id,
            linearIssueId: linkedLinearIssue.id,
            linearIdentifier: linkedLinearIssue.identifier,
          });
        }

        if (idempotencyKey) {
          await tx.insert(issueCreateIdempotencyKeys).values({
            companyId,
            idempotencyKey,
            issueId: issue.id,
          });
        }
        if (watchdog) {
          await upsertIssueWatchdogForIssue(tx, companyId, issue.id, {
            agentId: watchdog.agentId,
            instructions: watchdog.instructions,
            actor: {
              agentId: issueData.createdByAgentId ?? null,
              userId: issueData.createdByUserId ?? null,
              runId: watchdogActorRunId ?? null,
            },
          });
        }
        if (inputLabelIds) {
          await syncIssueLabels(issue.id, companyId, inputLabelIds, tx);
        }
        if (blockedByIssueIds !== undefined) {
          await syncBlockedByIssueIds(
            issue.id,
            companyId,
            blockedByIssueIds,
            {
              agentId: issueData.createdByAgentId ?? null,
              userId: issueData.createdByUserId ?? null,
            },
            tx,
          );
        }
        const [enriched] = await withIssueLabels(tx, [issue]);
        const [withRelations] = await withIssueRelationSummaries(companyId, [enriched], tx);
        return withRelations;
        });
      } catch (err) {
        // tx rolled back. If the allocator already created a Linear issue
        // (linear path), best-effort IssueDelete it so we don't leave a
        // dangling Linear issue with no paperclip counterpart. Swallow
        // cleanup errors — surfacing them would mask the real failure.
        if (createdLinearIssueId) {
          await deleteLinearIssueForCompany(db, companyId, createdLinearIssueId).catch(
            () => {
              // No logger handle here; the call site logs the original err
              // via the route layer. Cleanup failure is a known soft drop.
            },
          );
        }
        if (isAlertEscalationCoverDedupConflict(err)) {
          // BLO-15982: the partial unique index on (companyId, originKind,
          // originFingerprint) rejects a concurrent create for a dedup slot
          // another caller already claimed. Surface as a typed 409 so the
          // alertmanager plugin can distinguish "I lost the race" from a
          // real failure and attach itself to the winning cover instead.
          throw conflict("Alert escalation cover conflict", {
            companyId,
            originFingerprint: issueData.originFingerprint,
          });
        }
        if (isAlertmanagerAggregateCreationConflict(err)) {
          throw conflict("Alertmanager aggregate creation conflict", {
            companyId,
            originFingerprint: issueData.originFingerprint,
          });
        }
        throw err;
      }

      // BLO-20341: advisory repo-binding check. Deliberately runs *after* the
      // create tx has committed, so a failure here cannot roll back the issue,
      // and every error is swallowed — an advisory comment must never be able
      // to fail an issue create. Skipped for dedup replays, whose target issue
      // was already evaluated when it was really created.
      if (!deduplicatedIntoExistingIssue && createdIssue?.id) {
        try {
          const signal = await evaluateIssueRepoBinding({
            db,
            companyId,
            description: createdIssue.description,
            parentId: createdIssue.parentId,
            projectId: createdIssue.projectId,
            projectWorkspaceId: createdIssue.projectWorkspaceId,
            executionWorkspaceId: createdIssue.executionWorkspaceId,
          });
          if (signal) {
            await db
              .insert(issueComments)
              .values({
                companyId,
                issueId: createdIssue.id,
                authorType: "system",
                idempotencyKey: issueRepoBindingCommentIdempotencyKey(createdIssue.id),
                body: formatIssueRepoBindingComment(signal),
                presentation: {
                  kind: "system_notice",
                  tone: "warning",
                  title: "Possible repo binding mismatch",
                  detailsDefaultOpen: false,
                },
              })
              .onConflictDoNothing();
          }
        } catch (guardErr) {
          logger.warn(
            { err: guardErr, issueId: createdIssue.id, companyId },
            "issue repo binding guard failed",
          );
        }
      }
      return createdIssue;
    },

    /**
     * PEN-5876: the readable half. A compare-and-set tells a writer it lost;
     * only a history tells a later reader WHAT was lost and WHO wrote it.
     *
     * `createdByRunId` is the field that answers the second measured instance —
     * a write that landed and claimed nothing — where "did I lose?" was never
     * the open question and "whose text is this?" was.
     */
    listFieldRevisions: async (issueId: string, limit = 50) =>
      db
        .select({
          id: issueFieldRevisions.id,
          companyId: issueFieldRevisions.companyId,
          issueId: issueFieldRevisions.issueId,
          revisionNumber: issueFieldRevisions.revisionNumber,
          title: issueFieldRevisions.title,
          description: issueFieldRevisions.description,
          changeSummary: issueFieldRevisions.changeSummary,
          createdByAgentId: issueFieldRevisions.createdByAgentId,
          createdByUserId: issueFieldRevisions.createdByUserId,
          createdByRunId: issueFieldRevisions.createdByRunId,
          createdAt: issueFieldRevisions.createdAt,
        })
        .from(issueFieldRevisions)
        .where(eq(issueFieldRevisions.issueId, issueId))
        .orderBy(desc(issueFieldRevisions.revisionNumber))
        .limit(limit),

    update: async (
      id: string,
      data: Partial<typeof issues.$inferInsert> & {
        labelIds?: string[];
        blockedByIssueIds?: string[];
        actorAgentId?: string | null;
        actorUserId?: string | null;
        /**
         * PEN-5876: the run that authored this write, stamped onto any
         * `issue_field_revisions` row it produces. Attribution, not
         * authorization — nothing is gated on it.
         */
        actorRunId?: string | null;
        /**
         * BLO-18797: optimistic-concurrency guard. When set, the row must still
         * carry this status at write time or the update is rejected with 409.
         * Callers that authorized a mutation *because of* the row's current
         * status must pass it — the authorization check reads a snapshot loaded
         * by the route, and READ COMMITTED lets a concurrent writer (an
         * assignee checkout, say) land between that read and this write. The
         * status equality is repeated in the UPDATE's WHERE clause, not just
         * asserted against `existing`, because only the WHERE is re-evaluated
         * against the latest row version when the statement blocks on a
         * concurrent transaction.
         */
        expectedCurrentStatus?: string;
        /**
         * BLO-18797: the same optimistic-concurrency guard for the assignee.
         * `allow_manager_chain` is granted *because* the row's assignee is a
         * report of the actor, so the assignee is an authorization-relevant
         * snapshot field exactly like the status: a reassignment that lands
         * between the route's read and this write would leave the actor
         * clearing an unrelated agent's blockers under a grant that no longer
         * holds. Pinned in the UPDATE's WHERE clause for the same reason as
         * the status — only the WHERE is re-evaluated against the latest row
         * version when the statement blocks on a concurrent transaction.
         */
        expectedCurrentAssigneeAgentId?: string | null;
        /**
         * BLO-22909: refuse the write if the issue still has unresolved
         * blockers *at write time*.
         *
         * Unlike the two `expectedCurrent*` guards above this is not a column
         * equality, so it cannot ride along in the UPDATE's WHERE clause — the
         * predicate lives in `issue_relations` joined to the blockers' own
         * statuses. It is instead re-evaluated inside `runUpdate`'s transaction
         * *after* the locks below, which is what makes it atomic with the
         * `syncBlockedByIssueIds` clear that follows:
         *
         *   - `lockIssueParentMutationCompany` is a company-scoped advisory
         *     xact lock taken on every `blockedByIssueIds` write, so any
         *     concurrent transaction adding a blocker edge through this same
         *     service is serialized against us rather than interleaving.
         *   - `SELECT … FOR UPDATE` then pins the issue row itself.
         *
         * Callers that authorized a mutation *because* the row had no live
         * blockers must pass this. The delegate-recovery unpark
         * (`blocked` -> `todo` + `blockedByIssueIds: []`) is the motivating
         * case: its patch shape mandates the empty array and then applies it,
         * so a blocker inserted after the route's readiness read but before
         * this write would be silently deleted — the same data-loss class as
         * BLO-20385, narrowed to an interleaving. Neither `expectedCurrentStatus`
         * nor `expectedCurrentAssigneeAgentId` catches it, because adding an
         * edge changes neither status nor assignee.
         *
         * Forces the company graph lock on its own, so the guard stays atomic
         * even for a caller that sets it without `blockedByIssueIds`.
         */
        expectedNoUnresolvedBlockers?: boolean;
        /**
         * BLO-22876 review: the manager-chain reroute grant is conditioned on the
         * current assignee being *non-invokable*. Unlike the guard above, that
         * fact lives in `agents`, not `issues`, so no WHERE clause on the target
         * row can pin it — the route's `agentsSvc.getById()` read and this write
         * would otherwise straddle a `paused -> running` resume and let a manager
         * reassign or cancel an issue held by a live report.
         *
         * Set to re-read the assignee's row inside this transaction under
         * `FOR SHARE` and 409 if it has become invokable. The lock is what makes
         * this a write-time snapshot: a concurrent resume either commits first
         * (we read the new status and reject) or blocks until we commit (the row
         * was still non-invokable for the whole write).
         */
        expectedCurrentAssigneeAgentNonInvokable?: boolean;
        /**
         * Pins run ownership that authorized a current-run agent mutation. A force
         * release and checkout transfer can leave status/execution JSON unchanged
         * while replacing the owning run; stale output from the former owner must
         * not patch the newly owned issue.
         */
        expectedCurrentCheckoutRunId?: string | null;
        expectedCurrentExecutionRunId?: string | null;
        /**
         * PEN-5876: compare-and-set over the scalar text field set (`title` +
         * `description`). The caller passes the `latestFieldRevisionId` it read;
         * if anyone has written either field since, the update is refused 409
         * `stale_base_revision` instead of silently overwriting them.
         *
         * Unlike the pins above this is NOT an authorization snapshot — it is a
         * lost-update guard a caller opts into, and it is keyed on THE DATA
         * ("has this field moved since I read it?") rather than on who holds a
         * lock. That is deliberate: the issue checkout lock excludes nothing at
         * the field-write layer, and in the incident this was filed from the
         * lock HOLDER is the party whose content was destroyed, so a
         * holder-keyed refusal is one-sided and catches only one ordering.
         *
         * Repeated in the UPDATE's WHERE clause for the same reason as the
         * others: only the WHERE is re-evaluated against the latest row version
         * when the statement blocks on a concurrent transaction, so a snapshot
         * comparison alone would leave the very window this guards.
         *
         * ⛔ `null` is MEANINGFUL and distinct from omission: it asserts "this
         * row has no revision yet", which is the state EVERY row predating this
         * feature is in. Without it no legacy row could protect its FIRST edit
         * — any uuid is stale by construction against a NULL pointer — so two
         * runs that both read a never-revised row could only write unguarded,
         * which is the exact lost update this was filed for.
         * `paperclipUpsertIssueDocument` already takes `null` for the same "no
         * revision yet" case; matching it is what "do not invent a second
         * shape" means here. (Ally review of #3509.)
         */
        expectedCurrentFieldRevisionId?: string | null;
        /**
         * Pins the execution-stage snapshot that authorized a decision. A
         * concurrent decision or stage advance must not be overwritten by a
         * former participant acting on stale route state.
         */
        expectedCurrentExecutionState?: Record<string, unknown> | null;
        /** Pins the policy from which an execution-stage transition was derived. */
        expectedCurrentExecutionPolicy?: Record<string, unknown> | null;
        /**
         * BLO-27572: suppress the scheduler-side failure heartbeat that a
         * routine-execution cancellation otherwise leaves on the routine's alert
         * surface. Set by exactly one caller —
         * `cancelDuplicateSuppressedRoutineExecutionIssue` — where the window is
         * NOT dark: the issue was cancelled because another open execution issue
         * already owns the dispatch lock and is doing the work. A receipt there
         * would manufacture a false dark-window alarm.
         *
         * Explicit rather than inferred, matching the per-branch suppression the
         * strand-time path already uses: silence is the dangerous default in this
         * subsystem, so every instance of it should be a decision someone wrote
         * down, not a fall-through.
         */
        suppressRoutineSchedulerFailureHeartbeat?: boolean;
        /**
         * BLO-27912: record or clear a deliberate-park disposition. The four `parked_*`
         * columns are server-owned and derived here rather than accepted flat, for the
         * same reason the `monitor_*` columns are derived from `executionPolicy.monitor`:
         * `parkedByAgentId` must be stamped from the actor and `parkedAt` from the server
         * clock, so a caller cannot forge either.
         *
         *   object  -> park (all four set)
         *   null    -> un-park (all four cleared)
         *   absent  -> leave the park exactly as it is
         */
        parkedDisposition?: IssueParkedDispositionInput | null;
        /**
         * Fencing generation the caller must still hold for this update to
         * apply. Set only by the plugin RPC host, which resolves the namespace
         * from the authenticated plugin. Unlike the `expectedCurrent*`
         * preconditions above — which compare against a snapshot read before
         * the transaction — this is checked under a share lock held to commit,
         * so a steal cannot interleave between the check and the write. See
         * `plugin-fencing.ts`.
         */
        fencingPrecondition?: ResolvedPluginFencingPrecondition | null;
      },
      dbOrTx: any = db,
    ) => {
      const existing = await dbOrTx
        .select()
        .from(issues)
        .where(eq(issues.id, id))
        .then((rows: Array<typeof issues.$inferSelect>) => rows[0] ?? null);
      if (!existing) return null;

      const {
        labelIds: nextLabelIds,
        blockedByIssueIds,
        actorAgentId,
        actorUserId,
        actorRunId,
        expectedCurrentStatus,
        expectedCurrentAssigneeAgentId,
        expectedNoUnresolvedBlockers,
        expectedCurrentAssigneeAgentNonInvokable,
        expectedCurrentCheckoutRunId,
        expectedCurrentExecutionRunId,
        expectedCurrentFieldRevisionId,
        expectedCurrentExecutionState,
        expectedCurrentExecutionPolicy,
        suppressRoutineSchedulerFailureHeartbeat,
        parkedDisposition,
        fencingPrecondition,
        ...issueData
      } = data;

      // BLO-27572: set inside `runUpdate` under the row lock, consumed after the
      // transaction commits. Declared out here so the deferred post can see it.
      // Read through the accessor rather than directly: the variable is only ever
      // assigned from inside `runUpdate`, so control-flow analysis still has it
      // narrowed to `null` at the read site and would type its fields as `never`.
      let pendingRoutineCancellationReceipt: PendingRoutineCancellationReceipt = null;
      const readPendingRoutineCancellationReceipt = (): PendingRoutineCancellationReceipt =>
        pendingRoutineCancellationReceipt;

      if (expectedCurrentStatus !== undefined && existing.status !== expectedCurrentStatus) {
        throw conflict("Issue status changed before the update could be applied", {
          issueId: id,
          expectedStatus: expectedCurrentStatus,
          currentStatus: existing.status,
        });
      }
      if (
        expectedCurrentAssigneeAgentId !== undefined &&
        existing.assigneeAgentId !== expectedCurrentAssigneeAgentId
      ) {
        throw conflict("Issue assignee changed before the update could be applied", {
          issueId: id,
          expectedAssigneeAgentId: expectedCurrentAssigneeAgentId,
          currentAssigneeAgentId: existing.assigneeAgentId,
        });
      }
      if (
        expectedCurrentCheckoutRunId !== undefined &&
        existing.checkoutRunId !== expectedCurrentCheckoutRunId
      ) {
        throw conflict("Issue checkout owner changed before the update could be applied", {
          issueId: id,
          expectedCheckoutRunId: expectedCurrentCheckoutRunId,
          currentCheckoutRunId: existing.checkoutRunId,
        });
      }
      if (
        expectedCurrentExecutionRunId !== undefined &&
        existing.executionRunId !== expectedCurrentExecutionRunId
      ) {
        throw conflict("Issue execution owner changed before the update could be applied", {
          issueId: id,
          expectedExecutionRunId: expectedCurrentExecutionRunId,
          currentExecutionRunId: existing.executionRunId,
        });
      }
      if (
        expectedCurrentFieldRevisionId !== undefined &&
        existing.latestFieldRevisionId !== expectedCurrentFieldRevisionId
      ) {
        // PEN-5876. The details carry the current revision so the caller can
        // re-read, rebase its edit and retry without a second round trip —
        // "write, and be told you lost" is the whole point of the primitive.
        throw conflict("Issue title/description changed before the update could be applied", {
          code: "stale_base_revision",
          issueId: id,
          expectedRevisionId: expectedCurrentFieldRevisionId,
          latestRevisionId: existing.latestFieldRevisionId,
          latestRevisionNumber: existing.latestFieldRevisionNumber,
        });
      }
      if (
        expectedCurrentExecutionState !== undefined &&
        JSON.stringify(existing.executionState ?? null) !== JSON.stringify(expectedCurrentExecutionState)
      ) {
        throw conflict("Issue execution stage changed before the decision could be applied", {
          issueId: id,
        });
      }
      if (
        expectedCurrentExecutionPolicy !== undefined &&
        JSON.stringify(existing.executionPolicy ?? null) !== JSON.stringify(expectedCurrentExecutionPolicy)
      ) {
        throw conflict("Issue execution policy changed before the decision could be applied", {
          issueId: id,
        });
      }
      const experimental = (await instanceSettingsOn(dbOrTx)).experimental;
      const isolatedWorkspacesEnabled = experimental.enableIsolatedWorkspaces;
      if (!isolatedWorkspacesEnabled) {
        delete issueData.executionWorkspaceId;
        delete issueData.executionWorkspacePreference;
        delete issueData.executionWorkspaceSettings;
      }

      if (issueData.status) {
        assertTransition(existing.status, issueData.status);
      }

      // Labels the issue will HAVE once this patch lands. Both gates below run
      // before `runUpdate`'s transaction, and `syncIssueLabels` runs inside it,
      // so a combined `{ status: "in_review", labelIds: [frontend] }` on an
      // unlabeled issue would otherwise be judged under the unlabeled fallback
      // and only then acquire the stricter frontend policy — recording a
      // pass/warn against a policy the issue no longer has, and letting a
      // single call sidestep the requirements its new labels demand.
      // (BLO-19047 review)
      const effectiveLabelNames =
        nextLabelIds === undefined
          ? null
          : await resolveLabelNames(dbOrTx, existing.companyId, nextLabelIds);

      // Done-execution gate (narrated-completion hardening, instance flag
      // `enableDoneExecutionGate`, default off). Blocks an agent self-marking
      // an issue `done` when no real execution run ever occurred, no pr-link
      // evidence was recorded, and no run-attributed durable artifact exists —
      // the failure mode where agents post "## Done" via the board API without
      // shipping code. Never gates human actors. See done-gate.ts.
      //
      // Both expensive lookups (the evidence refresh and the durable-artifact
      // query) run ONLY once the cheap checks have already decided to block, so
      // the ordinary update path is unaffected. `hasDurableArtifactEvidence:
      // false` in the pre-check is what makes that laziness correct: it can
      // only cause us to look harder, never to skip a block.
      let doneTransitionEvidenceVerdict: Awaited<ReturnType<typeof runEvidenceGate>> | null = null;
      let doneGateEvidenceVerdict = existing.lastEvidenceVerdict;
      let doneGateNeedsDurableArtifactCheck = false;
      let doneGateHasVerifiedCommitEvidence = false;
      const doneGateInput = {
        fromStatus: existing.status,
        toStatus: issueData.status,
        existingCheckoutRunId: existing.checkoutRunId,
        lastEvidenceVerdict: doneGateEvidenceVerdict,
        isAgentActor: actorAgentId != null,
        hasDurableArtifactEvidence: false,
        hasVerifiedCommitEvidence: false,
      };
      if (experimental.enableDoneExecutionGate && shouldBlockNarratedDone(doneGateInput)) {
        try {
          doneTransitionEvidenceVerdict = await runEvidenceGate(
            (issueId, now) => fetchEvidenceForIssue(
              dbOrTx,
              issueId,
              issueData.description !== undefined ? issueData.description : existing.description,
              existing.description,
              now,
              effectiveLabelNames,
              existing.identifier,
            ),
            id,
            new Date(),
            githubTruthProbe,
            { unlabeledTruthBlock: loadConfig().evidenceGateUnlabeledTruthBlock },
          );
          doneGateEvidenceVerdict = doneTransitionEvidenceVerdict;
          const commitEvidence = doneTransitionEvidenceVerdict.commitEvidence ?? [];
          if (commitEvidence.length > 0) {
            const commitResults = await Promise.all(
              commitEvidence.map((ref) => githubHasCommitEvidence(ref)),
            );
            doneGateHasVerifiedCommitEvidence = commitResults.some(
              (result) => "found" in result && result.found === true,
            );
            if (!doneGateHasVerifiedCommitEvidence) {
              const unavailable = commitResults.find((result) => "error" in result);
              if (unavailable && "error" in unavailable) {
                throw new HttpError(503, "Done-gate commit evidence verification unavailable", {
                  reason: unavailable.error,
                  issueId: id,
                  retryable: true,
                });
              }
            }
          }
        } catch (err) {
          if (err instanceof HttpError) throw err;
          logger.warn(
            {
              issueId: id,
              err: err instanceof Error ? err.message : String(err),
            },
            "done-execution gate: evidence refresh failed; preserving block posture",
          );
        }
        doneGateNeedsDurableArtifactCheck = shouldBlockNarratedDone({
          fromStatus: existing.status,
          toStatus: issueData.status,
          existingCheckoutRunId: existing.checkoutRunId,
          lastEvidenceVerdict: doneGateEvidenceVerdict,
          isAgentActor: actorAgentId != null,
          hasDurableArtifactEvidence: false,
          hasVerifiedCommitEvidence: doneGateHasVerifiedCommitEvidence,
        });
      }

      // PEN-5876: did this write touch the guarded scalar text field set?
      // Keyed on the KEY being present rather than on the value differing:
      // a caller that re-sends identical text still performed a write, and a
      // history that silently drops no-op writes cannot be used to reason
      // about who wrote when.
      const touchesGuardedFieldSet =
        issueData.title !== undefined || issueData.description !== undefined;
      const patch: Partial<typeof issues.$inferInsert> = {
        ...issueData,
        updatedAt: new Date(),
      };
      // An explicit status write means a run (or a human) decided where this
      // issue belongs, so there is no longer a checkout promotion to undo. Drop
      // the restore marker and the automatic reset in
      // `restoreCheckoutPromotedStatus` becomes a no-op — including for a
      // deliberate write of `in_progress`, which must survive the run that set
      // it. See BLO-20649.
      if (issueData.status && issueData.checkoutRestoreStatus === undefined) {
        patch.checkoutRestoreStatus = null;
      }
      if (doneTransitionEvidenceVerdict) {
        patch.lastEvidenceVerdict = doneTransitionEvidenceVerdict;
        patch.lastEvidenceVerdictEvaluatedAt = new Date(doneTransitionEvidenceVerdict.evaluatedAt);
      }
      if (issueData.requestDepth !== undefined) {
        patch.requestDepth = clampIssueRequestDepth(issueData.requestDepth);
      }
      // BLO-27912: derive the four server-owned park columns. Mirrors the monitor
      // derivation in issue-execution-policy.ts: an object arms, an explicit `null`
      // clears, and an absent key touches nothing. All four move together so a row can
      // never carry a deadline with no reason, or a reason with no deadline — the
      // liveness classifier keys suppression on `parkedUntil` alone, so a half-written
      // park would suppress without stating why.
      if (parkedDisposition !== undefined) {
        if (parkedDisposition === null) {
          patch.parkedUntil = null;
          patch.parkedReason = null;
          patch.parkedByAgentId = null;
          patch.parkedAt = null;
        } else {
          patch.parkedUntil = new Date(parkedDisposition.until);
          patch.parkedReason = parkedDisposition.reason;
          patch.parkedByAgentId = actorAgentId ?? null;
          patch.parkedAt = new Date();
        }
        // PEN-4420: re-arm the park's release edge on BOTH arms. A park fires exactly one
        // expiry wake, marked by `parkedWakeFiredAt`; this reset is what scopes that
        // marker to the CURRENT park rather than to the row. Cleared on the un-park arm
        // too: the marker describes a park, and once there is no park there is nothing
        // for it to describe. The sweep carries an independent
        // `parkedWakeFiredAt < parkedAt` backstop so a future writer that forgets this
        // line degrades to a late wake rather than to permanent silence.
        //
        // ⚠️ PEN-4894 corrected the rationale this comment used to give. It said a
        // surviving marker would make the park "silently one-shot per row instead of per
        // park". That is NOT true as written: the re-park arm above restamps `parkedAt`
        // to now, so a surviving older marker satisfies the sweep's
        // `parkedWakeFiredAt < parkedAt` arm and the edge stays armed. The two guards are
        // redundant for THIS writer and independent only against a different writer's
        // bug. The reset is still correct -- it is the primary guard, and the backstop is
        // deliberately not load-bearing (migration 0262's header: it exists to survive "a
        // future writer that forgets the reset"). Do not delete this line on the strength
        // of the backstop; that would promote the thing meant to CATCH the bug into the
        // thing that must not HAVE it.
        //
        // This line is also why `parkedWakeFiredAt` is not an audit record of park wakes:
        // a park wake that works dispatches a run, and that run routinely re-parks the
        // row, landing here and erasing the stamp the sweep just wrote. Correct for a
        // claim marker, wrong for anyone asking the row "did park wakes fire?" -- which
        // is a question for `agent_wakeup_requests`. Preserving the stamp across a
        // re-park was considered and declined; the reasoning, the measurement and the
        // reader-facing guidance all live in `runbooks/deliberate-park-release-edge.md`
        // and the module doc of `services/issue-park-expiry.ts`, not restated here.
        patch.parkedWakeFiredAt = null;
        // PEN-6556: re-arm the park's HANDOFF edge on both arms too, for exactly the
        // reasons above — the marker describes a park, not a row, so a re-park owes a
        // fresh handoff and an un-park leaves nothing for it to describe. Kept beside its
        // sibling rather than folded into it because the two edges are independent: a
        // park can fire its release wake and never need a handoff (the ordinary case), or
        // be handed off having never fired one (the `cancelled` case this exists for).
        patch.parkedRecoveryEmittedAt = null;
      }

      const nextAssigneeAgentId =
        issueData.assigneeAgentId !== undefined ? issueData.assigneeAgentId : existing.assigneeAgentId;
      const nextAssigneeUserId =
        issueData.assigneeUserId !== undefined ? issueData.assigneeUserId : existing.assigneeUserId;

      if (nextAssigneeAgentId && nextAssigneeUserId) {
        throw unprocessable("Issue can only have one assignee");
      }
      if (patch.status === "in_progress" && !nextAssigneeAgentId && !nextAssigneeUserId) {
        throw unprocessable("in_progress issues require an assignee");
      }
      const shouldValidateNextAssignee =
        Boolean(nextAssigneeAgentId) &&
        (issueData.assigneeAgentId !== undefined || patch.status === "in_progress");
      if (shouldValidateNextAssignee) {
        await assertAssignableAgent(dbOrTx as Db, existing.companyId, nextAssigneeAgentId, { kind: "work" });
      }
      if (issueData.assigneeUserId) {
        await assertAssignableUser(existing.companyId, issueData.assigneeUserId);
      }
      if (issueData.executionWorkspaceSettings !== undefined) {
        const nextExecutionWorkspaceSettings = parseIssueExecutionWorkspaceSettings(
          issueData.executionWorkspaceSettings,
        );
        patch.executionWorkspaceSettings = nextExecutionWorkspaceSettings
          ? { ...nextExecutionWorkspaceSettings }
          : null;
      } else if (
        issueData.executionWorkspacePreference === "isolated_workspace" ||
        issueData.executionWorkspacePreference === "shared_workspace" ||
        issueData.executionWorkspacePreference === "operator_branch" ||
        issueData.executionWorkspacePreference === "agent_default"
      ) {
        // BLO-55927: runs resolve their mode from `executionWorkspaceSettings.mode`, never from the
        // preference, so a preference-only PATCH left an inherited `shared_workspace` mode in force.
        patch.executionWorkspaceSettings = {
          ...((existing.executionWorkspaceSettings as Record<string, unknown> | null) ?? {}),
          mode: issueData.executionWorkspacePreference,
        };
      }

      applyStatusSideEffects(issueData.status, patch);

      // Evaluation failures remain fail-open, but a computed block verdict
      // rejects every new transition to in_review.
      //
      // The gate re-evaluates on EVERY patch that carries `status: "in_review"`,
      // including in_review → in_review. It used to be transition-only, which
      // silently froze `lastEvidenceVerdict` at its first evaluation: an agent
      // following the documented remediation loop ("add the missing evidence,
      // comment again, re-send in_review") got a 200 with an unchanged stale
      // verdict and no way to tell "gate ran and still fails" from "gate never
      // ran" — the same silent-no-op class as BLO-18790. (BLO-19047)
      //
      // Only a real transition INTO in_review can throw. A re-evaluation on an
      // already-in_review issue refreshes the recorded verdict but never
      // rejects the patch, so unrelated edits (labels, description, assignee)
      // to an in_review issue cannot start failing with a 422.
      const shouldRunInReviewEvidenceGate =
        issueData.status === "in_review" ||
        (nextLabelIds !== undefined && existing.status === "in_review");
      if (shouldRunInReviewEvidenceGate) {
        const isInReviewTransition = issueData.status === "in_review" && existing.status !== "in_review";
        let inReviewVerdict: Awaited<ReturnType<typeof runEvidenceGate>> | null = null;
        try {
          const verdict = await runEvidenceGate(
            (issueId, now) => fetchEvidenceForIssue(
              dbOrTx,
              issueId,
              issueData.description !== undefined ? issueData.description : existing.description,
              existing.description,
              now,
              effectiveLabelNames,
              existing.identifier,
            ),
            id,
            new Date(),
            githubTruthProbe,
            { unlabeledTruthBlock: loadConfig().evidenceGateUnlabeledTruthBlock },
          );
          inReviewVerdict = verdict;
          patch.lastEvidenceVerdict = isInReviewTransition
            ? verdict
            : preserveDurableLandingEvidence(verdict, existing.lastEvidenceVerdict);
          patch.lastEvidenceVerdictEvaluatedAt = new Date(verdict.evaluatedAt);
          logger.info(
            {
              issueId: id,
              companyId: existing.companyId,
              verdict: verdict.verdict,
              missing: verdict.missing,
              evidenceFound: verdict.evidenceFound,
              unlabeledFallback: verdict.unlabeledFallback,
              diagnostics: verdict.diagnostics,
              overridden: verdict.overridden,
              overrideReason: verdict.overrideReason,
              inReviewTransition: isInReviewTransition,
            },
            `evidence-gate: ${verdict.verdict} on ${
              isInReviewTransition ? "in_review transition" : "in_review re-evaluation"
            }`,
          );
        } catch (err) {
          logger.warn(
            {
              issueId: id,
              err,
            },
            "evidence-gate: evaluation failed; proceeding without verdict",
          );
        }

        if (isInReviewTransition && inReviewVerdict?.verdict === "block") {
          throw unprocessable("missing-evidence", {
            code: "missing-evidence",
            missing: inReviewVerdict.missing,
          });
        }

      }

      if (issueData.status && issueData.status !== "done") {
        patch.completedAt = null;
      }
      if (issueData.status && issueData.status !== "cancelled") {
        patch.cancelledAt = null;
      }
      if (issueData.status && issueData.status !== "in_progress") {
        patch.checkoutRunId = null;
        patch.executionRunId = null;
        patch.executionAgentNameKey = null;
        patch.executionLockedAt = null;
      }
      if (
        (issueData.assigneeAgentId !== undefined && issueData.assigneeAgentId !== existing.assigneeAgentId) ||
        (issueData.assigneeUserId !== undefined && issueData.assigneeUserId !== existing.assigneeUserId)
      ) {
        patch.checkoutRunId = null;
        patch.executionRunId = null;
        patch.executionAgentNameKey = null;
        patch.executionLockedAt = null;
      }

      const runUpdate = async (tx: any) => {
        // Before any row or advisory lock below: a caller that has already lost
        // its fence is rejected without contending for them, and the share lock
        // this takes is held to commit, so a steal cannot land between here and
        // the UPDATE.
        await assertPluginFencingGeneration(tx, fencingPrecondition);
        // Parent and blocker edges share issue rows. Take one company-scoped graph
        // lock before either path starts row-level locks, so combined parent/blocker
        // patches cannot invert against blocker-only patches.
        if (issueData.parentId !== undefined || blockedByIssueIds !== undefined || expectedNoUnresolvedBlockers) {
          await lockIssueParentMutationCompany(existing.companyId, tx);
        }
        if (blockedByIssueIds !== undefined) {
          await lockIssueBlockerRelations(tx, existing.companyId, id);
          await lockBlockedByIssueRowsForUpdate(id, existing.companyId, blockedByIssueIds, tx);
        } else if (patch.status === "in_progress") {
          await lockIssueBlockerRelations(tx, existing.companyId, id);
          const currentBlockerIssueIds = await tx
            .select({ id: issueRelations.issueId })
            .from(issueRelations)
            .where(
              and(
                eq(issueRelations.companyId, existing.companyId),
                eq(issueRelations.relatedIssueId, id),
                eq(issueRelations.type, "blocks"),
              ),
            )
            .then((rows: Array<{ id: string }>) => rows.map((row) => row.id));
          await lockBlockedByIssueRowsForUpdate(id, existing.companyId, currentBlockerIssueIds, tx);
        }
        if (issueData.parentId !== undefined) {
          await assertValidIssueParent(existing.companyId, id, issueData.parentId, tx);
        }
        await tx.execute(
          sql`SELECT ${issues.id} FROM ${issues}
              WHERE ${eq(issues.id, id)}
              FOR UPDATE`,
        );
        const lockedExisting = await tx
          .select()
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows: Array<typeof issues.$inferSelect>) => rows[0] ?? null);
        if (!lockedExisting) return null;

        // BLO-22909: the unresolved-blocker precondition. Deliberately here —
        // after the company advisory lock and the row `FOR UPDATE` above, and
        // in the same transaction as the `syncBlockedByIssueIds` clear further
        // down — so the readiness the caller authorized against and the edges
        // this write deletes are the same snapshot.
        //
        // The route-level pre-check (BLO-20385) reads readiness on its own
        // connection well before this point and cannot be made atomic there;
        // it stays as a cheap fast-path that fails the common case early with
        // the same `reason`. This is the authoritative one. Both emit the
        // settled `delegate_recovery_unresolved_blockers` shape, so a caller
        // cannot tell which arm refused and does not need to.
        //
        // Terminal blockers stay resolved: `listIssueDependencyReadinessMap`
        // counts a `done` blocker as resolved (subject to the workspace-finalize
        // barrier) and a `cancelled` one as unresolved, and clearing genuinely
        // stale `done` edges is the whole point of the recovery patch, so it
        // must keep succeeding.
        if (expectedNoUnresolvedBlockers) {
          const readinessMap = await listIssueDependencyReadinessMap(tx, lockedExisting.companyId, [id]);
          const readiness = readinessMap.get(id) ?? createIssueDependencyReadiness(id);
          if (readiness.unresolvedBlockerCount > 0) {
            // BLO-20385: `unresolvedBlockerCount` conflates two causes with
            // OPPOSITE remedies, and the payload used to emit neither the
            // discriminator nor a message that distinguished them:
            //
            //   a) a genuinely live blocker (not `done`, or `cancelled`) — the
            //      edge is real, the refusal is the guard working, do not retry;
            //   b) a `done` blocker still behind the workspace-finalize barrier
            //      — the blocker IS finished, the unpark is legitimate, and what
            //      is wedged is an unfinalized workspace somewhere else.
            //
            // The old message asserted (a) unconditionally ("would delete live
            // dependency edges"), which is factually wrong in case (b) where
            // every edge points at a `done` issue. Three agents across two lanes
            // mis-diagnosed a (b) refusal as a stale denormalized count or as an
            // edge-existence read, and the "mechanism not established" reading
            // propagated into the fleet instruction bundles. `readiness` has
            // carried `pendingFinalizeBlockerIssueIds` all along — emit it, and
            // say which case this is.
            const pendingFinalizeBlockerIssueIds = readiness.pendingFinalizeBlockerIssueIds;
            throw conflict(
              pendingFinalizeBlockerIssueIds.length === readiness.unresolvedBlockerCount
                ? "Cannot unpark an issue whose blockers are all done but still behind the workspace-finalize barrier: this patch shape clears blockedByIssueIds, and the barrier may still lift. The blockers are not live — see pendingFinalizeBlockerIssueIds"
                : "Cannot unpark an issue that still has unresolved blockers: this patch shape clears blockedByIssueIds and would delete live dependency edges",
              {
                issueId: id,
                reason: "delegate_recovery_unresolved_blockers",
                unresolvedBlockerCount: readiness.unresolvedBlockerCount,
                unresolvedBlockerIssueIds: readiness.unresolvedBlockerIssueIds,
                pendingFinalizeBlockerIssueIds,
              },
            );
          }
        }

        // BLO-22876 review: close the invokability time-of-check/time-of-use gap.
        // The caller's authorization rested on the assignee being non-invokable,
        // read outside this transaction. Re-read it here under `FOR SHARE`, which
        // both serializes against a concurrent `paused -> running` resume and
        // holds that row until we commit, so the status we authorize on is the
        // status in force for the whole write.
        if (expectedCurrentAssigneeAgentNonInvokable) {
          const assigneeAgentId = lockedExisting.assigneeAgentId;
          if (!assigneeAgentId) {
            throw conflict("Issue assignee changed before the update could be applied", {
              issueId: id,
              currentAssigneeAgentId: null,
            });
          }
          await tx.execute(
            sql`SELECT ${agents.id} FROM ${agents}
                WHERE ${eq(agents.id, assigneeAgentId)}
                FOR SHARE`,
          );
          const lockedAssignee = await tx
            .select({ id: agents.id, companyId: agents.companyId, status: agents.status })
            .from(agents)
            .where(eq(agents.id, assigneeAgentId))
            .then((rows: Array<{ id: string; companyId: string; status: string }>) => rows[0] ?? null);
          if (
            !lockedAssignee ||
            lockedAssignee.companyId !== lockedExisting.companyId ||
            isAgentStatusInvokable(lockedAssignee.status)
          ) {
            throw conflict(
              "Issue assignee became execution-eligible before the update could be applied",
              {
                issueId: id,
                assigneeAgentId,
                currentAssigneeAgentStatus: lockedAssignee?.status ?? null,
              },
            );
          }
        }

        let nextProjectId = issueData.projectId !== undefined
          ? issueData.projectId
          : lockedExisting.projectId;
        const nextProjectWorkspaceId =
          issueData.projectWorkspaceId !== undefined
            ? issueData.projectWorkspaceId
            : lockedExisting.projectWorkspaceId;
        const nextExecutionWorkspaceId =
          issueData.executionWorkspaceId !== undefined
            ? issueData.executionWorkspaceId
            : lockedExisting.executionWorkspaceId;
        const nextExecutionWorkspacePreference =
          issueData.executionWorkspacePreference !== undefined
            ? issueData.executionWorkspacePreference
            : lockedExisting.executionWorkspacePreference;
        const nextExecutionWorkspaceSettings =
          issueData.executionWorkspaceSettings !== undefined
            ? parseIssueExecutionWorkspaceSettings(issueData.executionWorkspaceSettings)
            : parseIssueExecutionWorkspaceSettings(lockedExisting.executionWorkspaceSettings);
        let validatedProjectWorkspace: { projectId: string } | null = null;
        let validatedExecutionWorkspace: { projectId: string } | null = null;
        if (!nextProjectId && nextProjectWorkspaceId) {
          const workspace = await assertValidProjectWorkspace(
            lockedExisting.companyId,
            null,
            nextProjectWorkspaceId,
            tx,
          );
          validatedProjectWorkspace = workspace;
          nextProjectId = workspace.projectId;
          patch.projectId = workspace.projectId;
        }
        if (!nextProjectId && nextExecutionWorkspaceId) {
          const workspace = await assertValidExecutionWorkspace(
            lockedExisting.companyId,
            null,
            nextExecutionWorkspaceId,
            tx,
          );
          validatedExecutionWorkspace = workspace;
          nextProjectId = workspace.projectId;
          patch.projectId = workspace.projectId;
        }
        if (nextProjectWorkspaceId) {
          if (!validatedProjectWorkspace) {
            await assertValidProjectWorkspace(lockedExisting.companyId, nextProjectId, nextProjectWorkspaceId, tx);
          }
        }
        if (nextExecutionWorkspaceId) {
          if (!validatedExecutionWorkspace) {
            await assertValidExecutionWorkspace(lockedExisting.companyId, nextProjectId, nextExecutionWorkspaceId, tx);
          }
        }
        if (isolatedWorkspacesEnabled && issueData.executionWorkspaceSettings !== undefined) {
          assertExplicitPinnedWorktreeIssueRunnable({
            projectId: nextProjectId ?? null,
            projectWorkspaceId: nextProjectWorkspaceId ?? null,
            executionWorkspaceId: nextExecutionWorkspaceId ?? null,
            executionWorkspacePreference: nextExecutionWorkspacePreference ?? null,
            executionWorkspaceSettings: issueData.executionWorkspaceSettings,
          });
        }
        if (issueData.projectId !== undefined || patch.projectId !== undefined) {
          await assertValidIssueProject(lockedExisting.companyId, nextProjectId, tx);
        }
        if (
          issueData.milestoneId !== undefined ||
          issueData.projectId !== undefined ||
          patch.projectId !== undefined
        ) {
          await assertValidIssueMilestone(
            lockedExisting.companyId,
            nextProjectId,
            issueData.milestoneId !== undefined ? issueData.milestoneId : lockedExisting.milestoneId,
            tx,
          );
        }

        const defaultCompanyGoal = await getDefaultCompanyGoal(tx, lockedExisting.companyId);
        const projectIdForGoalFallback =
          issueData.projectId !== undefined || patch.projectId !== undefined ? nextProjectId : undefined;
        const [currentProjectGoalId, nextProjectGoalId] = await Promise.all([
          getProjectStoredGoalId(tx, lockedExisting.companyId, lockedExisting.projectId),
          getProjectDefaultGoalId(
            tx,
            lockedExisting.companyId,
            projectIdForGoalFallback !== undefined ? projectIdForGoalFallback : lockedExisting.projectId,
          ),
        ]);

        patch.goalId = resolveNextIssueGoalId({
          currentProjectId: lockedExisting.projectId,
          currentGoalId: lockedExisting.goalId,
          currentProjectGoalId,
          projectId: projectIdForGoalFallback,
          goalId: await assertIssueGoalId(tx, lockedExisting.companyId, issueData.goalId, lockedExisting.goalId),
          projectGoalId: nextProjectGoalId,
          defaultGoalId: defaultCompanyGoal?.id ?? null,
        });
        if (doneGateNeedsDurableArtifactCheck) {
          let doneGateHasDurableArtifact = false;
          try {
            doneGateHasDurableArtifact = await fetchDurableArtifactEvidence(tx, id, existing.companyId);
          } catch (err) {
            logger.warn(
              {
                issueId: id,
                err: err instanceof Error ? err.message : String(err),
              },
              "done-execution gate: durable-artifact lookup failed; returning retryable error",
            );
            throw new HttpError(503, "Done-gate durable artifact evidence lookup failed", {
              reason: "done_gate_evidence_lookup_failed",
              issueId: id,
              retryable: true,
            });
          }
          if (
            shouldBlockNarratedDone({
              fromStatus: existing.status,
              toStatus: issueData.status,
              existingCheckoutRunId: existing.checkoutRunId,
              lastEvidenceVerdict: doneGateEvidenceVerdict,
              isAgentActor: actorAgentId != null,
              hasDurableArtifactEvidence: doneGateHasDurableArtifact,
              hasVerifiedCommitEvidence: doneGateHasVerifiedCommitEvidence,
            })
          ) {
            throw unprocessable(
              "Issue cannot be marked done without execution evidence (no execution run, no pr-link evidence, and no run-attributed durable artifact). " +
                "Attach a PR link, or write the deliverable to an issue document (PUT /api/issues/:id/documents/:key) before closing — a comment body is not sufficient. " +
                `A cheap status-only recovery run, which may not author deliverables, records its verdict at ${ISSUE_STATUS_ADJUDICATION_DOCUMENT_ROUTE} instead.`,
              {
                reason: "no_execution_run_and_no_pr_evidence",
                issueId: id,
                statusOnlyDocumentKey: ISSUE_STATUS_ADJUDICATION_DOCUMENT_KEY,
              },
            );
          }
        }
        const writePreconditions = [
          ...(expectedCurrentStatus === undefined ? [] : [eq(issues.status, expectedCurrentStatus)]),
          ...(expectedCurrentAssigneeAgentId === undefined
            ? []
            : [
                expectedCurrentAssigneeAgentId === null
                  ? isNull(issues.assigneeAgentId)
                  : eq(issues.assigneeAgentId, expectedCurrentAssigneeAgentId),
              ]),
          ...(expectedCurrentCheckoutRunId === undefined
            ? []
            : [
                expectedCurrentCheckoutRunId === null
                  ? isNull(issues.checkoutRunId)
                  : eq(issues.checkoutRunId, expectedCurrentCheckoutRunId),
              ]),
          ...(expectedCurrentExecutionRunId === undefined
            ? []
            : [
                expectedCurrentExecutionRunId === null
                  ? isNull(issues.executionRunId)
                  : eq(issues.executionRunId, expectedCurrentExecutionRunId),
              ]),
          // PEN-5876: the compare-and-set itself. `null` asserts "no revision
          // yet" and must become an IS NULL test, not an equality: `col = NULL`
          // matches nothing in SQL, so an equality arm here would make every
          // never-revised row — i.e. every row predating this feature —
          // unprotectable on its first edit, which is the lost update this was
          // filed for. Same shape as the `expectedCurrent*` arms above.
          ...(expectedCurrentFieldRevisionId === undefined
            ? []
            : [
                expectedCurrentFieldRevisionId === null
                  ? isNull(issues.latestFieldRevisionId)
                  : eq(issues.latestFieldRevisionId, expectedCurrentFieldRevisionId),
              ]),
          ...(expectedCurrentExecutionState === undefined
            ? []
            : [
                expectedCurrentExecutionState === null
                  ? isNull(issues.executionState)
                  : sql`${issues.executionState} = ${JSON.stringify(expectedCurrentExecutionState)}::jsonb`,
              ]),
          ...(expectedCurrentExecutionPolicy === undefined
            ? []
            : [
                expectedCurrentExecutionPolicy === null
                  ? isNull(issues.executionPolicy)
                  : sql`${issues.executionPolicy} = ${JSON.stringify(expectedCurrentExecutionPolicy)}::jsonb`,
              ]),
        ];
        if (patch.status === "in_progress") {
          const unresolvedBlockerIssueIds = blockedByIssueIds !== undefined
            ? await listUnresolvedBlockerIssueIds(tx, existing.companyId, blockedByIssueIds)
            : (
                await listIssueDependencyReadinessMap(tx, existing.companyId, [id])
              ).get(id)?.unresolvedBlockerIssueIds ?? [];
          if (unresolvedBlockerIssueIds.length > 0) {
            throw unprocessable("Issue is blocked by unresolved blockers", { unresolvedBlockerIssueIds });
          }
        }
        const updated = await tx
          .update(issues)
          .set(patch)
          .where(
            writePreconditions.length === 0
              ? eq(issues.id, id)
              : and(eq(issues.id, id), ...writePreconditions),
          )
          .returning()
          .then((rows: Array<typeof issues.$inferSelect>) => rows[0] ?? null);
        if (!updated) {
          // With a precondition set, zero matched rows means a concurrent writer
          // changed an authorization-relevant field after the snapshot check
          // above — the precondition genuinely failed, so surface 409 rather
          // than the 404 that a bare `return null` would produce.
          if (writePreconditions.length > 0) {
            // PEN-5876: WHICH arm of the WHERE missed is not knowable from the
            // row count — several preconditions share it. Stamping
            // `stale_base_revision` merely because a base revision was supplied
            // sends a caller that rebases on the code round-tripping against the
            // wrong cause when the real failure was status, assignee or
            // execution ownership. Claim the code only when the pointer is
            // genuinely the thing that moved. (Ally review of #3509.)
            //
            // `lockedExisting` is the right operand and needs no extra query:
            // it was read under the `FOR UPDATE` lock this transaction still
            // holds, so it is exactly the row version the UPDATE's WHERE was
            // evaluated against. The pre-check above compares a DIFFERENT read
            // — `existing`, taken before the lock — which is why this branch is
            // reachable at all.
            const fieldRevisionActuallyStale =
              expectedCurrentFieldRevisionId !== undefined &&
              (lockedExisting.latestFieldRevisionId ?? null) !==
                (expectedCurrentFieldRevisionId ?? null);
            throw conflict("Issue changed before the update could be applied", {
              issueId: id,
              ...(expectedCurrentStatus === undefined ? {} : { expectedStatus: expectedCurrentStatus }),
              ...(expectedCurrentAssigneeAgentId === undefined
                ? {}
                : { expectedAssigneeAgentId: expectedCurrentAssigneeAgentId }),
              ...(expectedCurrentCheckoutRunId === undefined
                ? {}
                : { expectedCheckoutRunId: expectedCurrentCheckoutRunId }),
              ...(expectedCurrentExecutionRunId === undefined
                ? {}
                : { expectedExecutionRunId: expectedCurrentExecutionRunId }),
              ...(expectedCurrentFieldRevisionId === undefined
                ? {}
                : {
                    expectedRevisionId: expectedCurrentFieldRevisionId,
                    ...(fieldRevisionActuallyStale ? { code: "stale_base_revision" } : {}),
                  }),
              ...(expectedCurrentExecutionState === undefined
                ? {}
                : { expectedExecutionState: true }),
              ...(expectedCurrentExecutionPolicy === undefined
                ? {}
                : { expectedExecutionPolicy: true }),
            });
          }
          return null;
        }
        if (
          (updated.status === "done" || updated.status === "cancelled") &&
          lockedExisting.status !== updated.status
        ) {
          await finalizeSummarySlotsForTerminalIssue(tx, updated);
        }
        if (nextLabelIds !== undefined) {
          await syncIssueLabels(updated.id, lockedExisting.companyId, nextLabelIds, tx);
        }
        if (blockedByIssueIds !== undefined) {
          await syncBlockedByIssueIds(
            updated.id,
            lockedExisting.companyId,
            blockedByIssueIds,
            {
              agentId: actorAgentId ?? null,
              userId: actorUserId ?? null,
            },
            tx,
          );
        }
        if (
          issueData.executionWorkspaceSettings !== undefined &&
          nextExecutionWorkspaceId &&
          nextExecutionWorkspacePreference === "reuse_existing"
        ) {
          const configPatch =
            buildReusedExecutionWorkspaceConfigPatchFromIssueSettings(nextExecutionWorkspaceSettings);
          // BLO-27706: this issue said nothing about workspace config, and the
          // workspace is shared. Leave the row untouched rather than rewriting a
          // normalized copy of config other issues depend on.
          if (Object.keys(configPatch).length > 0) {
            const workspace = await tx
              .select({
                id: executionWorkspaces.id,
                metadata: executionWorkspaces.metadata,
              })
              .from(executionWorkspaces)
              .where(
                and(
                  eq(executionWorkspaces.id, nextExecutionWorkspaceId),
                  eq(executionWorkspaces.companyId, lockedExisting.companyId),
                ),
              )
              .then((rows: Array<{ id: string; metadata: unknown }>) => rows[0] ?? null);
            if (workspace) {
              await tx
                .update(executionWorkspaces)
                .set({
                  metadata: keepStoredBaseRefSnapshot(
                    mergeExecutionWorkspaceConfig(
                      (workspace.metadata as Record<string, unknown> | null) ?? null,
                      configPatch,
                    ) ?? {},
                  ),
                  updatedAt: new Date(),
                })
                .where(eq(executionWorkspaces.id, workspace.id));
            }
          }
        }
        // PEN-5876: record a revision whenever this write touched the guarded
        // scalar text field set. In the same transaction as the UPDATE and under
        // the `FOR UPDATE` row lock taken above, so revision numbers cannot
        // interleave.
        //
        // Recorded even when the caller supplied no precondition. History is
        // what makes a lost update detectable AFTER THE FACT — the measured
        // incident could not be adjudicated at all, because nothing
        // distinguished "the holder's edit was clobbered" from "the holder
        // never wrote". A history covering only opted-in writers would
        // reproduce that gap for everyone else.
        if (touchesGuardedFieldSet) {
          const repointed = await recordIssueFieldRevisions(tx, lockedExisting, updated, {
            actorAgentId,
            actorUserId,
            actorRunId,
          });
          if (repointed) {
            updated.latestFieldRevisionId = repointed.latestFieldRevisionId;
            updated.latestFieldRevisionNumber = repointed.latestFieldRevisionNumber;
          }
        }
        const [enriched] = await withIssueLabels(tx, [updated]);
        if (
          (issueData.status === "done" || issueData.status === "cancelled") &&
          lockedExisting.status !== issueData.status &&
          lockedExisting.originKind === RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation
        ) {
          const parsedIncident = parseIssueGraphLivenessIncidentKey(lockedExisting.originId);
          if (parsedIncident?.issueId && parsedIncident.companyId === lockedExisting.companyId) {
            await tx
              .delete(issueRelations)
              .where(
                and(
                  eq(issueRelations.companyId, lockedExisting.companyId),
                  eq(issueRelations.issueId, lockedExisting.id),
                  eq(issueRelations.relatedIssueId, parsedIncident.issueId),
                  eq(issueRelations.type, "blocks"),
                ),
              );
          }
        }
        // BLO-27572: a routine-execution issue retired to `cancelled` by an agent
        // or a human is a correct call, but the window it owned still produced no
        // runbook emission. Record the transition here, under the row lock, and
        // post the receipt after commit (below) — never inside this transaction.
        if (
          issueData.status === "cancelled" &&
          lockedExisting.status !== "cancelled" &&
          lockedExisting.originKind === ROUTINE_EXECUTION_ORIGIN_KIND &&
          !suppressRoutineSchedulerFailureHeartbeat
        ) {
          pendingRoutineCancellationReceipt = {
            issue: lockedExisting,
            previousStatus: lockedExisting.status,
          };
        }
        return enriched;
      };

      // BLO-40673: an update that moves a terminal row (`done`/`cancelled`) back to
      // any active status re-enters every partial unique index whose predicate is
      // `status NOT IN ('done','cancelled')`. When a *different* row already holds
      // that slot the UPDATE raises 23505. `create` translates both such indexes
      // into typed 409s; this path translated neither, so the identical collision
      // surfaced as a raw 500. Measured on BLO-37470 via the aggregate index:
      // ~3 failures/minute for 11 days, each costing ~2.9s of the alertmanager
      // delivery budget and trending toward whole-batch abandonment.
      //
      // Both indexes are handled, not just the one that was observed firing: they
      // have the same predicate shape over the same three key columns, so the cause
      // is "an update that re-enters a partial unique index", not either index in
      // particular. The cover index is reachable today by any caller PATCHing a
      // cancelled `[user-cover]` row back to an active status while a newer cover
      // from the same window holds the fingerprint.
      //
      // What this delivers is the classification, and only that: an expected race
      // reported as 409 instead of 500. It does NOT by itself make the plugin
      // reopen anything — the `plugin_resolved` re-fire branch already rebinds
      // through an error-agnostic catch, and `suppression_expired` has no rebind at
      // all (BLO-42853). Do not read a drop in these 500s as "revivals succeeded".
      //
      // Note for the first caller that passes `dbOrTx`: on that branch the 409
      // leaves the *caller's* transaction aborted, so catch-and-continue on the
      // same handle yields 25P02. The `db.transaction` branch rolls back cleanly.
      const updateResult = await (dbOrTx === db
        ? db.transaction(runUpdate)
        : runUpdate(dbOrTx)
      ).catch((err: unknown) => {
        const originFingerprint = data.originFingerprint ?? existing.originFingerprint;
        if (isAlertEscalationCoverDedupConflict(err)) {
          throw conflict("Alert escalation cover conflict", {
            companyId: existing.companyId,
            originFingerprint,
          });
        }
        if (isAlertmanagerAggregateCreationConflict(err)) {
          throw conflict("Alertmanager aggregate creation conflict", {
            companyId: existing.companyId,
            originFingerprint,
          });
        }
        throw err;
      });

      // BLO-27572: deliberately after the write, on `db` rather than `dbOrTx`, and
      // last — mirroring the strand-time call site in `recovery/service.ts`. This
      // writes a comment to a *different* issue (the routine's alert surface), so
      // inside the transaction a failed post would roll back a cancellation that
      // is otherwise correct and already decided. The helper swallows its own
      // errors for the same reason.
      //
      // It shares the `scheduler-heartbeat:<routineId>:<windowKey>` idempotency
      // key with the strand-time receipt, so a window that stranded and was then
      // cancelled keeps exactly one row.
      const cancellationReceipt = readPendingRoutineCancellationReceipt();
      if (cancellationReceipt) {
        const { issue: cancelledIssue, previousStatus } = cancellationReceipt;
        await postRoutineSchedulerFailureHeartbeat(
          { db, addComment: addCommentPort, logger },
          {
            issue: cancelledIssue,
            disposition: { kind: "cancelled", previousStatus },
            prefix: cancelledIssue.identifier?.split("-")[0] || "PAP",
          },
        );
      }

      return updateResult;
    },

    clearExecutionWorkspaceEnvironmentSelection: async (companyId: string, environmentId: string) => {
      const rows = await db
        .select({
          id: issues.id,
          executionWorkspaceSettings: issues.executionWorkspaceSettings,
        })
        .from(issues)
        .where(eq(issues.companyId, companyId));

      let cleared = 0;
      for (const row of rows) {
        const settings = parseIssueExecutionWorkspaceSettings(
          row.executionWorkspaceSettings,
          { includeEnvironmentId: true },
        );
        if (settings?.environmentId !== environmentId) continue;

        await db
          .update(issues)
          .set({
            executionWorkspaceSettings: {
              ...settings,
              environmentId: null,
            },
            updatedAt: new Date(),
          })
          .where(eq(issues.id, row.id));
        cleared += 1;
      }

      return cleared;
    },

    remove: (id: string) =>
      db.transaction(async (tx) => {
        // Deletion mutates the same parent edges update/create protect: the
        // `parentId = null` sweep below row-locks every child, then the delete
        // row-locks the parent. Without the company graph lock as the outermost
        // acquisition here, a concurrent reparent that takes it first can lock
        // those rows in the opposite order and deadlock (40P01 -> 500).
        // Read the company with a plain select so we take no row lock before it.
        const owningCompanyId = await tx
          .select({ companyId: issues.companyId })
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows: Array<{ companyId: string }>) => rows[0]?.companyId ?? null);
        if (!owningCompanyId) return null;
        await lockIssueParentMutationCompany(owningCompanyId, tx);

        const attachmentAssetIds = await tx
          .select({ assetId: issueAttachments.assetId })
          .from(issueAttachments)
          .where(eq(issueAttachments.issueId, id));
        const issueDocumentIds = await tx
          .select({ documentId: issueDocuments.documentId })
          .from(issueDocuments)
          .where(eq(issueDocuments.issueId, id));

        // Clean up FK references that don't use CASCADE or SET NULL
        await tx.delete(issueComments).where(eq(issueComments.issueId, id));
        await tx.delete(issueReadStates).where(eq(issueReadStates.issueId, id));
        await tx.delete(issueInboxArchives).where(eq(issueInboxArchives.issueId, id));
        await tx.update(financeEvents).set({ issueId: null }).where(eq(financeEvents.issueId, id));
        await tx.update(costEvents).set({ issueId: null }).where(eq(costEvents.issueId, id));
        await tx.update(issues).set({ parentId: null }).where(eq(issues.parentId, id));

        const removedIssue = await tx
          .delete(issues)
          .where(eq(issues.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);

        if (removedIssue && attachmentAssetIds.length > 0) {
          await tx
            .delete(assets)
            .where(inArray(assets.id, attachmentAssetIds.map((row) => row.assetId)));
        }

        if (removedIssue && issueDocumentIds.length > 0) {
          await tx
            .delete(documents)
            .where(inArray(documents.id, issueDocumentIds.map((row) => row.documentId)));
        }

        if (!removedIssue) return null;
        const [enriched] = await withIssueLabels(tx, [removedIssue]);
        return enriched;
      }),

    /**
     * BLO-29597 — the recorded decision on claiming a `blocked` row, because it
     * was previously implicit in the `expectedStatuses` examples and the obvious
     * reading of those examples is wrong.
     *
     * `blocked` in `expectedStatuses` does NOT mean checkout will claim a
     * blocked issue. {@link withLockedIssueCheckoutExecution} refuses any issue
     * with a live blocker edge outright — `422 Issue is blocked by unresolved
     * blockers` — under the blocker-relation lock, status-independently, before
     * any promotion. So the two populations BLO-29597 calls indistinguishable
     * are in fact already separated here, by the same
     * `listIssueDependencyReadinessMap` the stranded-blocked reconciler uses:
     *
     *   - genuinely blocked (an edge that can still reach `done`) -> refused.
     *     Work that cannot proceed never starts, and the row keeps the
     *     `blockers_resolved` wake that will actually move it.
     *   - stranded blocked (zero unresolved blockers) -> admitted. This is the
     *     deliberate half: an agent picking the row up is one of the two things
     *     that can repair it, and refusing here would lock out the actor while
     *     leaving the strand in place.
     *
     * The consequence is sharper than "checkout may claim blocked rows": EVERY
     * `blocked` row checkout can ever claim is, by construction, a stranded one.
     * While the run holds it the row reads `in_progress`, so it is invisible to
     * the reconciler's `status = 'blocked'` predicate — which is the BLO-29597
     * defect, and also why a `status = 'blocked'` census is a floor rather than
     * a count. A census wanting the count must union in `status = 'in_progress'
     * AND checkout_restore_status = 'blocked'`, and every row that union adds
     * was a strand when claimed (a row given a real edge mid-run is genuinely
     * blocked until its restore runs, so the union is an upper bound on live
     * strands).
     *
     * The ratchet itself is closed on the way OUT, not the way in:
     * `checkoutRestoreTargetStatus` in `issue-checkout-status.ts` recomputes readiness from the live
     * edges when the promotion is undone, so a no-progress round trip cannot
     * hand the row back in the stranded shape it was found in — and an edge
     * filed DURING the run (the one way a claimed row becomes genuinely blocked)
     * is honoured, because the recomputation reads the edges at restore time
     * rather than replaying the marker.
     */
    checkout: async (
      id: string,
      agentId: string,
      expectedStatuses: string[],
      checkoutRunId: string | null,
      options: {
        allowSourceScopedRecoveryOwner?: boolean;
        allowExecutionStageParticipantClaim?: boolean;
        recoveryActionId?: string | null;
        recoveryActionStatus?: string | null;
      } = {},
    ) => {
      const issueCompany = await db
        .select({ companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, id))
        .then((rows) => rows[0] ?? null);
      if (!issueCompany) throw notFound("Issue not found");
      await assertAssignableAgent(db, issueCompany.companyId, agentId, { kind: "work" });

      const now = new Date();
      const activePauseHold = await treeControlSvc.getActivePauseHoldGate(issueCompany.companyId, id);
      if (
        activePauseHold &&
        !(await isTreeHoldInteractionCheckoutAllowed(issueCompany.companyId, checkoutRunId, activePauseHold))
      ) {
        throw conflict("Issue checkout blocked by active subtree pause hold", {
          issueId: id,
          holdId: activePauseHold.holdId,
          rootIssueId: activePauseHold.rootIssueId,
          mode: activePauseHold.mode,
          securityPrinciples: ["Complete Mediation", "Fail Securely", "Secure Defaults"],
        });
      }

      await clearTerminalIssueRunLocksPair(id);

      if (checkoutRunId) {
        const routineLockOwner = await findOpenRoutineExecutionLockOwnerForIssue(db, issueCompany.companyId, id);
        if (routineLockOwner) {
          throw conflict("Routine execution already locked by another open issue", {
            issueId: id,
            ownerIssueId: routineLockOwner.id,
            ownerIdentifier: routineLockOwner.identifier,
            ownerExecutionRunId: routineLockOwner.executionRunId,
          });
        }
      }

      const sameRunAssigneeCondition = checkoutRunId
        ? and(
          eq(issues.assigneeAgentId, agentId),
          or(isNull(issues.checkoutRunId), eq(issues.checkoutRunId, checkoutRunId)),
        )
        : and(eq(issues.assigneeAgentId, agentId), isNull(issues.checkoutRunId));
      const unassignedAgentCheckoutCondition = and(
        isNull(issues.assigneeAgentId),
        isNull(issues.assigneeUserId),
      );
      const executionLockCondition = checkoutRunId
        ? or(isNull(issues.executionRunId), eq(issues.executionRunId, checkoutRunId))
        : isNull(issues.executionRunId);
      const activeRecoveryOwnerCondition = options.allowSourceScopedRecoveryOwner
        ? and(
          // PEN-5940: a row a PERSON holds is not claimable here either. The
          // other two terms of the `or` below already carry this — the
          // unassigned condition tests it directly, and the same-run condition
          // needs `assigneeAgentId = agentId`, which a human-held row never
          // satisfies. This one did not, and it is the branch with no route
          // above it: the recovery owner skips `assertCanAssignTasks` AND the
          // BLO-22856 `issue:mutate` boundary, both deliberately, because this
          // predicate is what re-validates it atomically. So the predicate has
          // to carry the whole rule. Without this term the UPDATE's
          // `assigneeUserId: null` blanks the person off the row.
          isNull(issues.assigneeUserId),
          exists(
            db
              .select({ id: issueRecoveryActions.id })
              .from(issueRecoveryActions)
              .where(
                and(
                  eq(issueRecoveryActions.companyId, issues.companyId),
                  eq(issueRecoveryActions.sourceIssueId, issues.id),
                  eq(issueRecoveryActions.ownerAgentId, agentId),
                  inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
                ),
              ),
          ),
        )
        : undefined;
      const updated = await withLockedIssueCheckoutExecution(id, issueCompany.companyId, checkoutRunId, agentId, now, async (
        tx,
        checkoutExecutionPatch,
      ) =>
        tx
          .update(issues)
          .set({
            assigneeAgentId: agentId,
            assigneeUserId: null,
            checkoutRunId,
            ...checkoutExecutionPatch,
            status: checkoutStatusForCurrentRow(),
            checkoutRestoreStatus: checkoutRestoreStatusExpression,
            startedAt: checkoutStartedAtForCurrentRow(now),
            updatedAt: now,
          })
          .where(
            and(
              eq(issues.id, id),
              inArray(issues.status, expectedStatuses),
              activeRecoveryOwnerCondition
                ? or(unassignedAgentCheckoutCondition, sameRunAssigneeCondition, activeRecoveryOwnerCondition)
                : or(unassignedAgentCheckoutCondition, sameRunAssigneeCondition),
              executionLockCondition,
            ),
          )
          .returning()
          .then((rows) => rows[0] ?? null)
      );

      if (updated) {
        const [enriched] = await withIssueLabels(db, [updated]);
        return enriched;
      }

      if (options.allowSourceScopedRecoveryOwner) {
        logger.warn(
          {
            issueId: id,
            agentId,
            expectedStatuses,
            recoveryActionId: options.recoveryActionId ?? null,
            recoveryActionStatus: options.recoveryActionStatus ?? null,
          },
          "source-scoped recovery owner checkout update matched no rows",
        );
      }

      const current = await db
        .select({
          id: issues.id,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, id))
        .then((rows) => rows[0] ?? null);

      if (!current) throw notFound("Issue not found");

      // BLO-22666 AC3: a pending review/approval stage can be pinned to a
      // `currentParticipant` whose id has drifted off `assigneeAgentId` — a prior
      // reassignment, or a stage routed to a reviewer that was never the
      // assignee. `routes/issues.ts` already authorizes that participant to
      // DECIDE the stage, but the checkout predicate above ORs only
      // unassigned / same-run-assignee / recovery-owner, so the participant could
      // never take the lock and its decision raced whoever else held it.
      //
      // This claim is deliberately NOT the ordinary checkout: it writes the lock
      // columns and nothing else. `assigneeAgentId`, `assigneeUserId`, `status`
      // and `startedAt` are all left alone, so claiming a stage cannot be used as
      // a back door to general issue ownership — the participant gets exactly the
      // atomicity it needs to decide, and the row still belongs to its assignee
      // once the stage resolves.
      if (
        options.allowExecutionStageParticipantClaim &&
        current.status === "in_review" &&
        current.assigneeAgentId !== agentId
      ) {
        const claimed = await withLockedIssueCheckoutExecution(id, issueCompany.companyId, checkoutRunId, agentId, now, async (
          tx,
          checkoutExecutionPatch,
        ) =>
          tx
            .update(issues)
            .set({
              checkoutRunId,
              ...checkoutExecutionPatch,
              updatedAt: now,
            })
            .where(
              and(
                eq(issues.id, id),
                eq(issues.status, "in_review"),
                // Re-assert the participant pin inside the UPDATE rather than
                // trusting the row read above: the stage can advance between the
                // read and the write, and a claim on an already-decided stage
                // would pin the lock to an agent with nothing left to decide.
                pendingExecutionStageAgentParticipantCondition(agentId),
                // Never steal a live lock — free-or-ours only.
                checkoutRunId
                  ? or(isNull(issues.checkoutRunId), eq(issues.checkoutRunId, checkoutRunId))
                  : isNull(issues.checkoutRunId),
                executionLockCondition,
              ),
            )
            .returning()
            .then((rows) => rows[0] ?? null)
        );
        if (claimed) {
          const [enrichedClaim] = await withIssueLabels(db, [claimed]);
          return enrichedClaim;
        }
      }

      if (options.allowSourceScopedRecoveryOwner && current.assigneeAgentId !== agentId) {
        throw conflict("Issue checkout failed — authorization or status mismatch", {
          issueId: current.id,
          status: current.status,
          assigneeAgentId: current.assigneeAgentId,
          checkoutRunId: current.checkoutRunId,
          executionRunId: current.executionRunId,
        });
      }

      if (
        current.assigneeAgentId === agentId &&
        current.status === "in_progress" &&
        current.checkoutRunId == null &&
        (current.executionRunId == null || current.executionRunId === checkoutRunId) &&
        checkoutRunId
      ) {
        const adoptionNow = new Date();
        const adopted = await withLockedIssueCheckoutExecution(id, issueCompany.companyId, checkoutRunId, agentId, adoptionNow, async (
          tx,
          checkoutExecutionPatch,
        ) =>
          tx
            .update(issues)
            .set({
              checkoutRunId,
              ...checkoutExecutionPatch,
              checkoutRestoreStatus: checkoutRestoreStatusExpression,
              updatedAt: adoptionNow,
            })
            .where(
              and(
                eq(issues.id, id),
                eq(issues.status, "in_progress"),
                eq(issues.assigneeAgentId, agentId),
                isNull(issues.checkoutRunId),
                or(isNull(issues.executionRunId), eq(issues.executionRunId, checkoutRunId)),
              ),
            )
            .returning()
            .then((rows) => rows[0] ?? null)
        );
        if (adopted) return adopted;
      }

      if (
        checkoutRunId &&
        current.assigneeAgentId === agentId &&
        current.status === "in_progress" &&
        current.checkoutRunId &&
        current.checkoutRunId !== checkoutRunId
      ) {
        const staleAdoption = await adoptStaleCheckoutRun({
          issueId: id,
          companyId: issueCompany.companyId,
          actorAgentId: agentId,
          actorRunId: checkoutRunId,
          expectedCheckoutRunId: current.checkoutRunId,
        });
        if (staleAdoption.adopted) {
          const row = await db.select().from(issues).where(eq(issues.id, id)).then((rows) => rows[0] ?? null);
          if (!row) throw notFound("Issue not found");
          const [enriched] = await withIssueLabels(db, [row]);
          return enriched;
        }
      }

      // Adopt stale executionRunId — if the execution lock points to a terminal/missing run, clear it and proceed.
      // Only adopts when the caller's expectedStatuses guard still holds; preserves any existing assigneeUserId
      // and preserves the original startedAt when the issue is already in progress or in a pending review stage.
      //
      // BLO-20321 deliberately left this branch terminal-only. Checkout is not
      // where the WIP defect bites (checkout adds WIP; it is parking/closing that
      // was blocked), and widening here would change which branch handles a
      // never-started owner — this one preserves startedAt. A never-started owner
      // falls through to the clearStaleExecutionLock fallback below.
      if (
        checkoutRunId &&
        current.executionRunId &&
        current.executionRunId !== checkoutRunId &&
        (current.checkoutRunId == null ||
          current.checkoutRunId === checkoutRunId ||
          current.checkoutRunId === current.executionRunId) &&
        (current.assigneeAgentId === agentId || current.assigneeAgentId == null)
      ) {
        const expectedExecutionRunId = current.executionRunId;
        const stale = await isReleasedTerminalOrMissingHeartbeatRun(expectedExecutionRunId);
        if (stale) {
          const now = new Date();
          const adopted = await withLockedIssueCheckoutExecution(
            id,
            issueCompany.companyId,
            checkoutRunId,
            agentId,
            now,
            async (tx, checkoutExecutionPatch) => {
              const adoptionSet: Record<string, unknown> = {
                assigneeAgentId: agentId,
                checkoutRunId,
                ...checkoutExecutionPatch,
                status: checkoutStatusForCurrentRow(),
                checkoutRestoreStatus: checkoutRestoreStatusExpression,
                updatedAt: now,
              };
              if (current.status !== "in_progress") {
                adoptionSet.startedAt = checkoutStartedAtForCurrentRow(now);
              }
              return tx
                .update(issues)
                .set(adoptionSet)
                .where(
                  and(
                    eq(issues.id, id),
                    inArray(issues.status, expectedStatuses),
                    eq(issues.executionRunId, expectedExecutionRunId),
                    current.checkoutRunId
                      ? eq(issues.checkoutRunId, current.checkoutRunId)
                      : isNull(issues.checkoutRunId),
                    or(unassignedAgentCheckoutCondition, eq(issues.assigneeAgentId, agentId)),
                  ),
                )
                .returning()
                .then((rows) => rows[0] ?? null);
            },
          );
          if (adopted) {
            const [enriched] = await withIssueLabels(db, [adopted]);
            return enriched;
          }
        }
      }

      // If this run already owns it and it's in_progress, return it (no self-409)
      if (
        current.assigneeAgentId === agentId &&
        current.status === "in_progress" &&
        sameRunLock(current.checkoutRunId, checkoutRunId) &&
        (current.executionRunId == null || current.executionRunId === checkoutRunId)
      ) {
        const row = await withLockedIssueCheckoutExecution(id, issueCompany.companyId, checkoutRunId, agentId, now, async (tx) =>
          tx
            .select()
            .from(issues)
            .where(
              and(
                eq(issues.id, id),
                eq(issues.assigneeAgentId, agentId),
                eq(issues.status, "in_progress"),
                checkoutRunId
                  ? eq(issues.checkoutRunId, checkoutRunId)
                  : isNull(issues.checkoutRunId),
              ),
            )
            .then((rows) => rows[0] ?? null)
        );
        if (row) {
          const [enriched] = await withIssueLabels(db, [row]);
          return enriched;
        }
      }

      // If an executionRunId is blocking checkout but its run is dead, clear it and retry
      if (
        current.executionRunId &&
        current.executionRunId !== checkoutRunId &&
        (current.assigneeAgentId === agentId || current.assigneeAgentId == null)
      ) {
        const cleared = await clearStaleExecutionLock({
          issueId: id,
          companyId: issueCompany.companyId,
          expectedCheckoutRunId: current.checkoutRunId,
          expectedExecutionRunId: current.executionRunId,
          actorRunId: checkoutRunId,
        });
        if (cleared) {
          const now = new Date();
          const retried = await withLockedIssueCheckoutExecution(
            id,
            issueCompany.companyId,
            checkoutRunId,
            agentId,
            now,
            async (tx, checkoutExecutionPatch) =>
              tx
                .update(issues)
                .set({
                  assigneeAgentId: agentId,
                  assigneeUserId: null,
                  checkoutRunId,
                  ...checkoutExecutionPatch,
                  status: checkoutStatusForCurrentRow(),
                  checkoutRestoreStatus: checkoutRestoreStatusExpression,
                  startedAt: checkoutStartedAtForCurrentRow(now),
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(issues.id, id),
                    inArray(issues.status, expectedStatuses),
                    isNull(issues.executionRunId),
                    current.checkoutRunId
                      ? eq(issues.checkoutRunId, current.checkoutRunId)
                      : isNull(issues.checkoutRunId),
                    or(unassignedAgentCheckoutCondition, eq(issues.assigneeAgentId, agentId)),
                  ),
                )
                .returning()
                .then((rows) => rows[0] ?? null),
          );
          if (retried) {
            await cancelStaleIssueContextRuns({
              companyId: retried.companyId,
              issueId: retried.id,
              keepRunId: checkoutRunId,
              reason: "Cancelled because the stale issue execution lock was adopted by the current run",
              errorCode: "issue_execution_lock_adopted",
            });
            const [enriched] = await withIssueLabels(db, [retried]);
            return enriched;
          }
        }
      }

      throw conflict("Issue checkout conflict", {
        issueId: current.id,
        status: current.status,
        assigneeAgentId: current.assigneeAgentId,
        checkoutRunId: current.checkoutRunId,
        executionRunId: current.executionRunId,
        // BLO-28441: `POST /checkout` refused the lock without ever naming the
        // caller, so a run the server had already marked terminal could not tell
        // "the holder is busy" from "I am dead". Same helper as the PATCH-side
        // ownership guard, so both routes report the conflict the same way.
        actorAgentId: agentId,
        actorRunId: checkoutRunId,
        ...(await describeIssueLockConflict({
          checkoutRunId: current.checkoutRunId,
          executionRunId: current.executionRunId,
          actorAgentId: agentId,
          actorRunId: checkoutRunId,
        })),
      });
    },

    assertCheckoutOwner: withOpenRoutineExecutionLockGuard(async (
      id: string,
      actorAgentId: string,
      actorRunId: string | null,
    ) => {
      await clearTerminalIssueRunLocksPair(id);
      const loadCurrent = () =>
        db
          .select({
            id: issues.id,
            companyId: issues.companyId,
            status: issues.status,
            assigneeAgentId: issues.assigneeAgentId,
            checkoutRunId: issues.checkoutRunId,
            executionRunId: issues.executionRunId,
          })
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows) => rows[0] ?? null);
      const current = await loadCurrent();

      if (!current) throw notFound("Issue not found");

      const resolveSameRunOwnership = (candidate: {
        id: string;
        companyId: string;
        status: string;
        assigneeAgentId: string | null;
        checkoutRunId: string | null;
        executionRunId: string | null;
      }) => {
        if (
          candidate.status === "in_progress" &&
          candidate.assigneeAgentId === actorAgentId &&
          sameRunLock(candidate.checkoutRunId, actorRunId) &&
          (candidate.executionRunId == null || candidate.executionRunId === actorRunId)
        ) {
          return { ...candidate, adoptedFromRunId: null as string | null };
        }
        return null;
      };

      const canAdoptUnownedCheckout = (candidate: {
        status: string;
        assigneeAgentId: string | null;
        checkoutRunId: string | null;
        executionRunId: string | null;
      }) => (
        actorRunId
        && candidate.status === "in_progress"
        && candidate.assigneeAgentId === actorAgentId
        && candidate.checkoutRunId == null
        && (candidate.executionRunId == null || candidate.executionRunId === actorRunId)
      );

      const resolveOwnership = async (
        candidate: {
          id: string;
          companyId: string;
          status: string;
          assigneeAgentId: string | null;
          checkoutRunId: string | null;
          executionRunId: string | null;
        },
      ) => {
        const sameRunOwnership = resolveSameRunOwnership(candidate);
        if (sameRunOwnership) return { ownership: sameRunOwnership, latest: null };

        if (canAdoptUnownedCheckout(candidate)) {
          const adopted = await adoptUnownedCheckoutRun({
            issueId: id,
            companyId: candidate.companyId,
            actorAgentId,
            actorRunId: actorRunId!,
          });

          if (adopted) {
            return {
              ownership: {
                ...adopted,
                adoptedFromRunId: null as string | null,
              },
              latest: null,
            };
          }
        }

        if (
          actorRunId &&
          candidate.status === "in_progress" &&
          candidate.assigneeAgentId === actorAgentId &&
          candidate.checkoutRunId &&
          candidate.checkoutRunId !== actorRunId
        ) {
          const previousCheckoutRunId = candidate.checkoutRunId;
          const staleAdoption = await adoptStaleCheckoutRun({
            issueId: id,
            companyId: candidate.companyId,
            actorAgentId,
            actorRunId,
            expectedCheckoutRunId: previousCheckoutRunId,
          });

          if (staleAdoption.adopted) {
            return {
              ownership: {
                ...staleAdoption.adopted,
                adoptedFromRunId: previousCheckoutRunId,
              },
              latest: null,
            };
          }

          const latestCandidate = staleAdoption.latest ?? candidate;
          // Active issue-scoped runs may supersede one older owner, but must not
          // collapse divergent ownership after stale adoption rejected either
          // side. In particular, a reapable execution owner cannot make a
          // distinct live checkout owner replaceable.
          if (latestCandidate.checkoutRunId === latestCandidate.executionRunId) {
            const activeActorRun = await adoptActiveActorIssueRun({
              issueId: id,
              companyId: latestCandidate.companyId,
              actorAgentId,
              actorRunId,
              expectedCheckoutRunId: latestCandidate.checkoutRunId,
              expectedExecutionRunId: latestCandidate.executionRunId,
            });

            if (activeActorRun) {
              return {
                ownership: {
                  ...activeActorRun,
                  adoptedFromRunId: latestCandidate.checkoutRunId,
                },
                latest: null,
              };
            }
          }

          if (staleAdoption.latest) {
            const latestOwnership = resolveSameRunOwnership(staleAdoption.latest);
            if (latestOwnership) return { ownership: latestOwnership, latest: staleAdoption.latest };
            return { ownership: null, latest: staleAdoption.latest };
          }
        }

        return { ownership: null, latest: null };
      };

      const resolved = await resolveOwnership(current);
      if (resolved.ownership) return resolved.ownership;

      const latest = resolved.latest ?? await loadCurrent();
      if (!latest) throw notFound("Issue not found");
      const resolvedLatest = await resolveOwnership(latest);
      if (resolvedLatest.ownership) return resolvedLatest.ownership;
      if (resolvedLatest.latest) {
        throw conflict("Issue run ownership conflict", {
          issueId: resolvedLatest.latest.id,
          status: resolvedLatest.latest.status,
          assigneeAgentId: resolvedLatest.latest.assigneeAgentId,
          checkoutRunId: resolvedLatest.latest.checkoutRunId,
          executionRunId: resolvedLatest.latest.executionRunId,
          actorAgentId,
          actorRunId,
          ...(await describeIssueLockConflict({
            checkoutRunId: resolvedLatest.latest.checkoutRunId,
            executionRunId: resolvedLatest.latest.executionRunId,
            actorAgentId,
            actorRunId,
          })),
        });
      }

      if (
        actorRunId &&
        current.status === "in_progress" &&
        current.assigneeAgentId === actorAgentId &&
        current.checkoutRunId == null &&
        current.executionRunId &&
        current.executionRunId !== actorRunId
      ) {
        const activeActorRun = await adoptActiveActorIssueRun({
          issueId: id,
          companyId: current.companyId,
          actorAgentId,
          actorRunId,
          expectedCheckoutRunId: null,
          expectedExecutionRunId: current.executionRunId,
        });

        if (activeActorRun) {
          return {
            ...activeActorRun,
            adoptedFromRunId: current.executionRunId,
          };
        }
      }

      if (
        actorRunId &&
        current.status === "in_progress" &&
        current.assigneeAgentId === actorAgentId &&
        current.checkoutRunId &&
        current.checkoutRunId !== actorRunId
      ) {
        const staleAdoption = await adoptStaleCheckoutRun({
          issueId: id,
          companyId: current.companyId,
          actorAgentId,
          actorRunId,
          expectedCheckoutRunId: current.checkoutRunId,
        });

        if (staleAdoption.adopted) {
          return {
            ...staleAdoption.adopted,
            adoptedFromRunId: current.checkoutRunId,
          };
        }

        const activeActorRun = await adoptActiveActorIssueRun({
          issueId: id,
          companyId: current.companyId,
          actorAgentId,
          actorRunId,
          expectedCheckoutRunId: current.checkoutRunId,
          expectedExecutionRunId: current.executionRunId,
        });

        if (activeActorRun) {
          return {
            ...activeActorRun,
            adoptedFromRunId: current.checkoutRunId,
          };
        }
      }

      // Clear stale execution lock from a dead run before giving up
      if (
        actorRunId &&
        current.status === "in_progress" &&
        current.assigneeAgentId === actorAgentId &&
        current.executionRunId &&
        current.executionRunId !== actorRunId
      ) {
        const adopted = await adoptStaleExecutionLock({
          issueId: id,
          companyId: current.companyId,
          expectedCheckoutRunId: current.checkoutRunId,
          expectedExecutionRunId: current.executionRunId,
          actorRunId,
          actorAgentId,
        });
        if (adopted) {
          await cancelStaleIssueContextRuns({
            companyId: adopted.companyId,
            issueId: adopted.id,
            keepRunId: actorRunId,
            reason: "Cancelled because the stale issue execution lock was adopted by the current run",
            errorCode: "issue_execution_lock_adopted",
          });
          return { ...adopted, adoptedFromRunId: current.executionRunId };
        }
      }

      throw conflict("Issue run ownership conflict", {
        issueId: latest.id,
        status: latest.status,
        assigneeAgentId: latest.assigneeAgentId,
        checkoutRunId: latest.checkoutRunId,
        executionRunId: latest.executionRunId,
        actorAgentId,
        actorRunId,
        ...(await describeIssueLockConflict({
          checkoutRunId: latest.checkoutRunId,
          executionRunId: latest.executionRunId,
          actorAgentId,
          actorRunId,
        })),
      });
    }),

    // BLO-22666: the `in_review` counterpart of assertCheckoutOwner, kept as a
    // separate entry point rather than widening that one. assertCheckoutOwner is
    // keyed on `in_progress` in eight places and owns the whole stale-lock
    // adoption ladder; teaching it a second status would put the two-runs-of-one
    // -agent fence and the adoption ladder in the same blast radius, and this
    // predicate has already produced four Criticals.
    //
    // Only ever called for the same-agent case (the caller establishes
    // `assigneeAgentId === actorAgentId`), so it can be a plain ownership
    // question with no adoption: it clears locks held by TERMINAL runs first —
    // otherwise a dead run A would fence its own agent's run B forever — then
    // re-reads and fences only if a live foreign run still holds the row.
    //
    // PEN-6282: that last clause is enforced by the explicit liveness gate below.
    // The terminal-only clear does not reach a NEVER-STARTED holder, so without
    // the gate the stated predicate and the shipped one differed on exactly the
    // `queued`-and-never-executed case.
    assertPendingReviewRunOwnership: async (
      id: string,
      actorAgentId: string,
      actorRunId: string | null,
    ) => {
      await clearTerminalIssueRunLocksPair(id);
      const current = await db
        .select({
          id: issues.id,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
          executionState: issues.executionState,
        })
        .from(issues)
        .where(eq(issues.id, id))
        .then((rows) => rows[0] ?? null);
      if (!current) throw notFound("Issue not found");

      // Re-derive the fenced shape from the freshly-read row. The caller decided
      // to fence off a snapshot; if the row has since left `in_review`, lost its
      // pending stage, changed hands, or been released, there is nothing to
      // fence and the ordinary boundary decision stands.
      const executionState = parseIssueExecutionState(current.executionState);
      const fenced =
        current.status === "in_review" &&
        current.assigneeAgentId === actorAgentId &&
        executionState?.status === "pending" &&
        (current.checkoutRunId != null || current.executionRunId != null);
      if (!fenced) return { owned: true as const, fenced: false as const };

      // Same run-identity test as isCurrentIssueExecutionRun: hold every lock
      // column that is set, so a run owning only one of a divergent pair does
      // not read as the owner.
      if (runOwnsIssueExecutionLock(current, actorRunId)) {
        return { owned: true as const, fenced: true as const };
      }

      // PEN-6282: fence only on a holder this request can see to be LIVE.
      //
      // The first step clears TERMINAL holders only, while
      // `isReapableHeartbeatRunRow` — the stated single source of truth for "is
      // this lock owner reapable" — also reaps a NEVER-STARTED one (`queued` /
      // `scheduled_retry` with `startedAt == null`). The two predicates
      // disagreed on exactly that case, and `runOwnsIssueExecutionLock` above is
      // pure run-id identity, so a `queued` run that had never executed fenced
      // its own agent's document writes for as long as the dispatch stall
      // lasted. Measured on a live row 2026-11-08: the 409 body carried
      // `holderLiveness: "not_live"` while refusing the write, and the longest
      // same-shape stall observed on that fleet was 11h 00m 44.7s of queued,
      // never started. BLO-20321 fixed this once for `in_progress`; the drift it
      // warned about reappeared here when BLO-22666 forked this entry point off
      // assertCheckoutOwner and inherited the terminal-only clear without
      // gaining the liveness test that made it sound there.
      //
      // The verdict is read from `describeIssueLockConflict`, which this path
      // already called to build the 409 body — the same round trip now decides
      // the outcome it was previously only describing, so this costs no extra
      // query and cannot disagree with what the caller is told.
      //
      // Deliberately NOT fixed by widening `clearTerminalIssueRunLocksInTx` to
      // reap never-started holders: that helper is shared with the checkout
      // cleanup and the `in_progress` ladder, where adoptStaleCheckoutRun runs
      // FIRST and its ordering is load-bearing. Fixing the fence keeps the
      // change inside the one entry point that is wrong, which is the whole
      // reason this entry point exists separately.
      const holderConflict = await describeIssueLockConflict({
        checkoutRunId: current.checkoutRunId,
        executionRunId: current.executionRunId,
        actorAgentId,
        actorRunId,
      });
      // Opened on an AFFIRMATIVE "nothing live holds this row" only. `unknown`
      // means the holder lookup threw, and a holder whose liveness could not be
      // read is not a holder known to hold nothing — it keeps the fence shut,
      // as does `live`. Enumerated positively rather than written `!== "live"`
      // so a verdict added to this union later falls through to the throw
      // instead of silently widening the opening.
      const nothingLiveHoldsRow =
        holderConflict.holderLiveness === "not_live" ||
        // Unreachable while the `fenced` shape above requires a non-null lock
        // column, but "no holder at all" is the same answer as "no live holder".
        holderConflict.holderLiveness === "no_holder";

      // Ally on #3607: the holder is only half the question, and gating on it
      // alone opened this fence for a caller the server has already marked
      // terminal. The `in_progress` ladder this is meant to be at parity with
      // grants the lock only to an actor run whose status is exactly `running`
      // — `adoptStaleCheckoutRun`'s `actorLive` test, and
      // `runningCheckoutExecutionPatch`, which returns null for anything else.
      // BLO-28441 records why that matters here: a run marked terminal keeps
      // executing for ~10 more minutes while every health signal available to
      // it reads clean. Past this fence sit the execution-stage-participant
      // decision early-return and the approval-comment `done` transition, so
      // without this conjunct run A — already dead — could decide run B's
      // stage whenever B is a never-started holder. The unconditional throw
      // this PR replaced refused that incidentally; this refuses it on purpose.
      //
      // Parity is exact rather than approximate, because the status-blind limb
      // is also mirrored: `resolveSameRunOwnership` grants a run that is its
      // own holder without reading its status, and `runOwnsIssueExecutionLock`
      // above returns `fenced: true` for that same case before reaching here.
      // So this gate governs only the non-owner opening, which is the one the
      // `in_progress` side gates on `running` too.
      //
      // `=== "running"` affirmatively, the same polarity as the holder test: a
      // null status is a row that was not read — absent `actorRunId`, missing
      // run row, or a lookup that threw — and a caller whose own liveness could
      // not be read is not a caller known to be alive. This narrows an opening
      // that did not exist before this PR, so every actor it turns away is one
      // that already received this 409; it cannot refuse anything that used to
      // be allowed, and it cannot reach the never-started-holder case PEN-6282
      // fixed, whose actor is by construction the live run making the request.
      const actorRunIsLive = holderConflict.actorRunStatus === "running";
      if (nothingLiveHoldsRow && actorRunIsLive) {
        return { owned: true as const, fenced: false as const };
      }

      throw conflict("Issue run ownership conflict", {
        issueId: current.id,
        status: current.status,
        assigneeAgentId: current.assigneeAgentId,
        checkoutRunId: current.checkoutRunId,
        executionRunId: current.executionRunId,
        actorAgentId,
        actorRunId,
        reason: "pending_review_stage_locked_by_another_run",
        ...holderConflict,
      });
    },

    release: async (
      id: string,
      actorAgentId?: string,
      actorRunId?: string | null,
      options?: { unassign?: boolean },
    ) => {
      // PEN-6577: the monitor-clear activity row below is logged on `tx`, so its
      // live event is withheld until this transaction commits. A throw skips the
      // drain, which is the point — a rolled-back clear must not have announced
      // itself.
      const publishes: ActivityPublish[] = [];
      const released = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select ${issues.id} from ${issues} where ${issues.id} = ${id} for update`,
        );
        const existing = await tx
          .select()
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows) => rows[0] ?? null);

        if (!existing) return null;
        if (actorAgentId && existing.assigneeAgentId && existing.assigneeAgentId !== actorAgentId) {
          // BLO-27356: a run that owns this issue's lock but is no longer its
          // assignee degrades to relinquishing ONLY the lock.
          //
          // The stale pair "A holds the lock, B is the assignee" is produced by
          // ordinary operation, not abuse — the heartbeat's reassignment
          // lock-release deliberately leaves a `running` holder alone, and an
          // ordinary manager hand-back where the releasing run stays alive
          // re-stamps the lock onto a row that now belongs to B. Refusing
          // outright was directionally right and wrong in granularity: the full
          // release below forces `todo` (and may null `assigneeAgentId`), which would
          // clobber B, but A never needed to reassign the row — only to let go.
          //
          // Two things are deliberately NOT done here (`unassign` is ignored too):
          //   * `status` and `assigneeAgentId` are left untouched, so a recovery
          //     takeover or manager reassignment still wins. No monitor
          //     eligibility patch is needed for the same reason — the two fields
          //     it reconciles against are exactly the two that do not change.
          //   * `cancelStaleIssueContextRuns` is SKIPPED entirely rather than
          //     threaded a `keepRunId`. That parameter is singular, so it cannot
          //     both spare B's run and reap a third foreign run; and cancelling
          //     anything at all is out of scope for an actor relinquishing its
          //     own lock. Skipping needs no new parameter and no exception list.
          if (runOwnsIssueExecutionLock(existing, actorRunId)) {
            const relinquished = await tx
              .update(issues)
              .set({
                checkoutRunId: null,
                executionRunId: null,
                executionAgentNameKey: null,
                executionLockedAt: null,
                updatedAt: new Date(),
              })
              .where(eq(issues.id, id))
              .returning()
              .then((rows) => rows[0] ?? null);
            if (!relinquished) return null;
            const [enrichedRelinquished] = await withIssueLabels(tx, [relinquished]);
            return enrichedRelinquished;
          }
          throw conflict("Only assignee can release issue");
        }
        if (existing.checkoutRunId || existing.executionRunId) {
          const ownerRunIds = [...new Set([
            existing.checkoutRunId,
            existing.executionRunId,
          ].filter((runId): runId is string => Boolean(runId)))].sort();
          const ownerRuns = ownerRunIds.length > 0
            ? await tx
                .select({
                  id: heartbeatRuns.id,
                  status: heartbeatRuns.status,
                  startedAt: heartbeatRuns.startedAt,
                  wakeupRequestId: heartbeatRuns.wakeupRequestId,
                })
                .from(heartbeatRuns)
                .where(inArray(heartbeatRuns.id, ownerRunIds))
                .orderBy(asc(heartbeatRuns.id))
                .for("update")
            : [];
          const ownerRunById = new Map(ownerRuns.map((run) => [run.id, run]));
          const actorOwnsRun = (runId: string | null) => Boolean(runId && actorRunId && runId === actorRunId);
          const ownerIsReleasable = (runId: string | null) =>
            !runId || actorOwnsRun(runId) || isReapableHeartbeatRunRow(ownerRunById.get(runId));

          if (!ownerIsReleasable(existing.checkoutRunId) || !ownerIsReleasable(existing.executionRunId)) {
            throw conflict("Only checkout run can release issue", {
              issueId: existing.id,
              assigneeAgentId: existing.assigneeAgentId,
              checkoutRunId: existing.checkoutRunId,
              executionRunId: existing.executionRunId,
              actorRunId: actorRunId ?? null,
            });
          }

          const cancellation = {
            reason: "Cancelled because the issue was released",
            errorCode: "issue_released",
          };
          for (const runId of ownerRunIds) {
            if (!actorOwnsRun(runId) && !(await cancelNeverStartedOwnerRun(tx, ownerRunById.get(runId), cancellation))) {
              throw conflict("Issue run ownership changed before release", {
                issueId: existing.id,
                ownerRunId: runId,
              });
            }
          }
        }

        // BLO-64417: heartbeats select by assignee, so an agent keeps the row unless it
        // asks to hand it back. User releases still unassign.
        const assigneeAgentId =
          actorAgentId && !options?.unassign ? existing.assigneeAgentId : null;

        // PEN-6571: computed before the write so the audit payload is read off
        // the PRE-clear row. After the `.set` below lands there is nothing left
        // to read it from — that is the whole reason it travels on the return
        // value rather than being re-derived from `updated`.
        const monitorClear = buildIssueMonitorEligibilityClear({
          ...existing,
          status: "todo",
          assigneeAgentId,
        });

        const updated = await tx
          .update(issues)
          .set({
            status: "todo",
            assigneeAgentId,
            checkoutRunId: null,
            executionRunId: null,
            executionAgentNameKey: null,
            executionLockedAt: null,
            // BLO-29597: this branch writes the terminal status itself, so the
            // promotion is already undone and the marker describes a checkout
            // that no longer exists. Leaving it set is inert for the restore
            // path — `restorableCheckoutPromotion` requires `in_progress`, which
            // this write just left — but it leaves `todo` rows carrying
            // `checkout_restore_status = 'blocked'`, and the stranded-blocked
            // census keys on exactly that column. Clear it here so the column
            // means "a live checkout promoted this row from X" and nothing else.
            // The lock-only relinquish branch above deliberately does NOT clear
            // it: that row keeps its status, so its promotion is still pending a
            // restore.
            checkoutRestoreStatus: null,
            updatedAt: new Date(),
            // BLO-28900: release leaves `in_progress`, so a monitor left armed
            // here can never fire again. Reconcile against
            // the post-write shape, not `existing`.
            ...(monitorClear?.patch ?? {}),
          })
          .where(eq(issues.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!updated) return null;
        // PEN-6571: the release route logs `issue.released` with no details at
        // all, so before this the notes this write just nulled left no record
        // anywhere. Logged from the service rather than the route because the
        // destruction happens here, and `release` is reachable from more than
        // one caller.
        if (monitorClear) {
          publishes.push(await logIssueMonitorClearedUndeliverable(tx as unknown as Db, {
            companyId: updated.companyId,
            issueId: updated.id,
            identifier: updated.identifier,
            status: "todo",
            audit: monitorClear.audit,
            source: "issues.release",
          }, { deferPublish: true }));
        }
        // A kept assignee still owns the row, so its queued wakes are not stale.
        if (!updated.assigneeAgentId) {
          await cancelStaleIssueContextRuns({
            companyId: updated.companyId,
            issueId: updated.id,
            reason: "Cancelled because the issue was released",
            errorCode: "issue_released",
          }, tx);
        }
        const [enriched] = await withIssueLabels(tx, [updated]);
        return enriched;
      });
      for (const publish of publishes) await publish();
      return released;
    },

    // BLO-29601: release the execution lock ONLY when no owner run is still executing.
    //
    // Deliberately NOT a flag on `adminForceRelease`. That primitive means force: it
    // clears both lock columns unconditionally, and its follow-up
    // `cancelStaleIssueContextRuns` only cancels never-started runs — so against a
    // `running` owner it detaches the lock and leaves the worker alive, writing to a row
    // whose ownership it no longer holds. That is correct for a board operator breaking a
    // wedged lock by hand, and wrong for any automated sweep. Reusing the force primitive
    // in a non-force context is exactly the confusion this separate name exists to stop.
    //
    // Reapability is `isReapableHeartbeatRunRow` — terminal, or never-started with a null
    // `startedAt` — the single source of truth shared with every other ownership path.
    // Both the issue row and the owner runs are locked FOR UPDATE in one transaction, so
    // a run cannot transition to `running` between the check and the clear.
    releaseExecutionLockIfOwnerReapable: async (
      id: string,
    ): Promise<
      | { outcome: "released"; previous: { checkoutRunId: string | null; executionRunId: string | null } }
      | { outcome: "not_found" }
      | { outcome: "no_lock" }
      | { outcome: "live_owner_run"; liveRunIds: string[] }
    > => {
      const result = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select ${issues.id} from ${issues} where ${issues.id} = ${id} for update`,
        );
        const existing = await tx
          .select({
            id: issues.id,
            companyId: issues.companyId,
            checkoutRunId: issues.checkoutRunId,
            executionRunId: issues.executionRunId,
          })
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows) => rows[0] ?? null);
        if (!existing) return { outcome: "not_found" as const };

        const ownerRunIds = [
          ...new Set(
            [existing.executionRunId, existing.checkoutRunId].filter(
              (runId): runId is string => Boolean(runId),
            ),
          ),
        ].sort();
        if (ownerRunIds.length === 0) return { outcome: "no_lock" as const };

        // Ordered by id and locked, matching `clearStaleExecutionLock`, so two sweeps
        // touching the same pair of runs cannot deadlock against each other.
        const ownerRuns = await tx
          .select({
            id: heartbeatRuns.id,
            status: heartbeatRuns.status,
            startedAt: heartbeatRuns.startedAt,
          })
          .from(heartbeatRuns)
          .where(inArray(heartbeatRuns.id, ownerRunIds))
          .orderBy(asc(heartbeatRuns.id))
          .for("update");
        const ownerRunById = new Map(ownerRuns.map((run) => [run.id, run]));
        const liveRunIds = ownerRunIds.filter(
          (runId) => !isReapableHeartbeatRunRow(ownerRunById.get(runId)),
        );
        if (liveRunIds.length > 0) return { outcome: "live_owner_run" as const, liveRunIds };

        const updated = await tx
          .update(issues)
          .set({
            checkoutRunId: null,
            executionRunId: null,
            executionAgentNameKey: null,
            executionLockedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(issues.id, id))
          .returning({ id: issues.id, companyId: issues.companyId })
          .then((rows) => rows[0] ?? null);
        if (!updated) return { outcome: "not_found" as const };

        return {
          outcome: "released" as const,
          companyId: updated.companyId,
          issueId: updated.id,
          previous: {
            checkoutRunId: existing.checkoutRunId,
            executionRunId: existing.executionRunId,
          },
        };
      });

      if (result.outcome === "released") {
        await cancelStaleIssueContextRuns({
          companyId: result.companyId,
          issueId: result.issueId,
          reason: "Cancelled because the issue execution lock was released as reapable",
          errorCode: "issue_execution_lock_released",
        });
        return { outcome: "released", previous: result.previous };
      }
      return result;
    },

    adminForceRelease: async (id: string, options: { clearAssignee?: boolean } = {}) => {
      const result = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select ${issues.id} from ${issues} where ${issues.id} = ${id} for update`,
        );
        const existing = await tx
          .select({
            id: issues.id,
            checkoutRunId: issues.checkoutRunId,
            executionRunId: issues.executionRunId,
          })
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows) => rows[0] ?? null);
        if (!existing) return null;

        const patch: Partial<typeof issues.$inferInsert> = {
          checkoutRunId: null,
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: new Date(),
        };
        if (options.clearAssignee) {
          patch.assigneeAgentId = null;
        }

        const updated = await tx
          .update(issues)
          .set(patch)
          .where(eq(issues.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!updated) return null;

        const [enriched] = await withIssueLabels(tx, [updated]);
        return {
          issue: enriched,
          previous: {
            checkoutRunId: existing.checkoutRunId,
            executionRunId: existing.executionRunId,
          },
        };
      });
      if (result) {
        await cancelStaleIssueContextRuns({
          companyId: result.issue.companyId,
          issueId: result.issue.id,
          reason: "Cancelled because the issue was force-released",
          errorCode: "issue_force_released",
        });
      }
      return result;
    },
    forceRelease: async (id: string) => {
      const existing = await db
        .select()
        .from(issues)
        .where(eq(issues.id, id))
        .then((rows) => rows[0] ?? null);

      if (!existing) return null;

      const patch: Partial<typeof issues.$inferInsert> = {
        checkoutRunId: null,
        executionRunId: null,
        executionLockedAt: null,
        executionAgentNameKey: null,
        updatedAt: new Date(),
      };
      if (existing.status === "in_progress") {
        patch.status = "todo";
      }

      const updated = await db
        .update(issues)
        .set(patch)
        .where(eq(issues.id, id))
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!updated) return null;
      await cancelStaleIssueContextRuns({
        companyId: updated.companyId,
        issueId: updated.id,
        reason: "Cancelled because the issue was force-released",
        errorCode: "issue_force_released",
      });
      const [enriched] = await withIssueLabels(db, [updated]);
      return enriched;
    },

    listLabels: (companyId: string) =>
      db.select().from(labels).where(eq(labels.companyId, companyId)).orderBy(asc(labels.name), asc(labels.id)),

    getLabelById: (id: string) =>
      db
        .select()
        .from(labels)
        .where(eq(labels.id, id))
        .then((rows) => rows[0] ?? null),

    createLabel: async (companyId: string, data: Pick<typeof labels.$inferInsert, "name" | "color">) => {
      const [created] = await db
        .insert(labels)
        .values({
          companyId,
          name: data.name.trim(),
          color: data.color,
        })
        .returning();
      return created;
    },

    deleteLabel: async (id: string) =>
      db
        .delete(labels)
        .where(eq(labels.id, id))
        .returning()
        .then((rows) => rows[0] ?? null),

    listComments: async (
      issueId: string,
      opts?: {
        afterCommentId?: string | null;
        order?: "asc" | "desc";
        limit?: number | null;
      },
    ) => {
      const order = opts?.order === "asc" ? "asc" : "desc";
      const afterCommentId = opts?.afterCommentId?.trim() || null;
      const limit =
        opts?.limit && opts.limit > 0
          ? Math.min(Math.floor(opts.limit), MAX_ISSUE_COMMENT_PAGE_LIMIT)
          : null;

      const conditions = [eq(issueComments.issueId, issueId)];
      if (afterCommentId) {
        const anchorExists = await db
          .select({ id: issueComments.id })
          .from(issueComments)
          .where(and(eq(issueComments.issueId, issueId), eq(issueComments.id, afterCommentId)))
          .then((rows) => rows[0] ?? null);

        // PEN-4458: an `after` cursor that names no comment on this issue used
        // to `return []`. That made the row count uninterpretable, because an
        // empty array is the ONE answer this endpoint can never produce
        // honestly: a live cursor with no later comments returns zero rows in
        // `asc` only when it is genuinely the newest, and a bad cursor returned
        // the same thing. The caller's question is "has anyone replied since my
        // comment?", so the failure direction was "nobody has answered you" --
        // permanent, silent, and indistinguishable from the all-clear.
        //
        // 400 rather than 404: the issue resolved fine and the route already
        // spends 404 on "Issue not found", so reusing it would require the
        // caller to read `code` to tell a missing THREAD from a missing CURSOR.
        // It also puts this beside the malformed-cursor refusal the route
        // raises, so every bad-`after` answer is one family with one code to
        // branch on.
        if (!anchorExists) {
          throw badRequest("after cursor does not name a comment on this issue", {
            code: "after_cursor_not_found",
            after: afterCommentId,
          });
        }

        // PEN-4458: the keyset boundary is compared INSIDE Postgres and the
        // anchor's timestamp never round-trips through JavaScript.
        //
        // It used to. `created_at` is `timestamptz`, which Postgres stores at
        // MICROSECOND precision, and the anchor was read back into a JS `Date`,
        // which holds MILLISECONDS. Re-binding that truncated value moved the
        // boundary strictly below the anchor's real timestamp, so the
        // comparison stopped meaning what it reads as:
        //
        //   asc  -- `created_at > $truncated` is TRUE for the anchor ITSELF
        //           (its sub-millisecond digits are above the bound), so the
        //           cursor comment came back at the head of every page. ~999
        //           rows in 1000 carry a non-zero microsecond remainder, so
        //           this fired essentially always, and it also re-emitted any
        //           sibling written earlier within the same millisecond.
        //   desc -- the mirror image, and the dangerous one: rows in the
        //           anchor's millisecond that are genuinely EARLIER than it sit
        //           between the truncated bound and the anchor, satisfy neither
        //           `< $truncated` nor `= $truncated`, and were silently
        //           DROPPED from the page.
        //
        // So the two orders disagreed -- `asc` over-returned, `desc`
        // under-returned -- which is the tell that this was never a deliberate
        // inclusive-cursor design. Comparing row-wise against a subquery keeps
        // the boundary at full precision and restores the documented contract:
        // strictly after the cursor, in both orders.
        //
        // The subquery scans the same table as the outer query, so it is
        // aliased: an unqualified self-reference would resolve to the inner
        // range table by shadowing, which is correct but reads as a bug.
        // `alias()` renders the alias in the column list but not in `from`,
        // hence the explicit `as`.
        const anchor = alias(issueComments, ANCHOR_ALIAS);
        const anchorKey = sql`(select ${anchor.createdAt}, ${anchor.id} from ${issueComments} as ${sql.identifier(ANCHOR_ALIAS)} where ${anchor.id} = ${afterCommentId} and ${anchor.issueId} = ${issueId})`;
        conditions.push(
          order === "asc"
            ? sql`(${issueComments.createdAt}, ${issueComments.id}) > ${anchorKey}`
            : sql`(${issueComments.createdAt}, ${issueComments.id}) < ${anchorKey}`,
        );
      }

      const query = db
        .select()
        .from(issueComments)
        .where(and(...conditions))
        .orderBy(
          order === "asc" ? asc(issueComments.createdAt) : desc(issueComments.createdAt),
          order === "asc" ? asc(issueComments.id) : desc(issueComments.id),
        );

      const comments = limit ? await query.limit(limit) : await query;
      const { censorUsernameInLogs } = await instanceSettings.getGeneral();
      const enrichedComments = await enrichCommentsWithDerivedAgentAttribution(comments);
      return enrichedComments.map((comment) => redactIssueComment(comment, censorUsernameInLogs));
    },

    getCommentCursor: async (issueId: string) => {
      const [latest, countRow] = await Promise.all([
        db
          .select({
            latestCommentId: issueComments.id,
            latestCommentAt: issueComments.createdAt,
          })
          .from(issueComments)
          .where(eq(issueComments.issueId, issueId))
          .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
          .limit(1)
          .then((rows) => rows[0] ?? null),
        db
          .select({
            totalComments: sql<number>`count(*)::int`,
          })
          .from(issueComments)
          .where(eq(issueComments.issueId, issueId))
          .then((rows) => rows[0] ?? null),
      ]);

      return {
        totalComments: Number(countRow?.totalComments ?? 0),
        latestCommentId: latest?.latestCommentId ?? null,
        latestCommentAt: latest?.latestCommentAt ?? null,
      };
    },

    getComment: async (commentId: string) => {
      const { censorUsernameInLogs } = await instanceSettings.getGeneral();
      const comment = await db
        .select()
        .from(issueComments)
        .where(eq(issueComments.id, commentId))
        .then((rows) => rows[0] ?? null);
      if (!comment) return null;
      const [enrichedComment] = await enrichCommentsWithDerivedAgentAttribution([comment]);
      return redactIssueComment(enrichedComment ?? comment, censorUsernameInLogs);
    },

    removeComment: async (commentId: string) => {
      const currentUserRedactionOptions = {
        enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
      };

      return db.transaction(async (tx) => {
        const [comment] = await tx
          .delete(issueComments)
          .where(eq(issueComments.id, commentId))
          .returning();

        if (!comment) return null;

        await tx
          .update(issues)
          .set({ updatedAt: new Date() })
          .where(eq(issues.id, comment.issueId));

        return redactIssueComment(comment, currentUserRedactionOptions.enabled);
      });
    },

    tombstoneComment: async (
      commentId: string,
      actor: {
        actorType: "agent" | "user";
        agentId?: string | null;
        userId?: string | null;
        runId?: string | null;
      },
      options?: {
        afterTombstone?: (comment: IssueComment, tx: any) => Promise<void>;
      },
    ) => {
      const currentUserRedactionOptions = {
        enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
      };

      return db.transaction(async (tx) => {
        const now = new Date();
        const [comment] = await tx
          .update(issueComments)
          .set({
            body: DELETED_ISSUE_COMMENT_BODY,
            presentation: null,
            metadata: null,
            deletedAt: now,
            deletedByType: actor.actorType,
            deletedByAgentId: actor.actorType === "agent" ? actor.agentId ?? null : null,
            deletedByUserId: actor.actorType === "user" ? actor.userId ?? null : null,
            deletedByRunId: actor.runId ?? null,
            updatedAt: now,
          })
          .where(and(eq(issueComments.id, commentId), isNull(issueComments.deletedAt)))
          .returning();

        if (!comment) return null;

        await tx
          .update(issues)
          .set({ updatedAt: now })
          .where(eq(issues.id, comment.issueId));

        const redacted = redactIssueComment(comment, currentUserRedactionOptions.enabled);
        await options?.afterTombstone?.(redacted, tx);

        return redacted;
      });
    },

    getCommentByIdempotencyKey: async (
      issueId: string,
      idempotencyKey: string,
      actor: { agentId?: string | null; userId?: string | null },
      dbOrTx: any = db,
    ) => {
      const comment = await dbOrTx
        .select()
        .from(issueComments)
        .where(and(
          eq(issueComments.issueId, issueId),
          eq(issueComments.idempotencyKey, idempotencyKey),
          issueCommentIdempotencyAuthorScope(actor),
          isNull(issueComments.deletedAt),
        ))
        .then((rows: Array<typeof issueComments.$inferSelect>) => rows[0] ?? null);
      if (!comment) return null;

      const currentUserRedactionOptions = {
        enabled: (await instanceSettingsOn(dbOrTx)).general.censorUsernameInLogs,
      };
      return redactIssueComment(comment, currentUserRedactionOptions.enabled);
    },

    /**
     * BLO-31634: rewrite the body of a comment located by its idempotency key.
     *
     * The key is the authorization, not just the lookup. Only a caller able to
     * reproduce the exact `(issue, author, key)` tuple it wrote can reach the
     * row — and the plugin host namespaces plugin keys with the install row's
     * id — so a plugin can edit the comments it authored and nothing else.
     * There is deliberately no update-by-comment-id sibling: that would let
     * anything holding the permission rewrite a human's comment, and no caller
     * needs it.
     *
     * Returns null when no live row matches — a keyless (pre-0206) row, a
     * soft-deleted one, or another author's. Callers must treat null as "not
     * mine to edit" rather than retrying without the key.
     *
     * Concurrent callers converge: this is a single UPDATE, so two deliveries
     * carrying the same edit both write the same body and neither inserts.
     */
    updateCommentByIdempotencyKey: async (
      issueId: string,
      idempotencyKey: string,
      body: string,
      actor: { agentId?: string | null; userId?: string | null },
      dbOrTx: any = db,
    ) => {
      const currentUserRedactionOptions = {
        enabled: (await instanceSettingsOn(dbOrTx)).general.censorUsernameInLogs,
      };
      const now = new Date();
      const [comment] = await dbOrTx
        .update(issueComments)
        .set({
          body: redactCurrentUserText(body, currentUserRedactionOptions),
          updatedAt: now,
        })
        .where(and(
          eq(issueComments.issueId, issueId),
          eq(issueComments.idempotencyKey, idempotencyKey),
          issueCommentIdempotencyAuthorScope(actor),
          isNull(issueComments.deletedAt),
        ))
        .returning();

      if (!comment) return null;

      // The `issue_comments` activity trigger (0076) is AFTER INSERT only, so an
      // edit would otherwise leave the thread's recency untouched. Bump the
      // issue the same way `addComment` does and let the BEFORE UPDATE trigger
      // on `issues` mirror it into `last_activity_at`.
      await dbOrTx
        .update(issues)
        .set({ updatedAt: now })
        .where(eq(issues.id, issueId));

      return redactIssueComment(comment, currentUserRedactionOptions.enabled);
    },

    markCommentIdempotencyProcessed: async (commentId: string, dbOrTx: any = db) => {
      await dbOrTx
        .update(issueComments)
        .set({ idempotencyProcessedAt: new Date() })
        .where(and(
          eq(issueComments.id, commentId),
          isNotNull(issueComments.idempotencyKey),
          isNull(issueComments.idempotencyProcessedAt),
          isNull(issueComments.deletedAt),
        ));
    },

    addComment: async (
      issueId: string,
      body: string,
      actor: { agentId?: string; userId?: string; runId?: string | null },
      options?: {
        authorType?: IssueCommentAuthorType | null;
        presentation?: IssueCommentPresentation | null;
        metadata?: IssueCommentMetadata | null;
        idempotencyKey?: string | null;
        sourceTrust?: typeof issueComments.$inferInsert.sourceTrust;
        createdAt?: Date | string | null;
        /**
         * Fencing generation the caller must still hold for this comment to be
         * written. Set only by the plugin RPC host. Unlike `update`/`create`,
         * this function does not open its own transaction, so the caller must
         * supply one via `dbOrTx` — enforced below rather than silently
         * degraded. See `plugin-fencing.ts`.
         */
        fencingPrecondition?: ResolvedPluginFencingPrecondition | null;
      },
      dbOrTx: any = db,
    ) => {
      if (options?.fencingPrecondition && dbOrTx === db) {
        // A share lock is only a lock for as long as its transaction lives. On
        // the default handle each statement autocommits, so the lock would be
        // released before the insert and this would degrade back into the
        // check-before-act barrier it exists to replace. Fail loudly instead of
        // appearing to fence.
        throw new Error(
          "issues.addComment with a fencingPrecondition requires an explicit transaction",
        );
      }
      await assertPluginFencingGeneration(dbOrTx, options?.fencingPrecondition);

      const issue = await dbOrTx
        .select({ companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows: Array<{ companyId: string }>) => rows[0] ?? null);

      if (!issue) throw notFound("Issue not found");

      const currentUserRedactionOptions = {
        enabled: (await instanceSettingsOn(dbOrTx)).general.censorUsernameInLogs,
      };
      const redactedBody = redactCurrentUserText(body, currentUserRedactionOptions);
      const authorType = issueCommentAuthorTypeSchema.parse(
        options?.authorType ?? (actor.agentId ? "agent" : actor.userId ? "user" : "system"),
      );
      assertIssueCommentAuthorTypeAllowed(actor, authorType);
      const presentation = issueCommentPresentationSchema.nullable().parse(options?.presentation ?? null);
      const metadata = issueCommentMetadataSchema.nullable().parse(options?.metadata ?? null);
      const createdAt = options?.createdAt ? new Date(options.createdAt) : null;
      const [insertedComment] = await dbOrTx
        .insert(issueComments)
        .values({
          companyId: issue.companyId,
          issueId,
          authorAgentId: actor.agentId ?? null,
          authorUserId: actor.userId ?? null,
          authorType,
          createdByRunId: actor.runId ?? null,
          idempotencyKey: options?.idempotencyKey ?? null,
          body: redactedBody,
          presentation,
          metadata,
          sourceTrust: options?.sourceTrust ?? null,
          ...(createdAt && !Number.isNaN(createdAt.getTime()) ? { createdAt } : {}),
        })
        .onConflictDoNothing()
        .returning();

      const comment = insertedComment ?? (options?.idempotencyKey
        ? await dbOrTx
            .select()
            .from(issueComments)
            .where(and(
              eq(issueComments.issueId, issueId),
              eq(issueComments.idempotencyKey, options.idempotencyKey),
              issueCommentIdempotencyAuthorScope(actor),
              isNull(issueComments.deletedAt),
            ))
            .then((rows: Array<typeof issueComments.$inferSelect>) => rows[0] ?? null)
        : null);

      if (!comment) throw conflict("Issue comment idempotency conflict");

      if (!insertedComment) {
        return {
          ...redactIssueComment(comment, currentUserRedactionOptions.enabled),
          deduplicated: true as const,
        };
      }

      // Update issue's updatedAt so comment activity is reflected in recency sorting
      await dbOrTx
        .update(issues)
        .set({ updatedAt: new Date() })
        .where(eq(issues.id, issueId));

      return redactIssueComment(comment, currentUserRedactionOptions.enabled);
    },

    createAttachment: async (input: {
      issueId: string;
      issueCommentId?: string | null;
      provider: string;
      objectKey: string;
      contentType: string;
      byteSize: number;
      sha256: string;
      originalFilename?: string | null;
      createdByAgentId?: string | null;
      createdByUserId?: string | null;
    }) => {
      const issue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, input.issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");

      if (input.issueCommentId) {
        const comment = await db
          .select({ id: issueComments.id, companyId: issueComments.companyId, issueId: issueComments.issueId })
          .from(issueComments)
          .where(eq(issueComments.id, input.issueCommentId))
          .then((rows) => rows[0] ?? null);
        if (!comment) throw notFound("Issue comment not found");
        if (comment.companyId !== issue.companyId || comment.issueId !== issue.id) {
          throw unprocessable("Attachment comment must belong to same issue and company");
        }
      }

      return db.transaction(async (tx) => {
        const [asset] = await tx
          .insert(assets)
          .values({
            companyId: issue.companyId,
            provider: input.provider,
            objectKey: input.objectKey,
            contentType: input.contentType,
            byteSize: input.byteSize,
            sha256: input.sha256,
            originalFilename: input.originalFilename ?? null,
            createdByAgentId: input.createdByAgentId ?? null,
            createdByUserId: input.createdByUserId ?? null,
          })
          .returning();

        const [attachment] = await tx
          .insert(issueAttachments)
          .values({
            companyId: issue.companyId,
            issueId: issue.id,
            assetId: asset.id,
            issueCommentId: input.issueCommentId ?? null,
          })
          .returning();

        return {
          id: attachment.id,
          companyId: attachment.companyId,
          issueId: attachment.issueId,
          issueCommentId: attachment.issueCommentId,
          assetId: attachment.assetId,
          provider: asset.provider,
          objectKey: asset.objectKey,
          contentType: asset.contentType,
          byteSize: asset.byteSize,
          sha256: asset.sha256,
          originalFilename: asset.originalFilename,
          createdByAgentId: asset.createdByAgentId,
          createdByUserId: asset.createdByUserId,
          createdAt: attachment.createdAt,
          updatedAt: attachment.updatedAt,
        };
      });
    },

    listAttachments: async (issueId: string) =>
      db
        .select({
          id: issueAttachments.id,
          companyId: issueAttachments.companyId,
          issueId: issueAttachments.issueId,
          issueCommentId: issueAttachments.issueCommentId,
          assetId: issueAttachments.assetId,
          provider: assets.provider,
          objectKey: assets.objectKey,
          contentType: assets.contentType,
          byteSize: assets.byteSize,
          sha256: assets.sha256,
          originalFilename: assets.originalFilename,
          createdByAgentId: assets.createdByAgentId,
          createdByUserId: assets.createdByUserId,
          createdAt: issueAttachments.createdAt,
          updatedAt: issueAttachments.updatedAt,
        })
        .from(issueAttachments)
        .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
        .where(eq(issueAttachments.issueId, issueId))
        .orderBy(desc(issueAttachments.createdAt)),

    getAttachmentById: async (id: string) =>
      db
        .select({
          id: issueAttachments.id,
          companyId: issueAttachments.companyId,
          issueId: issueAttachments.issueId,
          issueCommentId: issueAttachments.issueCommentId,
          assetId: issueAttachments.assetId,
          provider: assets.provider,
          objectKey: assets.objectKey,
          contentType: assets.contentType,
          byteSize: assets.byteSize,
          sha256: assets.sha256,
          originalFilename: assets.originalFilename,
          createdByAgentId: assets.createdByAgentId,
          createdByUserId: assets.createdByUserId,
          createdAt: issueAttachments.createdAt,
          updatedAt: issueAttachments.updatedAt,
        })
        .from(issueAttachments)
        .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
        .where(eq(issueAttachments.id, id))
        .then((rows) => rows[0] ?? null),

    removeAttachment: async (id: string) =>
      db.transaction(async (tx) => {
        const existing = await tx
          .select({
            id: issueAttachments.id,
            companyId: issueAttachments.companyId,
            issueId: issueAttachments.issueId,
            issueCommentId: issueAttachments.issueCommentId,
            assetId: issueAttachments.assetId,
            provider: assets.provider,
            objectKey: assets.objectKey,
            contentType: assets.contentType,
            byteSize: assets.byteSize,
            sha256: assets.sha256,
            originalFilename: assets.originalFilename,
            createdByAgentId: assets.createdByAgentId,
            createdByUserId: assets.createdByUserId,
            createdAt: issueAttachments.createdAt,
            updatedAt: issueAttachments.updatedAt,
          })
          .from(issueAttachments)
          .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
          .where(eq(issueAttachments.id, id))
          .then((rows) => rows[0] ?? null);
        if (!existing) return null;

        await tx.delete(issueAttachments).where(eq(issueAttachments.id, id));
        await tx.delete(assets).where(eq(assets.id, existing.assetId));
        return existing;
      }),

    findMentionedAgents: async (companyId: string, body: string) => {
      const explicitAgentMentionIds = extractAgentMentionIds(body);
      if (explicitAgentMentionIds.length === 0) return [];

      const rows = await db.select({ id: agents.id })
        .from(agents).where(eq(agents.companyId, companyId));
      const companyAgentIds = new Set(rows.map((agent) => agent.id));
      return explicitAgentMentionIds.filter((agentId) => companyAgentIds.has(agentId));
    },

    findMentionedProjectIds: async (
      issueId: string,
      opts?: { includeCommentBodies?: boolean },
    ) => {
      const issue = await db
        .select({
          companyId: issues.companyId,
          title: issues.title,
          description: issues.description,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) return [];

      const mentionedIds = new Set<string>();
      for (const source of [issue.title, issue.description ?? ""]) {
        for (const projectId of extractProjectMentionIds(source)) {
          mentionedIds.add(projectId);
        }
      }

      if (opts?.includeCommentBodies !== false) {
        const comments = await db
          .select({ body: issueComments.body })
          .from(issueComments)
          .where(and(eq(issueComments.issueId, issueId), isNull(issueComments.deletedAt)));

        for (const comment of comments) {
          for (const projectId of extractProjectMentionIds(comment.body)) {
            mentionedIds.add(projectId);
          }
        }
      }

      if (mentionedIds.size === 0) return [];

      const rows = await db
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.companyId, issue.companyId),
            inArray(projects.id, [...mentionedIds]),
          ),
        );
      const valid = new Set(rows.map((row) => row.id));
      return [...mentionedIds].filter((projectId) => valid.has(projectId));
    },

    getAncestors: async (issueId: string) => {
      const raw: Array<{
        id: string; identifier: string | null; title: string; description: string | null;
        status: string; priority: string;
        assigneeAgentId: string | null; projectId: string | null; goalId: string | null;
      }> = [];
      const visited = new Set<string>([issueId]);
      const start = await db.select().from(issues).where(eq(issues.id, issueId)).then(r => r[0] ?? null);
      let currentId = start?.parentId ?? null;
      // BLO-28635: the walk was unscoped, so a cross-company parent_id leaked the
      // foreign ancestor's title, description, assignee, project and goal into
      // GET /issues/:id and the heartbeat context — the same shape as BLO-23207's
      // unscoped loadProject. Scope the walk; a foreign ancestor now truncates it.
      while (start && currentId && !visited.has(currentId) && raw.length < 50) {
        visited.add(currentId);
        const parent = await db.select({
          id: issues.id, identifier: issues.identifier, title: issues.title, description: issues.description,
          status: issues.status, priority: issues.priority,
          assigneeAgentId: issues.assigneeAgentId, projectId: issues.projectId,
          goalId: issues.goalId, parentId: issues.parentId,
        }).from(issues)
          .where(and(eq(issues.id, currentId), eq(issues.companyId, start.companyId)))
          .then(r => r[0] ?? null);
        if (!parent) break;
        raw.push({
          id: parent.id, identifier: parent.identifier ?? null, title: parent.title, description: parent.description ?? null,
          status: parent.status, priority: parent.priority,
          assigneeAgentId: parent.assigneeAgentId ?? null,
          projectId: parent.projectId ?? null, goalId: parent.goalId ?? null,
        });
        currentId = parent.parentId ?? null;
      }

      // Batch-fetch referenced projects and goals
      const projectIds = [...new Set(raw.map(a => a.projectId).filter((id): id is string => id != null))];
      const goalIds = [...new Set(raw.map(a => a.goalId).filter((id): id is string => id != null))];

      const projectMap = new Map<string, {
        id: string;
        name: string;
        description: string | null;
        status: string;
        goalId: string | null;
        workspaces: Array<{
          id: string;
          companyId: string;
          projectId: string;
          name: string;
          cwd: string | null;
          repoUrl: string | null;
          repoRef: string | null;
          metadata: Record<string, unknown> | null;
          isPrimary: boolean;
          createdAt: Date;
          updatedAt: Date;
        }>;
        primaryWorkspace: {
          id: string;
          companyId: string;
          projectId: string;
          name: string;
          cwd: string | null;
          repoUrl: string | null;
          repoRef: string | null;
          metadata: Record<string, unknown> | null;
          isPrimary: boolean;
          createdAt: Date;
          updatedAt: Date;
        } | null;
      }>();
      const goalMap = new Map<string, { id: string; title: string; description: string | null; level: string; status: string }>();

      if (projectIds.length > 0) {
        const workspaceRows = await db
          .select()
          .from(projectWorkspaces)
          .where(and(eq(projectWorkspaces.companyId, start!.companyId), inArray(projectWorkspaces.projectId, projectIds)))
          .orderBy(desc(projectWorkspaces.isPrimary), asc(projectWorkspaces.createdAt), asc(projectWorkspaces.id));
        const workspaceMap = new Map<string, Array<(typeof workspaceRows)[number]>>();
        for (const workspace of workspaceRows) {
          const existing = workspaceMap.get(workspace.projectId);
          if (existing) existing.push(workspace);
          else workspaceMap.set(workspace.projectId, [workspace]);
        }

        const rows = await db.select({
          id: projects.id, name: projects.name, description: projects.description,
          status: projects.status, goalId: projects.goalId,
        }).from(projects).where(and(eq(projects.companyId, start!.companyId), inArray(projects.id, projectIds)));
        for (const r of rows) {
          const projectWorkspaceRows = workspaceMap.get(r.id) ?? [];
          const workspaces = projectWorkspaceRows.map((workspace) => ({
            id: workspace.id,
            companyId: workspace.companyId,
            projectId: workspace.projectId,
            name: workspace.name,
            cwd: workspace.cwd,
            repoUrl: workspace.repoUrl ?? null,
            repoRef: workspace.repoRef ?? null,
            metadata: (workspace.metadata as Record<string, unknown> | null) ?? null,
            isPrimary: workspace.isPrimary,
            createdAt: workspace.createdAt,
            updatedAt: workspace.updatedAt,
          }));
          const explicitPrimaryWorkspace = workspaces.find((workspace) => workspace.isPrimary) ?? null;
          const primaryWorkspace = explicitPrimaryWorkspace ?? workspaces[0] ?? null;
          // BLO-26184: same silent-guess shape as projects.ts's pickPrimaryWorkspace —
          // surface it on the same fallback counter/log rather than a second blind spot.
          if (!explicitPrimaryWorkspace && workspaces.length > 1) {
            recordProjectPrimaryWorkspaceFallback(r.id);
          }
          projectMap.set(r.id, {
            ...r,
            workspaces,
            primaryWorkspace,
          });
          // Also collect goalIds from projects
          if (r.goalId && !goalIds.includes(r.goalId)) goalIds.push(r.goalId);
        }
      }

      if (start && goalIds.length > 0) {
        const rows = await db.select({
          id: goals.id, title: goals.title, description: goals.description,
          level: goals.level, status: goals.status,
        }).from(goals).where(and(eq(goals.companyId, start.companyId), inArray(goals.id, goalIds)));
        for (const r of rows) goalMap.set(r.id, r);
      }

      return raw.map(a => ({
        ...a,
        project: a.projectId ? projectMap.get(a.projectId) ?? null : null,
        goal: a.goalId ? goalMap.get(a.goalId) ?? null : null,
      }));
    },
  };

  addCommentPort = service.addComment as SchedulerHeartbeatAddComment;
  return service;
}
