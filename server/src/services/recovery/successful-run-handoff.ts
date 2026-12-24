import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, agents, heartbeatRuns, issues } from "@paperclipai/db";
import { ISSUE_STATUS_ADJUDICATION_CARRIER_NOTICE, ISSUE_STATUS_ADJUDICATION_DOCUMENT_ROUTE } from "@paperclipai/shared";
import type { IssueCommentMetadata, IssueCommentPresentation, RunLivenessState } from "@paperclipai/shared";
import { withRecoveryModelProfileHint } from "./model-profile-hint.js";
import { isAlertEscalationLadderOriginKind } from "./origins.js";

export const FINISH_SUCCESSFUL_RUN_HANDOFF_REASON = "finish_successful_run_handoff";
export const SUCCESSFUL_RUN_MISSING_STATE_REASON = "successful_run_missing_state";
export const DEFAULT_MAX_SUCCESSFUL_RUN_HANDOFF_ATTEMPTS = 1;
/**
 * The two notice bodies are PREFIX + carrier sentence, and the prefix is the
 * part that is matched (PEN-7126).
 *
 * The prefixes are the exact bodies these notices carried before the carrier
 * sentence was appended, so every historical comment still classifies: three
 * independent matchers read them — `isSuccessfulRunHandoffRequiredNoticeBody`
 * below, the de-dup predicate in `heartbeat.ts`, and `isSuccessfulRunHandoffComment`
 * in `ui/src/lib/successful-run-handoff.ts` — and the first two used EQUALITY,
 * so lengthening the body without this split would have silently stopped
 * matching every notice already in the database.
 *
 * Why lengthen them at all: these two sentences assert a requirement and name
 * no mechanism. The only surface that named the carrier was the done gate's
 * 422, which a `status_only` run never triggers, because such a run records its
 * verdict and ends without attempting the close. See
 * `ISSUE_STATUS_ADJUDICATION_CARRIER_NOTICE` for the measurement.
 */
export const SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_PREFIX =
  "Paperclip needs a disposition before this issue can continue.";
export const SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_NOTICE_PREFIX =
  "Paperclip could not resolve this issue's missing disposition automatically. The issue is blocked on a recovery owner.";
export const SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_BODY =
  `${SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_PREFIX} ${ISSUE_STATUS_ADJUDICATION_CARRIER_NOTICE}`;
export const SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_NOTICE_BODY =
  `${SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_NOTICE_PREFIX} ${ISSUE_STATUS_ADJUDICATION_CARRIER_NOTICE}`;
export const LEGACY_SUCCESSFUL_RUN_HANDOFF_NOTICE_PREFIXES = [
  "## This issue still needs a next step",
  "## Successful run missing issue disposition",
] as const;

export const SUCCESSFUL_RUN_HANDOFF_OPTIONS = [
  "mark_done_or_cancelled",
  "send_for_review_or_ask_for_input",
  "mark_blocked",
  "delegate_or_continue_from_checkpoint",
] as const;

const PRODUCTIVE_SUCCESS_LIVENESS_STATES = new Set<RunLivenessState>([
  "advanced",
  "completed",
  "blocked",
  "needs_followup",
]);

const IDEMPOTENT_HANDOFF_WAKE_STATUSES = [
  "queued",
  "deferred_issue_execution",
  "claimed",
  "completed",
];
const IDEMPOTENT_HANDOFF_WAKE_STATUS_SET = new Set<string>(IDEMPOTENT_HANDOFF_WAKE_STATUSES);

export function isIdempotentFinishSuccessfulRunHandoffWakeStatus(status: string) {
  return IDEMPOTENT_HANDOFF_WAKE_STATUS_SET.has(status);
}

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;
// `originKind` is REQUIRED, not `Partial`, and that is the whole point: the
// PEN-2918 alert-row guard below reads it, and the only production caller
// projects this row by hand. Declaring it optional would let that projection
// omit the column, `originKind` would read `undefined`, the guard would
// silently never fire, and every test in this file would still pass. Required
// makes the compiler refuse the omission instead.
export type IssueRow = Pick<
  typeof issues.$inferSelect,
  "id" | "companyId" | "identifier" | "title" | "status" | "workMode" | "assigneeAgentId" | "assigneeUserId" | "executionState" | "originKind"
> & Partial<Pick<typeof issues.$inferSelect, "checkoutRestoreStatus">>;
type AgentRow = Pick<typeof agents.$inferSelect, "id" | "companyId" | "status">;
type NoticeIssue = Pick<typeof issues.$inferSelect, "id" | "identifier" | "title" | "status">;
type NoticeRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "status">;
type NoticeAgent = Pick<typeof agents.$inferSelect, "id" | "name">;
type NullableNoticeAgent = NoticeAgent | null | undefined;
type NullableNoticeIssue = NoticeIssue | null | undefined;
type NullableNoticeRun = NoticeRun | null | undefined;

export type SuccessfulRunHandoffNotice = {
  body: string;
  presentation: IssueCommentPresentation;
  metadata: IssueCommentMetadata;
};

export function noticeMetadataReferencesRecoveryAction(
  metadata: IssueCommentMetadata | null | undefined,
  recoveryActionId: string,
) {
  return (metadata?.sections ?? []).some((section) =>
    section.rows.some((row) =>
      row.type === "key_value" &&
      row.label === "Recovery action" &&
      row.value === recoveryActionId,
    ),
  );
}

export type SuccessfulRunHandoffDecision =
  | {
      kind: "enqueue";
      targetAgentId: string;
      idempotencyKey: string;
      payload: Record<string, unknown>;
      contextSnapshot: Record<string, unknown>;
      instruction: string;
    }
  | {
      kind: "skip";
      reason: string;
    };

const SUCCESSFUL_RUN_HANDOFF_VALID_PATH_SKIP_REASONS = new Set([
  "issue has execution policy state",
  "active routine continuation owns the next action",
  "alert escalation ladder owns the next action",
  "issue already has an active execution path",
  "issue already has a queued or deferred wake",
  "pending interaction or approval owns the next action",
  "persisted issue monitor owns the next action",
  "explicit blocker path owns the next action",
  "open recovery issue owns the ambiguity",
  "issue is under an active pause hold",
  "corrective handoff wake already exists for this source run",
]);

export function isSuccessfulRunHandoffValidPathSkip(
  decision: SuccessfulRunHandoffDecision,
): decision is Extract<SuccessfulRunHandoffDecision, { kind: "skip" }> {
  return decision.kind === "skip" && SUCCESSFUL_RUN_HANDOFF_VALID_PATH_SKIP_REASONS.has(decision.reason);
}

function metadataText(value: unknown, fallback = "unknown") {
  const text = typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
  const resolved = text.length > 0 ? text : fallback;
  return resolved.length > 2000 ? `${resolved.slice(0, 1997)}...` : resolved;
}

// BLO-48950: link-row titles/names are capped by `issueCommentMetadataRowSchema`
// (issue_link title 240, agent_link name 160) but the values come from unbounded
// columns. One ~300-char issue title failed the whole notice on every stranded pass,
// so that issue was never escalated. Returns undefined for blank input because the
// schema also requires min(1) after trim.
function boundedLinkText(value: string | null | undefined, max: number) {
  const text = value?.trim() ?? "";
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 3).trimEnd()}...` : text;
}

function keyValueRow(label: string, value: unknown): IssueCommentMetadata["sections"][number]["rows"][number] {
  return { type: "key_value", label, value: metadataText(value) };
}

function issueLinkRow(
  label: string,
  issue: NullableNoticeIssue,
): IssueCommentMetadata["sections"][number]["rows"][number] {
  if (!issue) return keyValueRow(label, "unknown");
  return {
    type: "issue_link",
    label,
    issueId: issue.id,
    identifier: issue.identifier,
    title: boundedLinkText(issue.title, 240),
  };
}

function runLinkRow(
  label: string,
  run: NullableNoticeRun,
): IssueCommentMetadata["sections"][number]["rows"][number] {
  if (!run) return keyValueRow(label, "unknown");
  return { type: "run_link", label, runId: run.id, title: run.status };
}

function agentLinkRow(
  label: string,
  agent: NullableNoticeAgent,
): IssueCommentMetadata["sections"][number]["rows"][number] {
  if (!agent) return keyValueRow(label, "unknown");
  return { type: "agent_link", label, agentId: agent.id, name: boundedLinkText(agent.name, 160) };
}

function systemNoticePresentation(input: {
  tone: IssueCommentPresentation["tone"];
  title: string;
}): IssueCommentPresentation {
  return {
    kind: "system_notice",
    tone: input.tone,
    title: input.title,
    detailsDefaultOpen: false,
  };
}

export function isSuccessfulRunHandoffRequiredNoticeBody(body: string) {
  const trimmed = body.trim();
  // Prefix, not equality: see the note on the notice constants above. A body
  // stored before the carrier sentence was appended is the prefix exactly, and
  // an equality test here would stop recognising it.
  return trimmed.startsWith(SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_PREFIX) ||
    LEGACY_SUCCESSFUL_RUN_HANDOFF_NOTICE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function buildSuccessfulRunHandoffRequiredNotice(input: {
  issue: NoticeIssue;
  run: NoticeRun;
  agent: NoticeAgent;
  detectedProgressSummary: string;
}): SuccessfulRunHandoffNotice {
  return {
    body: SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_BODY,
    presentation: systemNoticePresentation({
      tone: "warning",
      title: "Missing issue disposition",
    }),
    metadata: {
      version: 1,
      sourceRunId: input.run.id,
      sections: [
        {
          title: "Required action",
          rows: [
            issueLinkRow("Source issue", input.issue),
            agentLinkRow("Assignee", input.agent),
            keyValueRow("Missing disposition", "clear_next_step"),
            keyValueRow(
              "Valid dispositions",
              "done, cancelled, in_review with an owner, blocked with blockers, delegated follow-up, or explicit continuation",
            ),
            // PEN-7126: the row above enumerates the dispositions and says
            // nothing about where one is RECORDED, which is the half every
            // looping review run already had right. This is the half they did
            // not: the corrective wake for this notice is status-only, and on
            // that lane a refused close is cleared by this document and by
            // nothing else.
            keyValueRow("Status-only close carrier", ISSUE_STATUS_ADJUDICATION_DOCUMENT_ROUTE),
          ],
        },
        {
          title: "Run evidence",
          rows: [
            runLinkRow("Successful run", input.run),
            keyValueRow("Run status", input.run.status),
            keyValueRow("Normalized cause", SUCCESSFUL_RUN_MISSING_STATE_REASON),
            keyValueRow("Detected progress", input.detectedProgressSummary),
            keyValueRow("Automatic retry", "one corrective handoff wake queued"),
          ],
        },
      ],
    },
  };
}

export function buildSuccessfulRunHandoffExhaustedNotice(input: {
  issue: NoticeIssue;
  sourceRun: NullableNoticeRun;
  correctiveRun: NullableNoticeRun;
  sourceAssignee: NullableNoticeAgent;
  recoveryIssue: NullableNoticeIssue;
  recoveryActionId?: string | null;
  recoveryOwner: NullableNoticeAgent;
  latestIssueStatus: string;
  latestHandoffRunStatus: string;
  missingDisposition: string;
}): SuccessfulRunHandoffNotice {
  return {
    body: SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_NOTICE_BODY,
    presentation: systemNoticePresentation({
      tone: "danger",
      title: "Missing disposition recovery blocked",
    }),
    metadata: {
      version: 1,
      sourceRunId: input.sourceRun?.id ?? null,
      sections: [
        {
          title: "Recovery owner",
          rows: [
            issueLinkRow("Source issue", input.issue),
            input.recoveryActionId
              ? keyValueRow("Recovery action", input.recoveryActionId)
              : issueLinkRow("Recovery issue", input.recoveryIssue),
            agentLinkRow("Recovery owner", input.recoveryOwner),
            agentLinkRow("Source assignee", input.sourceAssignee),
            keyValueRow("Suggested action", "choose and record a valid issue disposition without copying transcript content"),
          ],
        },
        {
          title: "Run evidence",
          rows: [
            runLinkRow("Source run", input.sourceRun),
            runLinkRow("Corrective handoff run", input.correctiveRun),
            keyValueRow("Latest issue status", input.latestIssueStatus),
            keyValueRow("Latest handoff run status", input.latestHandoffRunStatus),
            keyValueRow("Normalized cause", SUCCESSFUL_RUN_MISSING_STATE_REASON),
            keyValueRow("Missing disposition", input.missingDisposition),
          ],
        },
      ],
    },
  };
}

export function buildFinishSuccessfulRunHandoffIdempotencyKey(input: {
  issueId: string;
  sourceRunId: string;
  attempt?: number;
}) {
  return [
    FINISH_SUCCESSFUL_RUN_HANDOFF_REASON,
    input.issueId,
    input.sourceRunId,
    String(input.attempt ?? 1),
  ].join(":");
}

export async function findExistingFinishSuccessfulRunHandoffWake(
  db: Db,
  input: {
    companyId: string;
    idempotencyKey: string;
  },
) {
  return db
    .select({ id: agentWakeupRequests.id, status: agentWakeupRequests.status })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, input.companyId),
        eq(agentWakeupRequests.idempotencyKey, input.idempotencyKey),
        inArray(agentWakeupRequests.status, IDEMPOTENT_HANDOFF_WAKE_STATUSES),
      ),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);
}

function readRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function readString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isCorrectiveHandoffRun(run: HeartbeatRunRow) {
  const context = readRecord(run.contextSnapshot);
  return context.handoffRequired === true ||
    readString(context.wakeReason) === FINISH_SUCCESSFUL_RUN_HANDOFF_REASON;
}

function isIssueMonitorMaintenanceRun(run: HeartbeatRunRow) {
  const context = readRecord(run.contextSnapshot);
  const wakeReason = readString(context.wakeReason);
  const source = readString(context.source);
  return Boolean(wakeReason?.startsWith("issue_monitor") || source?.startsWith("issue.monitor"));
}

function isGithubPrReviewRun(run: HeartbeatRunRow) {
  const context = readRecord(run.contextSnapshot);
  const reviewKind = readString(context.reviewKind);
  return reviewKind === "pr_review";
}

// Informational PR events only. Actionable ones (review_gate_failed,
// review_feedback, merge_queue_evicted, ...) keep the corrective handoff, and
// an unlisted future reason fails closed to it as well.
const INFORMATIONAL_GITHUB_PR_WAKE_REASONS = new Set([
  "github_pr_review_submitted",
  "github_pr_review_requested",
  "github_pr_closed",
]);

function isGithubPrEventWake(run: HeartbeatRunRow) {
  const wakeReason = readString(readRecord(run.contextSnapshot).wakeReason);
  return wakeReason !== null && INFORMATIONAL_GITHUB_PR_WAKE_REASONS.has(wakeReason);
}

function hasPreservedMissingJobOutcome(run: HeartbeatRunRow) {
  if (!run.resultJson || typeof run.resultJson !== "object" || Array.isArray(run.resultJson)) return false;
  const recovery = (run.resultJson as Record<string, unknown>).externalLifecycleRecovery;
  return Boolean(
    recovery &&
    typeof recovery === "object" &&
    !Array.isArray(recovery) &&
    (recovery as Record<string, unknown>).reason === "job_missing_recorded_outcome_preserved",
  );
}

function isCommentDrivenWake(run: HeartbeatRunRow) {
  const context = readRecord(run.contextSnapshot);
  const wakeReason = readString(context.wakeReason);
  return wakeReason === "issue_commented" ||
    wakeReason === "issue_comment_mentioned" ||
    wakeReason === "issue_reopened_via_comment" ||
    wakeReason === "linear_comment";
}

function isProductiveSuccessfulRun(input: {
  livenessState: RunLivenessState | null;
  detectedProgressSummary: string | null;
}) {
  if (input.livenessState && PRODUCTIVE_SUCCESS_LIVENESS_STATES.has(input.livenessState)) return true;
  return Boolean(input.detectedProgressSummary);
}

/**
 * Which recovery lane the corrective wake is dispatched on.
 *
 * Resolved once in `decideSuccessfulRunHandoff` and threaded into both the guard
 * context and the instruction text, so the wake can never bar an agent from a
 * document write while dispatching it on a lane that permits one. Before
 * BLO-23197 the instruction re-derived that sentence from `issue.workMode`
 * independently, so any escalation not keyed on `workMode` would have
 * contradicted its own payload.
 *
 * PEN-7126 widened the same invariant one step: the status-only arm of that
 * sentence was itself wrong, because the status-only bar exempts one document
 * key, and a flat prohibition talked a compliant run out of the only write that
 * clears its own close.
 */
export type SuccessfulRunHandoffWorkClass = "planning_only" | "status_only";

export function buildSuccessfulRunHandoffInstruction(input: {
  issueIdentifier: string | null;
  sourceRunId: string;
  workClass: SuccessfulRunHandoffWorkClass;
}) {
  const issueLabel = input.issueIdentifier ?? "this issue";
  const isPlanningContinuation = input.workClass === "planning_only";
  return [
    `Your previous run on ${issueLabel} succeeded, but the issue is still in \`in_progress\` and Paperclip cannot identify a valid issue disposition.`,
    "",
    isPlanningContinuation
      ? "This is a normal-model planning continuation. Complete the required plan or issue-document update, then record a disposition. Do not begin implementation."
      : "This is a status-only retry to the original agent. Record a disposition; do not start new work.",
    "",
    isPlanningContinuation
      ? "Finish the planning deliverable, then choose **exactly one** outcome and perform the matching Paperclip action:"
      : "Resolve the missing disposition before creating or revising any new artifacts. Choose **exactly one** outcome and perform the matching Paperclip action:",
    "",
    "**Is the issue finished?**",
    "1. Mark it `done` only after verifying the acceptance criteria and one qualifying completion artifact: a committed, remotely resolvable artifact or PR, a run-attributed durable issue artifact, or the valid checked-out execution path. Otherwise keep it open on the correct continuation path. Mark it `cancelled` only when intentionally stopped."
      + (isPlanningContinuation
        ? ""
        : ` On this lane the qualifying artifact you can author is the status-adjudication document: \`${ISSUE_STATUS_ADJUDICATION_DOCUMENT_ROUTE}\`. Write it BEFORE the status change, or the done gate refuses the close with \`no_execution_run_and_no_pr_evidence\`.`),
    "",
    "**Does someone else need to look at it?**",
    "2. Move it to `in_review` with a real reviewer path — `executionState.currentParticipant`, a human owner via `assigneeUserId`, a pending issue-thread interaction, or a linked pending approval.",
    "",
    "**Can it not continue right now?**",
    "3. Mark it `blocked` with first-class blockers (`blockedByIssueIds`) or a clearly named unblock owner/action.",
    "",
    "**Is there more work to do?**",
    `4. Either delegate follow-up work (create/link a follow-up issue and block this one on it, or close this issue if its scope is independently complete) or record an explicit continuation path with \`resumeIntent: true\`, \`resumeFromRunId: ${input.sourceRunId}\`, and a concrete next action. Do not perform the remaining source work in this recovery run; the follow-up/resume wake must use the normal model lane.`,
    "",
    isPlanningContinuation
      ? "The plan or issue-document revision is the required deliverable, but it does not satisfy this handoff unless the issue state/path also records one valid disposition."
      // PEN-7126: the old closing clause read "If this wake is status-only
      // recovery, document or plan updates are not allowed." — true of plans and
      // deliverable documents, and FALSE of the one key the status-only bar
      // exempts. It therefore talked a compliant run out of the only write that
      // clears its own close, which is how 72 runs across 32 review rows each
      // wrote a correct verdict to a comment and left the row open.
      : "Comments, document revisions, work-product writes, and continuation summaries are supporting evidence only — they do not satisfy this handoff unless the issue state/path also records one valid disposition. Status-only recovery may not write plans or deliverable documents, with exactly one exception: "
        + `\`${ISSUE_STATUS_ADJUDICATION_DOCUMENT_ROUTE}\`. `
        + "That exception is not an optional extra — where the done gate refuses your close for want of execution evidence, it is the only carrier that clears it, and a verdict left in a comment closes nothing.",
  ].join("\n");
}

/**
 * `input.run` must be a row re-read AFTER the source run body executed, not the
 * claim-time snapshot. `statusOnlyDocumentWriteRefusedAt` is stamped mid-run by
 * `assertDeliverableMutationAllowedByRunContext`, so a claim-time row would
 * carry `null` and the BLO-23197 escalation below would never fire. Both
 * dispatch paths satisfy this today — `classifyAndPersistRunLiveness` returns
 * the row from an `UPDATE ... RETURNING()`, and the finalize path re-reads via
 * `getRun` — but that is an invariant of `heartbeat.ts` rather than of this
 * function, and no test here can observe it: pass a stale row and every case
 * below still passes while the escalation silently stops firing.
 */
export function decideSuccessfulRunHandoff(input: {
  run: HeartbeatRunRow;
  issue: IssueRow | null;
  agent: AgentRow | null;
  livenessState: RunLivenessState | null;
  detectedProgressSummary: string | null;
  taskKey: string | null;
  hasActiveExecutionPath: boolean;
  hasQueuedWake: boolean;
  hasPendingInteractionOrApproval: boolean;
  hasPersistedMonitor: boolean;
  hasExplicitBlockerPath: boolean;
  hasOpenRecoveryIssue: boolean;
  hasPauseHold: boolean;
  isRoutineReceiverParent: boolean;
  hasActiveRoutineContinuation: boolean;
  budgetBlocked: boolean;
  idempotentWakeExists: boolean;
}): SuccessfulRunHandoffDecision {
  const { run, issue, agent } = input;

  if (run.status !== "succeeded") return { kind: "skip", reason: "source run did not succeed" };
  if (isCorrectiveHandoffRun(run)) return { kind: "skip", reason: "source run is already a corrective handoff run" };
  if (isIssueMonitorMaintenanceRun(run)) return { kind: "skip", reason: "issue monitor run owns its own recovery path" };
  if (isGithubPrReviewRun(run) && !hasPreservedMissingJobOutcome(run)) {
    return { kind: "skip", reason: "successful PR review run already may have emitted an external side effect" };
  }
  if (isCommentDrivenWake(run)) return { kind: "skip", reason: "comment-driven wake already owns the next action" };
  if (run.issueCommentStatus === "retry_queued" || run.issueCommentStatus === "retry_exhausted") {
    return { kind: "skip", reason: "missing issue comment retry owns the next action" };
  }
  if (!issue) return { kind: "skip", reason: "issue not found" };
  if (!agent) return { kind: "skip", reason: "agent not found" };
  if (issue.companyId !== run.companyId || agent.companyId !== run.companyId) {
    return { kind: "skip", reason: "company scope mismatch" };
  }
  if (issue.assigneeAgentId !== run.agentId) {
    return { kind: "skip", reason: "issue is no longer assigned to the source run agent" };
  }
  if (issue.assigneeUserId) return { kind: "skip", reason: "issue is human-owned" };
  if (issue.status !== "in_progress") return { kind: "skip", reason: `issue status ${issue.status} is a valid disposition` };
  // BLO-47468: a PR-event wake ("review submitted", "PR closed", ...) usually
  // only comments and exits. Any status write clears `checkoutRestoreStatus`,
  // so a surviving marker proves the run made none — the caller's deferred
  // checkout restore puts the issue back where it was before checkout, which
  // is the disposition, instead of a corrective wake asking for one.
  if (isGithubPrEventWake(run) && issue.checkoutRestoreStatus) {
    return { kind: "skip", reason: "PR-event wake made no status write; checkout restore owns the disposition" };
  }
  if (issue.executionState) return { kind: "skip", reason: "issue has execution policy state" };
  if (input.isRoutineReceiverParent) return { kind: "skip", reason: "issue is a routine receiver parent" };
  if (agent.status === "paused" || agent.status === "terminated" || agent.status === "pending_approval") {
    return { kind: "skip", reason: `agent status ${agent.status} is not invokable` };
  }
  // PEN-2918: an alert row's next action belongs to the alert-escalation
  // ladder, not to disposition recovery. "Read it and do nothing" is the
  // correct outcome for most alerts, and every disposition this recovery would
  // ask for either stops the ladder (`done`/`cancelled`) or defers every rung
  // (a blocker, an armed monitor). See `isAlertEscalationLadderOriginKind`.
  if (isAlertEscalationLadderOriginKind(issue.originKind)) {
    return { kind: "skip", reason: "alert escalation ladder owns the next action" };
  }
  if (input.hasActiveRoutineContinuation) {
    return { kind: "skip", reason: "active routine continuation owns the next action" };
  }
  if (!isProductiveSuccessfulRun(input)) {
    return { kind: "skip", reason: "successful run did not produce handoff-relevant progress" };
  }
  if (input.hasActiveExecutionPath) return { kind: "skip", reason: "issue already has an active execution path" };
  if (input.hasQueuedWake) return { kind: "skip", reason: "issue already has a queued or deferred wake" };
  if (input.hasPendingInteractionOrApproval) {
    return { kind: "skip", reason: "pending interaction or approval owns the next action" };
  }
  if (input.hasPersistedMonitor) return { kind: "skip", reason: "persisted issue monitor owns the next action" };
  if (input.hasExplicitBlockerPath) return { kind: "skip", reason: "explicit blocker path owns the next action" };
  if (input.hasOpenRecoveryIssue) return { kind: "skip", reason: "open recovery issue owns the ambiguity" };
  if (input.hasPauseHold) return { kind: "skip", reason: "issue is under an active pause hold" };
  if (input.budgetBlocked) return { kind: "skip", reason: "budget hard stop blocks corrective wake" };
  if (input.idempotentWakeExists) {
    return { kind: "skip", reason: "corrective handoff wake already exists for this source run" };
  }

  // A status-only wake cannot write an issue document. So when the source run
  // was refused exactly that write, dispatching another status-only wake
  // guarantees the identical 403 and the issue can never self-heal — the
  // BLO-23197 deadlock, measured live on BLO-23032 and five times since.
  //
  // `issue.workMode` alone is the wrong signal for it: it is a proxy for "is the
  // remaining deliverable a document", and it reads `standard` in precisely the
  // reported case, so the escalation that already existed here only ever fired
  // for `planning` issues. The refusal itself is the direct signal, stamped on
  // the run row by `assertDeliverableMutationAllowedByRunContext`.
  //
  // `planning_only` is the minimum escalation that clears it: the normal-model
  // lane with `allowDocumentUpdates: true`, while deliverable and annotation
  // writes stay barred. A run refused a *deliverable* or *annotation* write is
  // deliberately not escalated — that needs a full normal-model run, a wider
  // grant than this detector should make on its own — which is why the stamp is
  // scoped to documents at the point of refusal.
  //
  // `Boolean(...)` guards a narrowed column projection, not `undefined`: the row
  // type is `Date | null` and never `undefined`, so the only way this field goes
  // absent is a `select()` that omits it. `getRun` is projected, but both
  // `heartbeatRunSafeColumns` and `heartbeatRunSqlAsciiSafeColumns` spread
  // `...getTableColumns(heartbeatRuns)` — that spread is what keeps this field
  // present, and a future hand-enumerated projection there would disable the
  // escalation in production while every test in this file still passed.
  const workClass: SuccessfulRunHandoffWorkClass =
    issue.workMode === "planning" || Boolean(run.statusOnlyDocumentWriteRefusedAt)
      ? "planning_only"
      : "status_only";
  const instruction = buildSuccessfulRunHandoffInstruction({
    issueIdentifier: issue.identifier,
    sourceRunId: run.id,
    workClass,
  });
  const payloadInput = {
    issueId: issue.id,
    taskId: issue.id,
    sourceIssueId: issue.id,
    sourceRunId: run.id,
    handoffRequired: true,
    handoffReason: SUCCESSFUL_RUN_MISSING_STATE_REASON,
    missingDisposition: "clear_next_step",
    validDispositionOptions: [...SUCCESSFUL_RUN_HANDOFF_OPTIONS],
    detectedProgressSummary: input.detectedProgressSummary,
    handoffAttempt: 1,
    maxHandoffAttempts: DEFAULT_MAX_SUCCESSFUL_RUN_HANDOFF_ATTEMPTS,
    resumeIntent: true,
    followUpRequested: true,
    resumeFromRunId: run.id,
    ...(input.taskKey ? { taskKey: input.taskKey } : {}),
    instruction,
  };
  const payload = workClass === "planning_only"
    ? withRecoveryModelProfileHint(payloadInput, "planning_only")
    : withRecoveryModelProfileHint(payloadInput, "status_only");

  return {
    kind: "enqueue",
    targetAgentId: run.agentId,
    idempotencyKey: buildFinishSuccessfulRunHandoffIdempotencyKey({
      issueId: issue.id,
      sourceRunId: run.id,
    }),
    payload,
    instruction,
    contextSnapshot: workClass === "planning_only"
      ? withRecoveryModelProfileHint({
        ...payload,
        wakeReason: FINISH_SUCCESSFUL_RUN_HANDOFF_REASON,
        livenessState: input.livenessState,
      }, "planning_only")
      : withRecoveryModelProfileHint({
        ...payload,
        wakeReason: FINISH_SUCCESSFUL_RUN_HANDOFF_REASON,
        livenessState: input.livenessState,
      }, "status_only"),
  };
}
